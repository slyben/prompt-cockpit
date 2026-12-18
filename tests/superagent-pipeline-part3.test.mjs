// Milestone-2 and default-pipeline (brainstorm) integration: createSuperagent
// driven by tick() with scripted fake workers (tests/superagent-helpers.mjs
// scriptedWorker) that write their outputs into the ledger and commit real
// code files in the job's worktrees. One origin
// repo (plus one additional repo) is shared by the whole file; each test gets
// its own store, registry state and job branch.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import * as registry from '../src/session-registry.js';
import { HOLD, IDLE, MIN, T0, deferred, ev, initRepo, missingTranscripts, scriptedWorker, sessionFactory, tempDir } from './superagent-helpers.mjs';
import { createSuperagentStore } from '../src/superagent/store.js';
import { MILESTONE_2_PIPELINE, createSuperagentConfig, defaultConfig } from '../src/superagent/config.js';
import { brainstormLog, testOverrideOffer } from '../src/superagent/sequencer.js';
import { jobDetail } from '../src/superagent/view-model.js';
import { ANSWER_TAGS, artifactPaths } from '../src/superagent/results.js';
import { createSuperagent, pipelineRoles } from '../src/superagent/index.js';
import { workflowsDir } from '../src/superagent/workflows.js';
import { ROUTER_SYSTEM_PROMPT } from '../src/superagent/router.js';
import { HAND_OVER_TEXT } from '../src/superagent/prompts.js';

const quiet = () => {};
// The slowest test takes about 10s; a hung git call fails the test instead of the suite.
const TEST_TIMEOUT_MS = 120_000;
const shared = {};

before(async () => {
  shared.root = await tempDir('sa-pipe-');
  shared.repo = path.join(shared.root, 'repo');
  shared.lib = path.join(shared.root, 'lib');
  await initRepo(shared.repo);
  await initRepo(shared.lib);
});

after(() => fs.rm(shared.root, { recursive: true, force: true }).catch(() => {}));

const task = (id, over = {}) => ({ id, title: `Task ${id}`, repos: ['primary'], dependsOn: [], acceptance: `${id} works`, verify: '', ...over });
// The dependent task is listed first, so only dependsOn keeps T2 waiting.
const TWO_TASKS = [task('T2', { dependsOn: ['T1'] }), task('T1', { verify: 'npm test' })];

const approve = ({ publish }) => publish({ verdict: 'approve', findings: [] });
// Task work needs a code commit in one of the task's repos; the content is
// new on every attempt, so the commit is never empty.
const codeFiles = (card) => ({ [`src/${card.taskId}.js`]: `// ${card.purpose} ${card.attemptId}\n` });
const publishCode = (fields = {}) => ({ card, publish }) => publish(fields, { files: codeFiles(card) });

// Every purpose's minimal valid answer; tests override by purpose or by
// `${phaseId}:${purpose}`.
function handlersWith(over = {}) {
  return {
    'spec:author': ({ publish }) => publish(),
    'plan:author': ({ publish }) => publish({}, { content: { tasks: JSON.stringify(TWO_TASKS, null, 2) } }),
    review: approve,
    'task-review': approve,
    implement: publishCode(),
    test: ({ publish }) => publish(),
    ...over,
  };
}

async function harness({ handlers = handlersWith(), onMessage = null, limits = null, defaults = {}, projects = null, router: firstRouter, budgetCheck, commitOutputs = false, transcripts = missingTranscripts() } = {}) {
  registry._reset();
  const root = await fs.mkdtemp(path.join(shared.root, 'h-'));
  const configFile = path.join(root, 'config.json');
  const fileDefaults = { ...defaults, ...(limits ? { limits } : {}) };
  await fs.writeFile(configFile, JSON.stringify({ allowUnattendedWorkers: true, ...(Object.keys(fileDefaults).length > 0 ? { defaults: fileDefaults } : {}), ...(projects ? { projects } : {}) }));
  const jobsRoot = path.join(root, 'jobs');
  const worktreesRoot = path.join(shared.root, 'worktrees');
  const clock = { t: T0 };

  async function build(router = firstRouter) {
    const store = createSuperagentStore({ rootDir: jobsRoot, now: () => clock.t, logImpl: quiet });
    const config = createSuperagentConfig({ filePath: configFile, home: root });
    await config.load();
    const factory = sessionFactory(registry);
    const worker = scriptedWorker({ factory, handlers, onMessage, commitOutputs });
    const sa = createSuperagent({
      registry: factory.registry,
      store,
      config,
      worktreesRoot,
      now: () => clock.t,
      setIntervalImpl: () => 'timer',
      clearIntervalImpl: () => {},
      stopTickDeadlineMs: 20,
      logImpl: quiet,
      platform: 'linux',
      workflowDirs: { builtin: workflowsDir(), global: path.join(root, 'workflows') },
      transcripts,
      ...(router === undefined ? {} : { router }),
      ...(budgetCheck === undefined ? {} : { budgetCheck }),
    });
    const events = (jobId) => readFileSync(path.join(jobsRoot, jobId, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const h = {
      root, clock, store, factory, worker, sa, events,
      started: (jobId, phase) => events(jobId).filter((e) => e.type === 'attempt-started' && e.dir && (phase === undefined || e.phase === phase)),
      ended: (jobId) => events(jobId).filter((e) => e.type === 'attempt-ended'),
      // One tick per step, the clock moved past any back-off (max 5 minutes)
      // but well inside the 20-minute stall deadline.
      async drive(jobId, until = (job) => job.state !== 'running', maxTicks = 60) {
        for (let i = 0; i < maxTicks; i++) {
          if (until(store.get(jobId), events(jobId))) return store.get(jobId);
          clock.t += 6 * MIN;
          await sa.tick();
        }
        if (until(store.get(jobId), events(jobId))) return store.get(jobId);
        const tail = events(jobId).slice(-6).map((e) => JSON.stringify(e)).join('\n');
        throw new Error(`job ${jobId} did not reach the expected state in ${maxTicks} ticks; worker errors: ${worker.errors.map(String).join('; ')}\n${tail}`);
      },
      async restart({ router } = {}) {
        registry._reset();
        return build(router);
      },
    };
    return h;
  }
  return build();
}

const createJob = (h, over = {}) => h.sa.createJob({ title: 'Add hello', idea: 'Add a hello endpoint.', primaryRepo: shared.repo, fixture: 'milestone-2', ...over });
const steps = (started) => started.map((e) => [e.phase, e.task, e.purpose, e.role]);
const loopSteps = (started) => started.map((e) => [e.purpose, e.round, e.final]);
const lastEvent = (type) => (job, events) => events.at(-1).type === type;
const launchedIn = (phase, task) => (job, events) => events.some((e) => e.type === 'attempt-started' && e.dir && e.phase === phase && (task === undefined || e.task === task));
const endOf = (h, jobId, attemptId) => h.ended(jobId).find((e) => e.attemptId === attemptId);

const FF_ORDER = ['spec', 'spec-review', 'plan', 'plan-review', 'implement'];
const FF_ROLES = { spec: 'spec-writer', plan: 'planner' };

// Puts a fresh job at `phaseId` without running workers for the phases
// before it (the happy path runs them for real): the earlier artifacts are
// written in one go and the earlier phases are recorded as synthetic done
// attempts (dir null, so h.started() leaves them out) and completions.
async function fastForward(h, job, phaseId, { tasks = TWO_TASKS } = {}) {
  const wt = job.repos.find((r) => r.id === 'primary').worktree;
  const paths = artifactPaths(job);
  const upTo = FF_ORDER.indexOf(phaseId);
  const files = { [paths.spec]: '# spec\n' };
  if (upTo > FF_ORDER.indexOf('plan')) Object.assign(files, { [paths.plan]: '# plan\n', [paths.tasks]: JSON.stringify(tasks, null, 2) });
  for (const [rel, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(wt, ...rel.split('/'))), { recursive: true });
    await fs.writeFile(path.join(wt, ...rel.split('/')), text);
  }
  for (const phase of FF_ORDER.slice(0, upTo)) {
    if (FF_ROLES[phase]) {
      const attemptId = randomUUID();
      await h.store.append(job.jobId, { type: 'attempt-started', attemptId, phase, task: null, role: FF_ROLES[phase], model: 'claude-opus-5-5', n: 1, recovery: false, previousAttemptId: null, dir: null, purpose: 'author', round: null, final: false });
      await h.store.append(job.jobId, { type: 'attempt-ended', attemptId, outcome: 'done', summary: 'fast-forwarded', commits: [] });
    } else {
      await h.store.append(job.jobId, ev.phaseCompleted(phase, 1));
    }
  }
  assert.equal(h.store.get(job.jobId).phaseId, phaseId);
}

const BLOCKER = { id: 'B1', severity: 'blocker', text: 'the spec omits error handling' };
const MAJOR = { id: 'M1', severity: 'major', text: 'name the config file' };
const EVIDENCE = 'src/app.js:12 throws on a missing file';
const changes = (finding) => ({ publish }) => publish({ verdict: 'changes', findings: [finding] });
const decline = (finding) => ({ publish }) => publish({ findings: [{ ...finding, disposition: 'declined: out of scope' }] });
const failedTest = (summary, findings) => ({ status: 'failed', artifacts: [], summary, question: null, findings });



async function contestedRun(verified) {
  const h = await harness({
    handlers: handlersWith({
      review: changes(BLOCKER),
      fix: decline(BLOCKER),
      verify: ({ card, publish }) => publish({ verified: card.contested.map(({ id }) => ({ id, verified, evidence: EVIDENCE })) }),
      'plan:author': () => HOLD,
    }),
  });
  const job = await createJob(h);
  await fastForward(h, job, 'spec-review');
  const got = await h.drive(job.jobId, (j, events) => j.state !== 'running' || launchedIn('plan')(j, events));
  assert.deepEqual(h.worker.errors, []);
  assert.deepEqual(loopSteps(h.started(job.jobId, 'spec-review')), [
    ['review', 1, false], ['fix', 1, false], ['review', 2, false], ['fix', 2, false], ['review', 3, false], ['fix', 3, true], ['verify', null, false],
  ]);
  const verify = h.started(job.jobId, 'spec-review').at(-1);
  assert.equal(verify.role, 'verifier');
  const card = h.worker.cards().find((c) => c.purpose === 'verify');
  assert.deepEqual(card.contested, [{ id: 'B1', text: BLOCKER.text, disposition: 'declined: out of scope' }]);
  assert.deepEqual(card.outputs, { verify: `.superpowers/superagent/${job.jobId}/artifacts/reviews/spec-review-verify.md` });
  return { h, job, got, verify };
}











// --- Plan 4: the supervisor's routing step (a fake router, scripted workers) ---

const INVALID = { status: 'maybe', artifacts: [], summary: 'not sure what happened', question: null };
const decision = (action, note = `router says ${action}`) => ({ ok: true, action, note, usage: { inputTokens: 900, outputTokens: 12, totalInputTokens: 900 }, latencyMs: 5, apiKeySource: 'none' });
// The first call of a handler answers `first`, every later one `rest`.
const firstThen = (first, rest = HOLD) => {
  let n = 0;
  return (ctx) => {
    const pick = ++n === 1 ? first : rest;
    if (pick === HOLD) return HOLD;
    return typeof pick === 'function' ? pick(ctx) : pick;
  };
};
const routerEvents = (h, jobId) => h.events(jobId).filter((e) => e.type === 'router-decided');
const tickOnce = async (h) => {
  h.clock.t += 6 * MIN;
  await h.sa.tick();
};
const settle = () => new Promise((resolve) => setImmediate(resolve));
const cardOf = (req) => JSON.parse(req.card);

// Records every request; `answer` is a decide result or (req, n) => result.
function fakeRouter(answer = decision('retry')) {
  const requests = [];
  return {
    requests,
    decide(req) {
      requests.push(req);
      return Promise.resolve(typeof answer === 'function' ? answer(req, requests.length) : answer);
    },
  };
}

// Every call stays pending until resolved by hand; like the real router it
// settles { ok: false, error: 'aborted' } once its signal aborts.
function heldRouter() {
  const requests = [];
  const calls = [];
  return {
    requests,
    calls,
    decide(req) {
      requests.push(req);
      const d = deferred();
      req.signal.addEventListener('abort', () => d.resolve({ ok: false, error: 'aborted', usage: null, latencyMs: 1, apiKeySource: null }), { once: true });
      calls.push({ req, resolve: d.resolve });
      return d.promise;
    },
  };
}

const specStarts = (n) => (j, events) => events.filter((e) => e.type === 'attempt-started' && e.phase === 'spec').length === n;














// Ticks without awaiting until the route's budget check is pending, stops,
// then lets the check pass.
async function stopDuringRouteBudgetCheck({ defaults } = {}) {
  const gate = deferred();
  let routeChecks = 0;
  const budgetCheck = ({ action }) => {
    if (action.type !== 'route') return { allow: true };
    routeChecks += 1;
    return gate.promise;
  };
  const router = fakeRouter();
  const h = await harness({ router, budgetCheck, defaults, handlers: handlersWith({ 'spec:author': firstThen(INVALID) }) });
  const job = await createJob(h);
  await h.drive(job.jobId, (j) => j.attempts[0]?.outcome === 'failed');
  h.clock.t += 6 * MIN;
  const ticking = h.sa.tick();
  for (let i = 0; i < 100 && routeChecks === 0; i++) await settle();
  assert.equal(routeChecks, 1);
  const count = h.events(job.jobId).length;
  await h.sa.stop();
  gate.resolve({ allow: true });
  await ticking;
  await h.sa.drain();
  assert.equal(router.requests.length, 0);
  assert.equal(h.events(job.jobId).length, count);
  assert.equal(routerEvents(h, job.jobId).length, 0);
}






// --- Plan 5: the automatic brainstorm and answered questions (default pipeline) ---

const createDefaultJob = (h, over = {}) => createJob(h, { fixture: null, ...over });
const headed = (title) => `# ${title}\n\n## Assumptions made for you\n\n- Q1: port 8080\n\n## Your answers\n\n- Q2: Postgres\n`;
const Q1 = { id: 'Q1', text: 'Which port should it listen on?' };
const Q2 = { id: 'Q2', text: 'Which database should it use?' };
const DB_QUESTION = 'Which database should the hello endpoint use?';
const asks = (questions) => ({ status: 'done', artifacts: [], summary: `asks ${questions.length} questions`, question: null, questions });
const writeBrief = ({ publish }) => publish({ questions: [] }, { content: { brief: headed('Brief') } });
const writeSpec = ({ publish }) => publish({}, { content: { spec: headed('Spec') } });
const standInAnswers = (card, skip = null) => card.openQuestions
  .filter((q) => q.id !== skip)
  .map((q) => ({ id: q.id, tag: 'from-idea', answer: `answer to ${q.id}`, reason: 'the idea says so' }));
const standIn = ({ card }) => ({ status: 'done', artifacts: [], summary: 'answered every question', question: null, answers: standInAnswers(card) });
const escalate = (id) => ({ card }) => ({
  status: 'blocked', artifacts: [], summary: 'only the user knows which database', question: DB_QUESTION, escalated: id, answers: standInAnswers(card, id),
});
// Asks Q1 and Q2 on the first turn, writes the brief on every later one.
const brainstormWith = (answer = standIn) => ({ 'brainstorm:ask': firstThen(() => asks([Q1, Q2]), writeBrief), 'brainstorm:answer': answer });
// One turn: the brief straight away.
const NO_BRAINSTORM = { 'brainstorm:ask': writeBrief, 'spec:author': writeSpec };
const blockedWith = (question) => ({ status: 'blocked', artifacts: [], summary: 'needs a decision', question });
const needsYouCount = (h, jobId) => h.events(jobId).filter((e) => e.type === 'needs-you').length;
const rejectsWith = (promise, code) => assert.rejects(promise, (err) => {
  assert.equal(err.code, code);
  return true;
});


// Runs the brainstorm until the stand-in escalates Q2.
async function escalatedJob() {
  const h = await harness({ handlers: handlersWith({ ...brainstormWith(escalate('Q2')), 'spec:author': () => HOLD }) });
  const job = await createDefaultJob(h);
  const parked = await h.drive(job.jobId);
  assert.deepEqual(h.worker.errors, []);
  return { h, job, parked };
}







// The default pipeline as Plan 6 recorded it: no phase carries `test`.
const PRE_PLAN_7_PIPELINE = [
  { phase: 'brainstorm', kind: 'brainstorm', role: 'brainstormer', inputs: ['idea'], outputs: ['brief'] },
  { phase: 'spec', kind: 'author', role: 'spec-writer', inputs: ['brief'], outputs: ['spec'] },
  { phase: 'spec-review', kind: 'review', role: 'spec-reviewer', author: 'spec-writer', target: 'spec', maxRounds: 3 },
  { phase: 'plan', kind: 'author', role: 'planner', inputs: ['spec'], outputs: ['plan', 'tasks'] },
  { phase: 'plan-review', kind: 'review', role: 'plan-reviewer', author: 'planner', target: 'plan', inputs: ['spec', 'tasks'], maxRounds: 3 },
  { phase: 'implement', kind: 'per-task', role: 'implementer', taskReview: 'task-reviewer', inputs: ['tasks'] },
  { phase: 'test', kind: 'author', role: 'tester', inputs: ['spec', 'tasks'], outputs: ['testReport'] },
  { phase: 'accept', kind: 'human', inputs: ['testReport'] },
];


const createTroubleshooting = (h, over = {}) => createJob(h, { fixture: null, workflow: 'troubleshooting', title: 'Fix hello', idea: 'GET /hello returns 500.', ...over });
const DIAGNOSIS = '# Diagnosis\n\n## Reproduction\n\ncurl /hello\n\n## Evidence\n\nsrc/app.js:12\n\n## Root cause\n\nnull config\n\n## Hypothesis tested\n\nguard the read: 500 gone\n';
const writeDiagnosis = ({ publish }) => publish({}, { content: { diagnosis: DIAGNOSIS, tasks: JSON.stringify([task('T1', { verify: 'npm test' })], null, 2) } });
const troubleshootingHandlers = (over = {}) => ({
  'investigate:author': writeDiagnosis,
  'diagnosis-review:review': approve,
  'fix:implement': publishCode(),
  'fix:task-review': approve,
  'verify:test': ({ publish }) => publish(),
  ...over,
});



// --- Give feedback (step 6): feedback rounds end to end with scripted workers ---

const ledgerOf = (job) => `.superpowers/superagent/${job.jobId}/artifacts`;
const primaryWt = (job) => job.repos.find((r) => r.id === 'primary').worktree;

async function writeRel(job, rel, text) {
  const file = path.join(primaryWt(job), ...rel.split('/'));
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
}

async function recordDone(h, job, start, end = {}) {
  const attemptId = randomUUID();
  await h.store.append(job.jobId, { type: 'attempt-started', attemptId, task: null, role: 'fast-forward', model: 'claude-opus-5-5', n: 1, recovery: false, previousAttemptId: null, dir: null, round: null, final: false, ...start });
  await h.store.append(job.jobId, { type: 'attempt-ended', attemptId, outcome: 'done', summary: 'fast-forwarded', commits: [], ...end });
}

// Puts a workflow job at ready-to-try without running workers: every artifact
// and one review file are written, and every phase before the human one is
// recorded as synthetic done attempts (dir null) and completions.
async function readyToTry(h, job, { tasks = [task('T1')] } = {}) {
  for (const [key, rel] of Object.entries(artifactPaths(job))) await writeRel(job, rel, key === 'tasks' ? JSON.stringify(tasks, null, 2) : `# ${key}\n`);
  for (const phase of job.pipeline) {
    if (phase.kind === 'human') break;
    if (phase.kind === 'brainstorm') await recordDone(h, job, { phase: phase.phase, purpose: 'ask' }, { questions: [] });
    else if (phase.kind === 'author') await recordDone(h, job, { phase: phase.phase, purpose: phase.test ? 'test' : 'author' });
    else if (phase.kind === 'review') {
      await writeRel(job, `${ledgerOf(job)}/reviews/${phase.phase}-r1.md`, `# ${phase.phase} approves\n`);
      await h.store.append(job.jobId, ev.phaseCompleted(phase.phase, 1));
    } else if (phase.kind === 'per-task') {
      await h.store.append(job.jobId, ev.tasksLoaded(tasks.map((t) => ({ ...t, origin: 'plan', fromAttemptId: null }))));
      for (const t of tasks) {
        await recordDone(h, job, { phase: phase.phase, task: t.id, purpose: 'implement' });
        if (phase.taskReview) await recordDone(h, job, { phase: phase.phase, task: t.id, purpose: 'task-review', round: 1 }, { verdict: 'approve', findings: [] });
      }
      await h.store.append(job.jobId, ev.phaseCompleted(phase.phase, 1));
    }
  }
  const ready = await h.drive(job.jobId);
  assert.deepEqual([ready.state, ready.reason], ['needs-you', 'ready-to-try']);
  return ready;
}

async function ledgerFiles(job) {
  const root = path.join(primaryWt(job), ...ledgerOf(job).split('/'));
  const out = {};
  for (const rel of await fs.readdir(root, { recursive: true })) {
    const file = path.join(root, rel);
    if ((await fs.stat(file)).isFile()) out[rel.split(path.sep).join('/')] = await fs.readFile(file, 'utf8');
  }
  return out;
}

// Triage answers in its final message (resultVia final-message), never through
// publish(), which would write the card's triage.md itself.
const triageSays = (decision) => () => ({ status: 'done', artifacts: [], question: null, brief: `# Triage\n\n${decision.summary}\n`, ...decision });
const SUBPLAN = { route: 'subplan', summary: 'Plan a goodbye endpoint.', requirementChanges: ['GET /bye says goodbye'] };
const FIX = { route: 'fix', summary: 'One task: say hi.', requirementChanges: ['GET /hello says hi'], task: { title: 'Say hi', repos: ['primary'], acceptance: 'GET /hello says hi', verify: 'npm test' } };
const SEPARATE = { route: 'separate', summary: 'This is its own feature.', requirementChanges: [], idea: 'Build a separate admin page.' };
const roundTasks = (tasks) => ({ publish }) => publish({}, { content: { tasks: JSON.stringify(tasks, null, 2) } });
const createFeature = (h, over = {}) => createJob(h, { fixture: null, workflow: 'feature', ...over });
const roundSteps = (h, jobId, after) => steps(h.started(jobId).filter((e) => e.feedbackRound === after));

async function giveFeedbackAndDrive(h, ready, text = 'Please change it.') {
  const before = await ledgerFiles(ready);
  await h.sa.giveFeedback(ready.jobId, { needsYouSeq: ready.needsYouSeq, text });
  const done = await h.drive(ready.jobId);
  assert.deepEqual(h.worker.errors, []);
  assert.deepEqual([done.state, done.reason], ['needs-you', 'ready-to-try']);
  assert.ok(done.needsYouSeq > ready.needsYouSeq, 'a new needs-you');
  const after = await ledgerFiles(ready);
  for (const [rel, text2] of Object.entries(before)) assert.equal(after[rel], text2, `${rel} is unchanged`);
  return done;
}




const createTroubleshootingRound = (h) => createJob(h, { fixture: null, workflow: 'troubleshooting', title: 'Fix hello', idea: 'GET /hello returns 500.' });
const REPRO = 'The reproduction is now: GET /hello?name= returns 500';




const MINI = {
  format: 1,
  id: 'mini',
  name: 'Plan and build',
  artifacts: { plan: 'plan.md', tasks: 'tasks.json', testReport: 'test-report.md' },
  phases: [
    { phase: 'plan', kind: 'author', role: 'planner', inputs: ['idea'], outputs: ['plan', 'tasks'] },
    { phase: 'implement', kind: 'per-task', role: 'implementer', inputs: ['tasks'] },
    { phase: 'test', kind: 'author', role: 'tester', inputs: ['tasks'], outputs: ['testReport'], test: true },
    { phase: 'accept', kind: 'human', inputs: ['testReport'] },
  ],
};

test('subplan round without a review phase', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const h = await harness({ handlers: handlersWith({ triage: triageSays(SUBPLAN), 'plan:feedback-plan': roundTasks([task('R1')]) }) });
    await fs.mkdir(path.join(h.root, 'workflows'), { recursive: true });
    await fs.writeFile(path.join(h.root, 'workflows', 'mini.json'), JSON.stringify(MINI));
    const job = await createJob(h, { fixture: null, workflow: 'mini' });
    const ready = await readyToTry(h, job);
    await giveFeedbackAndDrive(h, ready);
    assert.deepEqual(roundSteps(h, job.jobId, 1), [
      ['accept', null, 'triage', 'triage'],
      ['plan', null, 'feedback-plan', 'planner'],
      ['implement', 'R1', 'implement', 'implementer'],
      ['test', null, 'test', 'tester'],
    ]);
    const evs = h.events(job.jobId);
    const planEnd = evs.findIndex((e) => e.type === 'attempt-ended' && e.attemptId === h.started(job.jobId, 'plan').at(-1).attemptId);
    assert.equal(evs.slice(planEnd + 1).find((e) => e.type !== 'attempt-session').type, 'tasks-appended');
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('retry on round tasks-invalid reopens authoring', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    let reviews = 0;
    // The first plan review corrupts the round's tasks file after the planner
    // published it, so the append finds a collision.
    const corrupting = ({ card, publish }) => {
      reviews += 1;
      if (reviews === 1) writeFileSync(path.join(card.repos.find((r) => r.id === 'primary').worktree, ...card.inputs.tasks.split('/')), JSON.stringify([task('t1')]));
      return publish({ verdict: 'approve', findings: [] });
    };
    const h = await harness({ handlers: handlersWith({ triage: triageSays(SUBPLAN), 'plan:feedback-plan': roundTasks([task('R1')]), 'plan-review:review': corrupting }) });
    const job = await createFeature(h);
    const ready = await readyToTry(h, job);
    await h.sa.giveFeedback(ready.jobId, { needsYouSeq: ready.needsYouSeq, text: 'Add a goodbye.' });
    const stuck = await h.drive(job.jobId);
    assert.deepEqual(h.worker.errors, []);
    assert.deepEqual([stuck.state, stuck.reason, stuck.detail.why, stuck.detail.round], ['needs-you', 'stuck', 'tasks-invalid', 1]);
    const errors = stuck.detail.errors;
    assert.match(errors[0], /collides with an existing task/);
    const planner = h.started(job.jobId, 'plan').at(-1).attemptId;

    await h.sa.retryJob(job.jobId, { needsYouSeq: stuck.needsYouSeq, note: 'use new ids' });
    const retried = h.events(job.jobId).filter((e) => e.type === 'job-retried').at(-1);
    assert.deepEqual(
      { phase: retried.phase, task: retried.task, feedbackRound: retried.feedbackRound, reopen: retried.reopen, errors: retried.errors, fromAttemptId: retried.fromAttemptId },
      { phase: 'plan', task: null, feedbackRound: 1, reopen: true, errors, fromAttemptId: planner },
    );

    const done = await h.drive(job.jobId);
    assert.deepEqual(h.worker.errors, []);
    assert.deepEqual([done.state, done.reason], ['needs-you', 'ready-to-try']);
    const relaunch = h.started(job.jobId, 'plan').at(-1);
    assert.deepEqual([relaunch.purpose, relaunch.recovery, relaunch.previousAttemptId, relaunch.feedbackRound], ['feedback-plan', true, planner, 1]);
    const card = h.worker.cards().find((c) => c.attemptId === relaunch.attemptId);
    assert.deepEqual(card.retryErrors, errors);
    assert.equal(card.retryNote, 'use new ids');
    assert.deepEqual(roundSteps(h, job.jobId, 1), [
      ['accept', null, 'triage', 'triage'],
      ['plan', null, 'feedback-plan', 'planner'],
      ['plan-review', null, 'review', 'plan-reviewer'],
      ['plan', null, 'feedback-plan', 'planner'],
      ['plan-review', null, 'review', 'plan-reviewer'],
      ['implement', 'R1', 'implement', 'implementer'],
      ['implement', 'R1', 'task-review', 'task-reviewer'],
      ['test', null, 'test', 'tester'],
    ]);
    assert.deepEqual(h.started(job.jobId, 'plan-review').map((e) => e.round), [1, 1]);
    assert.deepEqual(h.events(job.jobId).filter((e) => e.type === 'tasks-appended').map((e) => e.tasks.map((t) => t.id)), [['R1']]);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('retry in a round restores an original artifact a round worker changed', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    let plans = 0;
    // The first round planner also rewrites the job's original plan.md, which
    // the round may not change; every later result in the round is refused.
    const planner = ({ card, publish }) => {
      plans += 1;
      if (plans === 1) writeFileSync(path.join(card.repos.find((r) => r.id === 'primary').worktree, ...`${card.artifactRoot}/plan.md`.split('/')), '# plan, rewritten\n');
      return publish({}, { content: { tasks: JSON.stringify([task('R1')], null, 2) } });
    };
    const h = await harness({ handlers: handlersWith({ triage: triageSays(SUBPLAN), 'plan:feedback-plan': planner }) });
    const job = await createFeature(h);
    const ready = await readyToTry(h, job);
    const original = (await ledgerFiles(ready))['plan.md'];
    await h.sa.giveFeedback(ready.jobId, { needsYouSeq: ready.needsYouSeq, text: 'Add a goodbye.' });
    const stuck = await h.drive(job.jobId);
    assert.deepEqual(h.worker.errors, []);
    assert.deepEqual([stuck.state, stuck.reason], ['needs-you', 'stuck']);
    const refused = h.ended(job.jobId).filter((e) => e.reason === 'invalid-result').map((e) => e.detail);
    assert.ok(refused.length > 0);
    for (const detail of refused) assert.equal(detail, `changed since feedback was given: ${ledgerOf(job)}/plan.md (the user's Retry restores the original)`);

    await h.sa.retryJob(job.jobId, { needsYouSeq: stuck.needsYouSeq });
    assert.equal((await ledgerFiles(job))['plan.md'], original, 'Retry restored the original plan.md byte for byte');
    const done = await h.drive(job.jobId);
    assert.deepEqual(h.worker.errors, []);
    assert.deepEqual([done.state, done.reason], ['needs-you', 'ready-to-try']);
    assert.equal(h.ended(job.jobId).filter((e) => e.attemptId === h.started(job.jobId, 'plan').at(-1).attemptId)[0].outcome, 'done');
    assert.equal((await ledgerFiles(job))['plan.md'], original);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('a triage summary is kept whole on the decision; the attempt summary is still cut', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const summary = Array.from({ length: 80 }, (_, i) => `word${i}`).join(' ');
    const h = await harness({ handlers: handlersWith({ triage: triageSays({ ...SEPARATE, summary }) }) });
    const job = await createFeature(h);
    const ready = await readyToTry(h, job);
    const done = await giveFeedbackAndDrive(h, ready);
    const triage = done.attempts.find((a) => a.purpose === 'triage');
    assert.equal(triage.triage.summary, summary);
    assert.equal(triage.summary.split(' ').length, 60);
    await h.sa.stop();
  } finally { registry._reset(); }
});

// --- Job modes: hand over, Guided checkpoints, live recovery ---

// A live brainstorm needs no brief headings: the brief is written with the user.
const LIVE_BRIEF = { 'brainstorm:ask': ({ publish }) => publish({ questions: [] }) };
const createGuided = (h, over = {}) => createFeature(h, { mode: 'guided', ...over });
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const startedIn = (phase, count) => (job, events) => events.filter((e) => e.type === 'attempt-started' && e.dir && e.phase === phase).length >= count;

async function guidedAtSpecCheckpoint(over = {}) {
  const h = await harness({ handlers: handlersWith({ ...LIVE_BRIEF, ...over }) });
  const job = await createGuided(h);
  const parked = await h.drive(job.jobId);
  assert.deepEqual(h.worker.errors, []);
  assert.deepEqual([parked.state, parked.reason, parked.detail.phase], ['needs-you', 'checkpoint', 'spec-review']);
  return { h, job, parked };
}

test('a guided job stops at the spec checkpoint and continues', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const { h, job, parked } = await guidedAtSpecCheckpoint();
    assert.deepEqual(parked.detail, { phase: 'spec-review', visit: 1, feedback: true, artifacts: ['spec'] });
    assert.deepEqual(steps(h.started(job.jobId)), [
      ['brainstorm', null, 'ask', 'brainstormer'],
      ['spec', null, 'author', 'spec-writer'],
      ['spec-review', null, 'review', 'spec-reviewer'],
    ]);
    assert.equal(h.started(job.jobId, 'brainstorm')[0].live, true);

    const resumed = await h.sa.answerCheckpoint(job.jobId, { needsYouSeq: parked.needsYouSeq, action: 'continue' });
    assert.deepEqual([resumed.state, resumed.checkpoint], ['running', null]);
    const continued = h.events(job.jobId).at(-1);
    assert.deepEqual([continued.type, continued.phase, continued.visit, continued.forNeedsYouSeq], ['checkpoint-continued', 'spec-review', 1, parked.needsYouSeq]);
    assert.equal('text' in continued || 'baseline' in continued, false);

    const next = await h.drive(job.jobId);
    assert.deepEqual(h.worker.errors, []);
    assert.deepEqual([next.state, next.reason, next.detail.phase, next.detail.artifacts], ['needs-you', 'checkpoint', 'plan-review', ['plan', 'tasks']]);
    assert.deepEqual(steps(h.started(job.jobId)).slice(3), [['plan', null, 'author', 'planner'], ['plan-review', null, 'review', 'plan-reviewer']]);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('checkpoint feedback reruns the spec author with the note and a fresh review', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const { h, job, parked } = await guidedAtSpecCheckpoint();
    const specFile = path.join(primaryWt(job), ...artifactPaths(job).spec.split('/'));
    const seen = readFileSync(specFile);
    const got = await h.sa.answerCheckpoint(job.jobId, { needsYouSeq: parked.needsYouSeq, action: 'feedback', text: '  Name the config file.  ' });
    assert.equal(got.state, 'running');
    const fed = h.events(job.jobId).at(-1);
    assert.deepEqual(
      { type: fed.type, phase: fed.phase, visit: fed.visit, forNeedsYouSeq: fed.forNeedsYouSeq, text: fed.text, baseline: fed.baseline },
      { type: 'checkpoint-feedback', phase: 'spec-review', visit: 1, forNeedsYouSeq: parked.needsYouSeq, text: 'Name the config file.', baseline: { spec: sha256(seen) } },
    );

    const again = await h.drive(job.jobId);
    assert.deepEqual(h.worker.errors, []);
    assert.deepEqual([again.state, again.reason, again.detail.phase, again.detail.visit], ['needs-you', 'checkpoint', 'spec-review', 2]);
    assert.deepEqual(steps(h.started(job.jobId)).slice(3), [['spec', null, 'author', 'spec-writer'], ['spec-review', null, 'review', 'spec-reviewer']]);
    const [revise, review] = h.worker.cards().slice(-2);
    assert.equal(revise.checkpointNote, 'Name the config file.');
    assert.equal(review.checkpointNote, undefined);
    assert.equal(review.previousFindings, null, 'nothing from the first visit is read as current');
    assert.ok(Object.values(review.outputs).includes(`${ledgerOf(job)}/reviews/spec-review-c1-r1.md`), JSON.stringify(review.outputs));
    assert.notEqual(sha256(readFileSync(specFile)), sha256(seen), 'the revise changed the spec');
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('hand over sends first and records once', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const h = await harness({ handlers: handlersWith({ 'brainstorm:ask': () => HOLD }) });
    const job = await createFeature(h, { mode: 'semi-automatic' });
    await h.drive(job.jobId, launchedIn('brainstorm'));
    const [{ attemptId, live }] = h.started(job.jobId, 'brainstorm');
    assert.equal(live, true);
    const sent = [];
    let failNext = true;
    const send = h.factory.registry.sendInput;
    h.factory.registry.sendInput = async (id, text) => {
      if (text === HAND_OVER_TEXT) {
        sent.push(id);
        if (failNext) {
          failNext = false;
          throw new Error('the session went away');
        }
      }
      return send(id, text);
    };
    const handovers = () => h.events(job.jobId).filter((e) => e.type === 'attempt-handover');

    await assert.rejects(h.sa.handOver(job.jobId, attemptId), /the session went away/);
    assert.deepEqual(handovers(), [], 'a failed send records nothing');
    assert.deepEqual(await h.sa.handOver(job.jobId, attemptId), { alreadyRequested: false });
    assert.deepEqual(await h.sa.handOver(job.jobId, attemptId), { alreadyRequested: true });
    assert.equal(sent.length, 2, 'the failed send and one more; the repeat sends nothing');
    assert.deepEqual(handovers().map((e) => e.attemptId), [attemptId]);
    assert.equal(h.store.get(job.jobId).attempts.find((a) => a.attemptId === attemptId).handedOver, true);
    await rejectsWith(h.sa.handOver(job.jobId, 'no-such-attempt'), 'ERR_INVALID_STATE');
    await rejectsWith(h.sa.handOver('no-such-job', attemptId), 'ERR_UNKNOWN_JOB');
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('a typed reply reaches a live worker waiting in its chat, once per wait', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const h = await harness({ handlers: handlersWith({ 'brainstorm:ask': () => IDLE }) });
    const job = await createFeature(h, { mode: 'semi-automatic' });
    await h.drive(job.jobId, launchedIn('brainstorm'));
    const [{ attemptId }] = h.started(job.jobId, 'brainstorm');
    await h.drive(job.jobId, () => h.sa.liveTurn(job.jobId)?.status === 'reply');
    const { waitId } = h.sa.liveTurn(job.jobId);
    const sent = [];
    const send = h.factory.registry.sendInput;
    h.factory.registry.sendInput = async (id, text) => { sent.push(text); return send(id, text); };

    await rejectsWith(h.sa.replyLive(job.jobId, attemptId, { waitId, text: '   ' }), 'ERR_INVALID_ANSWER');
    await rejectsWith(h.sa.replyLive(job.jobId, attemptId, { waitId, text: 'x'.repeat(4001) }), 'ERR_INVALID_ANSWER');
    await rejectsWith(h.sa.replyLive(job.jobId, attemptId, { text: 'B' }), 'ERR_INVALID_ANSWER');
    await rejectsWith(h.sa.replyLive(job.jobId, attemptId, { waitId: 't:stale', text: 'B' }), 'ERR_REQUEST_GONE');
    assert.deepEqual(sent, [], 'nothing sent for a refused reply');
    assert.deepEqual(await h.sa.replyLive(job.jobId, attemptId, { waitId, text: '  B, grouped  ' }), { sent: true });
    assert.deepEqual(sent, ['B, grouped']);
    await rejectsWith(h.sa.replyLive(job.jobId, attemptId, { waitId, text: 'B' }), 'ERR_REQUEST_GONE');
    await rejectsWith(h.sa.replyLive(job.jobId, 'no-such-attempt', { waitId, text: 'B' }), 'ERR_INVALID_STATE');
    await rejectsWith(h.sa.replyLive('no-such-job', attemptId, { waitId, text: 'B' }), 'ERR_UNKNOWN_JOB');
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('hand over refuses an attempt that is not a live chat in flight', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const { h, job } = await guidedAtSpecCheckpoint();
    const [brainstorm] = h.started(job.jobId, 'brainstorm');
    const [spec] = h.started(job.jobId, 'spec');
    await rejectsWith(h.sa.handOver(job.jobId, brainstorm.attemptId), 'ERR_INVALID_STATE');
    await rejectsWith(h.sa.handOver(job.jobId, spec.attemptId), 'ERR_INVALID_STATE');
    assert.equal(h.events(job.jobId).some((e) => e.type === 'attempt-handover'), false);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('a stale or missing needsYouSeq is refused through the library', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const { h, job, parked } = await guidedAtSpecCheckpoint();
    const seq = parked.needsYouSeq;
    const count = h.events(job.jobId).length;
    const answer = (opts) => h.sa.answerCheckpoint(job.jobId, opts);
    await rejectsWith(answer({ action: 'continue' }), 'ERR_INVALID_REQUEST');
    await rejectsWith(answer({ needsYouSeq: String(seq), action: 'continue' }), 'ERR_INVALID_REQUEST');
    await rejectsWith(answer({ needsYouSeq: seq - 1, action: 'continue' }), 'ERR_INVALID_STATE');
    await assert.rejects(answer({ needsYouSeq: seq, action: 'skip' }), { code: 'ERR_INVALID_REQUEST', message: 'superagent: action must be continue or feedback' });
    await rejectsWith(answer({ needsYouSeq: seq }), 'ERR_INVALID_REQUEST');
    for (const text of ['', '   ', 'x'.repeat(4001), 5, undefined]) {
      await assert.rejects(answer({ needsYouSeq: seq, action: 'feedback', text }), { code: 'ERR_INVALID_REQUEST', message: 'superagent: feedback must be 1-4000 characters' }, String(text));
    }
    assert.equal(h.events(job.jobId).length, count, 'nothing appended');

    const other = await createFeature(h, { title: 'Ready one' });
    const ready = await readyToTry(h, other);
    await rejectsWith(h.sa.answerCheckpoint(other.jobId, { needsYouSeq: ready.needsYouSeq, action: 'continue' }), 'ERR_INVALID_STATE');

    await answer({ needsYouSeq: seq, action: 'continue' });
    await rejectsWith(answer({ needsYouSeq: seq, action: 'continue' }), 'ERR_INVALID_STATE');
    assert.equal(h.events(job.jobId).filter((e) => e.type === 'checkpoint-continued').length, 1);
    await h.sa.stop();
  } finally { registry._reset(); }
});

const LOOSE = {
  format: 1,
  id: 'loose',
  name: 'Spec, notes, then a late review',
  artifacts: { spec: 'spec.md', notes: 'notes.md' },
  phases: [
    { phase: 'spec', kind: 'author', role: 'spec-writer', inputs: ['idea'], outputs: ['spec'] },
    { phase: 'notes', kind: 'author', role: 'planner', inputs: ['spec'], outputs: ['notes'] },
    { phase: 'spec-review', kind: 'review', role: 'spec-reviewer', author: 'spec-writer', target: 'spec', maxRounds: 3 },
    { phase: 'accept', kind: 'human', inputs: ['spec', 'notes'] },
  ],
};

test('checkpoint feedback is refused where the checkpoint takes none', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const h = await harness({ handlers: handlersWith({ 'notes:author': ({ publish }) => publish() }) });
    await fs.mkdir(path.join(h.root, 'workflows'), { recursive: true });
    await fs.writeFile(path.join(h.root, 'workflows', 'loose.json'), JSON.stringify(LOOSE));
    const job = await createJob(h, { fixture: null, workflow: 'loose', mode: 'guided' });
    let parked = await h.drive(job.jobId);
    for (const phase of ['spec', 'notes']) {
      assert.deepEqual([parked.reason, parked.detail.phase, parked.detail.feedback], ['checkpoint', phase, true]);
      await h.sa.answerCheckpoint(job.jobId, { needsYouSeq: parked.needsYouSeq, action: 'continue' });
      parked = await h.drive(job.jobId);
    }
    assert.deepEqual(h.worker.errors, []);
    assert.deepEqual([parked.reason, parked.detail.phase, parked.detail.feedback], ['checkpoint', 'spec-review', false]);
    const count = h.events(job.jobId).length;
    await assert.rejects(
      h.sa.answerCheckpoint(job.jobId, { needsYouSeq: parked.needsYouSeq, action: 'feedback', text: 'Rename it.' }),
      { code: 'ERR_INVALID_REQUEST', message: 'superagent: this checkpoint takes no feedback' },
    );
    assert.equal(h.events(job.jobId).length, count);
    await h.sa.answerCheckpoint(job.jobId, { needsYouSeq: parked.needsYouSeq, action: 'continue' });
    const ready = await h.drive(job.jobId);
    assert.deepEqual([ready.state, ready.reason], ['needs-you', 'ready-to-try']);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('a checkpoint answer that lands before its append rejects is confirmed, not repeated', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const { h, job, parked } = await guidedAtSpecCheckpoint();
    const append = h.store.append;
    const failures = { before: 0, after: 0 };
    h.store.append = async (jobId, event) => {
      if (event.type === 'checkpoint-continued' && failures.before === 0) {
        failures.before += 1;
        throw new Error('disk full before the write');
      }
      const out = await append.call(h.store, jobId, event);
      if (event.type === 'checkpoint-feedback' && failures.after === 0) {
        failures.after += 1;
        throw new Error('disk full after the write');
      }
      return out;
    };
    const answer = (opts) => h.sa.answerCheckpoint(job.jobId, { needsYouSeq: parked.needsYouSeq, ...opts });

    await assert.rejects(answer({ action: 'continue' }), /disk full before the write/);
    assert.equal(h.store.get(job.jobId).reason, 'checkpoint', 'an append that did not land changes nothing');

    const got = await answer({ action: 'feedback', text: 'Name the config file.' });
    assert.deepEqual(failures, { before: 1, after: 1 });
    assert.equal(got.state, 'running');
    assert.deepEqual(got.checkpointResponses, [{ forNeedsYouSeq: parked.needsYouSeq, action: 'feedback' }]);
    assert.equal(got.visits.spec, 2);
    await rejectsWith(answer({ action: 'feedback', text: 'Name the config file.' }), 'ERR_INVALID_STATE');
    const evs = h.events(job.jobId);
    assert.equal(evs.filter((e) => e.type === 'checkpoint-feedback').length, 1);
    assert.equal(evs.filter((e) => e.type === 'checkpoint-continued').length, 0);
    await h.sa.stop();
  } finally { registry._reset(); }
});

function stubTranscripts() {
  const stub = {
    status: 'found',
    fileFor: (attemptId) => path.join(shared.root, `transcript-${attemptId}.jsonl`),
    find: async (job, attempt) => (stub.status === 'found' ? { status: 'found', file: stub.fileFor(attempt.attemptId), claudeSessionId: 'c1', cwd: shared.root } : { status: 'missing' }),
    usage: async () => { throw new Error('stubTranscripts: no usage in this test'); },
    verify: async () => false,
  };
  return stub;
}

test('a live recovery card names the previous transcript', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const transcripts = stubTranscripts();
    let h = await harness({ handlers: handlersWith({ 'brainstorm:ask': () => HOLD }), transcripts });
    const job = await createFeature(h, { mode: 'semi-automatic' });
    await h.drive(job.jobId, launchedIn('brainstorm'));
    const [first] = h.started(job.jobId, 'brainstorm');
    assert.equal(h.worker.cards()[0].previousTranscript, undefined, 'a first attempt has no previous transcript');

    for (const [n, expected] of [[2, () => transcripts.fileFor(first.attemptId)], [3, () => null]]) {
      if (n === 3) transcripts.status = 'missing';
      await h.sa.stop();
      h = await h.restart();
      await h.sa.start();
      await h.drive(job.jobId, startedIn('brainstorm', n));
      const recovery = h.started(job.jobId, 'brainstorm').at(-1);
      const previous = h.started(job.jobId, 'brainstorm').at(-2);
      assert.deepEqual([recovery.live, recovery.recovery, recovery.previousAttemptId], [true, true, previous.attemptId]);
      assert.equal(h.ended(job.jobId).find((e) => e.attemptId === previous.attemptId).outcome, 'interrupted');
      const [card] = h.worker.cards();
      assert.equal(card.attemptId, recovery.attemptId);
      assert.equal(card.previousTranscript, expected(), `recovery ${n - 1}`);
    }
    await h.sa.stop();
  } finally { registry._reset(); }
});

// --- Job modes end to end: scripted Semi-Automatic and Guided runs of the shipped feature workflow ---

const checkpointPhases = (h, jobId) => h.events(jobId).filter((e) => e.type === 'needs-you' && e.reason === 'checkpoint').map((e) => e.detail.phase);

async function continueAt(h, parked, phase, feedback = true) {
  assert.deepEqual([parked.state, parked.reason, parked.detail.phase, parked.detail.feedback], ['needs-you', 'checkpoint', phase, feedback]);
  await h.sa.answerCheckpoint(parked.jobId, { needsYouSeq: parked.needsYouSeq, action: 'continue' });
  const next = await h.drive(parked.jobId);
  assert.deepEqual(h.worker.errors, []);
  return next;
}

test('semi-automatic: a live brainstorm that idles, then hands over, reaches ready-to-try with no stand-in attempt', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const messages = [];
    const onMessage = (text, { card, publish }) => {
      messages.push([card.phaseId, text]);
      return text === HAND_OVER_TEXT ? publish({ questions: [] }) : HOLD;
    };
    const h = await harness({ handlers: handlersWith({ 'brainstorm:ask': () => IDLE }), onMessage });
    const job = await createFeature(h, { mode: 'semi-automatic' });
    await h.drive(job.jobId, launchedIn('brainstorm'));
    const [{ attemptId }] = h.started(job.jobId, 'brainstorm');
    // 30 minutes with the turn idle and no result, past limits.stallMinutes.
    for (let i = 0; i < 5; i++) await tickOnce(h);
    const waiting = h.store.get(job.jobId);
    assert.equal(waiting.state, 'running');
    assert.deepEqual(['liveChat', 'outcome'].map((k) => waiting.attempts.find((a) => a.attemptId === attemptId)[k]), [true, null]);
    assert.deepEqual(messages, [], 'nothing was sent after the card');

    assert.deepEqual(await h.sa.handOver(job.jobId, attemptId), { alreadyRequested: false });
    const done = await h.drive(job.jobId);
    assert.deepEqual(h.worker.errors, []);
    assert.deepEqual([done.state, done.reason], ['needs-you', 'ready-to-try']);
    assert.deepEqual(messages, [['brainstorm', HAND_OVER_TEXT]], 'the hand-over was the only message after the card');
    assert.equal(done.attempts.some((a) => a.role === 'stand-in'), false);
    assert.deepEqual(done.attempts.filter((a) => a.phase === 'brainstorm').map((a) => [a.attemptId, a.purpose, a.liveChat, a.outcome]), [[attemptId, 'ask', true, 'done']]);
    assert.deepEqual(h.events(job.jobId).filter((e) => e.type === 'attempt-nudged'), []);
    assert.deepEqual(h.events(job.jobId).filter((e) => e.type === 'attempt-handover').map((e) => e.attemptId), [attemptId]);
    assert.deepEqual(h.started(job.jobId).filter((e) => e.live).map((e) => e.attemptId), [attemptId], 'only the creative phase ran live');
    assert.deepEqual(brainstormLog(done), []);
    assert.equal(checkpointPhases(h, job.jobId).length, 0);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('guided: stops at spec, plan and implement checkpoints, one feedback round on spec, then ready-to-try', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const { h, job, parked } = await guidedAtSpecCheckpoint();
    await h.sa.answerCheckpoint(job.jobId, { needsYouSeq: parked.needsYouSeq, action: 'feedback', text: 'Name the config file.' });
    let next = await h.drive(job.jobId);
    assert.deepEqual(h.worker.errors, []);
    assert.equal(next.detail.visit, 2);
    next = await continueAt(h, next, 'spec-review');
    next = await continueAt(h, next, 'plan-review');
    const done = await continueAt(h, next, 'implement');
    assert.deepEqual([done.state, done.reason], ['needs-you', 'ready-to-try']);
    assert.deepEqual(checkpointPhases(h, job.jobId), ['spec-review', 'spec-review', 'plan-review', 'implement']);
    assert.deepEqual(steps(h.started(job.jobId)), [
      ['brainstorm', null, 'ask', 'brainstormer'],
      ['spec', null, 'author', 'spec-writer'],
      ['spec-review', null, 'review', 'spec-reviewer'],
      ['spec', null, 'author', 'spec-writer'],
      ['spec-review', null, 'review', 'spec-reviewer'],
      ['plan', null, 'author', 'planner'],
      ['plan-review', null, 'review', 'plan-reviewer'],
      ['implement', 'T1', 'implement', 'implementer'],
      ['implement', 'T1', 'task-review', 'task-reviewer'],
      ['implement', 'T2', 'implement', 'implementer'],
      ['implement', 'T2', 'task-review', 'task-reviewer'],
      ['test', null, 'test', 'tester'],
    ]);
    const specs = h.started(job.jobId, 'spec');
    assert.deepEqual(specs.map((e) => [e.checkpointRound, e.checkpointNote]), [[undefined, undefined], [1, 'Name the config file.']]);
    const reviews = h.started(job.jobId, 'spec-review');
    const reviewFiles = (attemptId) => Object.values(h.worker.cards().find((c) => c.attemptId === attemptId).outputs);
    assert.ok(reviewFiles(reviews[0].attemptId).includes(`${ledgerOf(job)}/reviews/spec-review-r1.md`));
    assert.ok(reviewFiles(reviews[1].attemptId).includes(`${ledgerOf(job)}/reviews/spec-review-c1-r1.md`));
    const files = await ledgerFiles(done);
    for (const rel of ['reviews/spec-review-r1.md', 'reviews/spec-review-c1-r1.md']) assert.ok(rel in files, rel);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('guided with a creative live failure goes stuck live-ended and Retry relaunches live', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const gaveUp = { status: 'failed', artifacts: [], summary: 'We agreed the idea cannot work as stated.', question: null };
    const router = fakeRouter();
    const h = await harness({ handlers: handlersWith({ 'brainstorm:ask': firstThen(gaveUp, ({ publish }) => publish({ questions: [] })) }), router });
    const job = await createGuided(h);
    const stuck = await h.drive(job.jobId);
    assert.deepEqual(h.worker.errors, []);
    assert.deepEqual([stuck.state, stuck.reason, stuck.detail.why, stuck.detail.phase, stuck.detail.summary], ['needs-you', 'stuck', 'live-ended', 'brainstorm', gaveUp.summary]);
    const [first] = h.started(job.jobId, 'brainstorm');
    assert.equal(first.live, true);
    assert.deepEqual([endOf(h, job.jobId, first.attemptId).outcome, endOf(h, job.jobId, first.attemptId).reason], ['failed', 'failed']);
    assert.equal(router.requests.length, 0, 'no router call');

    await h.sa.retryJob(job.jobId, { needsYouSeq: stuck.needsYouSeq, note: 'Keep it to one endpoint.' });
    const parked = await h.drive(job.jobId);
    assert.deepEqual(h.worker.errors, []);
    assert.deepEqual([parked.reason, parked.detail.phase], ['checkpoint', 'spec-review']);
    const relaunch = h.started(job.jobId, 'brainstorm').at(-1);
    assert.equal(h.started(job.jobId, 'brainstorm').length, 2);
    assert.deepEqual([relaunch.live, relaunch.recovery, relaunch.previousAttemptId, relaunch.retryNote], [true, true, first.attemptId, 'Keep it to one endpoint.']);
    const card = h.worker.cards().find((c) => c.attemptId === relaunch.attemptId);
    assert.deepEqual([card.live, card.retryNote], [true, 'Keep it to one endpoint.']);
    assert.equal(endOf(h, job.jobId, relaunch.attemptId).outcome, 'done');
    assert.equal(router.requests.length, 0);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('guided feedback round: subplan checkpoint is continue-only, then implement runs the round\'s tasks', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const h = await harness({ handlers: handlersWith({ triage: triageSays(SUBPLAN), 'plan:feedback-plan': roundTasks([task('R1', { dependsOn: ['T1'] }), task('R2', { dependsOn: ['R1'] })]) }) });
    const job = await createGuided(h);
    const ready = await readyToTry(h, job);
    await h.sa.giveFeedback(ready.jobId, { needsYouSeq: ready.needsYouSeq, text: 'Add a goodbye endpoint.' });
    const planned = await h.drive(job.jobId);
    assert.deepEqual(h.worker.errors, []);
    assert.deepEqual([planned.state, planned.reason, planned.detail.phase, planned.detail.feedback], ['needs-you', 'checkpoint', 'plan-review', false]);
    assert.deepEqual(roundSteps(h, job.jobId, 1), [
      ['accept', null, 'triage', 'triage'],
      ['plan', null, 'feedback-plan', 'planner'],
      ['plan-review', null, 'review', 'plan-reviewer'],
    ]);
    await assert.rejects(
      h.sa.answerCheckpoint(job.jobId, { needsYouSeq: planned.needsYouSeq, action: 'feedback', text: 'Split R1.' }),
      { code: 'ERR_INVALID_REQUEST', message: 'superagent: this checkpoint takes no feedback' },
    );

    const built = await continueAt(h, planned, 'plan-review', false);
    assert.deepEqual([built.reason, built.detail.phase, built.detail.feedback], ['checkpoint', 'implement', true]);
    assert.deepEqual(built.tasks.map((t) => [t.id, t.origin]), [['T1', 'plan'], ['R1', 'feedback'], ['R2', 'feedback']]);
    assert.deepEqual(roundSteps(h, job.jobId, 1).slice(3), [
      ['implement', 'R1', 'implement', 'implementer'],
      ['implement', 'R1', 'task-review', 'task-reviewer'],
      ['implement', 'R2', 'implement', 'implementer'],
      ['implement', 'R2', 'task-review', 'task-reviewer'],
    ]);
    assert.equal(h.started(job.jobId, 'implement').some((e) => e.task === 'T1'), false, 'the plan task is not run again');

    const done = await continueAt(h, built, 'implement');
    assert.deepEqual([done.state, done.reason], ['needs-you', 'ready-to-try']);
    assert.deepEqual(roundSteps(h, job.jobId, 1).slice(7), [['test', null, 'test', 'tester']]);
    assert.deepEqual(checkpointPhases(h, job.jobId), ['plan-review', 'implement']);
    await h.sa.stop();
  } finally { registry._reset(); }
});

// A result rejected only for committed test files, accepted without a rerun.
const TEST_FILE = 'tests/a.test.mjs';
const withTestFile = (fields = {}) => ({ card, publish }) => publish(fields, { files: { ...codeFiles(card), [TEST_FILE]: `// ${card.attemptId}\n` } });

async function stuckOnTestFile(over = {}) {
  const h = await harness({ handlers: handlersWith({ implement: withTestFile(), ...over }) });
  const job = await createJob(h);
  await fastForward(h, job, 'implement', { tasks: [task('T1')] });
  const stuck = await h.drive(job.jobId);
  assert.deepEqual([stuck.state, stuck.reason, stuck.commitTests], ['needs-you', 'stuck', false]);
  const offer = testOverrideOffer(stuck);
  const attempt = offer ? stuck.attempts.find((a) => a.attemptId === offer.attemptId) : null;
  return { h, job, stuck, offer, attempt };
}

const acceptResult = (h, job, opts) => h.sa.acceptRejectedResult(job.jobId, opts);

test('accept-result continues the job', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const { h, job, stuck, offer } = await stuckOnTestFile();
    assert.ok(offer, 'a test-file rejection is offered');
    const count = h.events(job.jobId).length;
    const sessions = h.factory.calls.length;
    const got = await acceptResult(h, job, { needsYouSeq: stuck.needsYouSeq, attemptId: offer.attemptId });
    const appended = h.events(job.jobId).slice(count);
    assert.deepEqual(appended.map((e) => e.type), ['job-settings-changed', 'attempt-overridden']);
    assert.equal(appended[0].commitTests, true);
    assert.deepEqual([appended[1].attemptId, appended[1].forNeedsYouSeq], [offer.attemptId, stuck.needsYouSeq]);
    assert.deepEqual([got.state, got.commitTests], ['running', true]);
    const overridden = got.attempts.find((a) => a.attemptId === offer.attemptId);
    assert.deepEqual([overridden.outcome, overridden.overridden], ['done', true]);
    assert.equal(h.factory.calls.length, sessions, 'nothing launched by the accept');
    await h.drive(job.jobId, (j, events) => events.some((e) => e.type === 'attempt-started' && e.purpose === 'task-review'));
    assert.deepEqual(steps(h.started(job.jobId)).at(-1), ['implement', 'T1', 'task-review', 'task-reviewer']);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('accept-result refuses a changed result.json, a moved branch and a changed ledger output', { timeout: TEST_TIMEOUT_MS }, async () => {
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const cases = {
    'result.json': async ({ attempt }) => {
      const file = path.join(attempt.dir, 'result.json');
      await fs.writeFile(file, `${await fs.readFile(file, 'utf8')} `);
      return /result\.json/;
    },
    branch: async ({ job }) => {
      git(job.repos[0].worktree, 'commit', '-q', '--allow-empty', '-m', 'moved');
      return /the job branch moved in primary \(was [0-9a-f]{7}, now [0-9a-f]{7}\)/;
    },
    output: async ({ job, attempt }) => {
      const rel = Object.keys(attempt.override.payload.outputs)[0];
      await fs.writeFile(path.join(job.repos[0].worktree, ...rel.split('/')), '# edited\n');
      return new RegExp(rel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    },
    'missing output': async ({ job, attempt }) => {
      const rel = Object.keys(attempt.override.payload.outputs)[0];
      await fs.rm(path.join(job.repos[0].worktree, ...rel.split('/')));
      return new RegExp(rel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    },
  };
  for (const [name, change] of Object.entries(cases)) {
    try {
      const s = await stuckOnTestFile();
      assert.ok(s.offer, name);
      assert.ok(Object.keys(s.attempt.override.payload.outputs).length > 0, 'the implementer has a required output');
      const what = await change(s);
      const count = s.h.events(s.job.jobId).length;
      await assert.rejects(acceptResult(s.h, s.job, { needsYouSeq: s.stuck.needsYouSeq, attemptId: s.offer.attemptId }), (err) => {
        assert.equal(err.code, 'ERR_RESULT_CHANGED', name);
        assert.match(err.message, what, name);
        return true;
      });
      assert.equal(s.h.events(s.job.jobId).length, count, `${name}: nothing appended`);
      assert.equal(s.h.store.get(s.job.jobId).commitTests, false, name);
      await s.h.sa.stop();
    } finally { registry._reset(); }
  }
});

test('accept-result refuses a stale or missing needsYouSeq and a wrong attemptId', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const { h, job, stuck, offer } = await stuckOnTestFile();
    const count = h.events(job.jobId).length;
    await rejectsWith(acceptResult(h, job, { attemptId: offer.attemptId }), 'ERR_INVALID_REQUEST');
    await rejectsWith(acceptResult(h, job, { needsYouSeq: String(stuck.needsYouSeq), attemptId: offer.attemptId }), 'ERR_INVALID_REQUEST');
    await rejectsWith(acceptResult(h, job, { needsYouSeq: stuck.needsYouSeq - 1, attemptId: offer.attemptId }), 'ERR_INVALID_STATE');
    const earlier = stuck.attempts.find((a) => a.phase === 'implement' && a.attemptId !== offer.attemptId);
    assert.ok(earlier, 'an earlier failed implement attempt');
    await rejectsWith(acceptResult(h, job, { needsYouSeq: stuck.needsYouSeq, attemptId: earlier.attemptId }), 'ERR_INVALID_STATE');
    await rejectsWith(acceptResult(h, job, { needsYouSeq: stuck.needsYouSeq, attemptId: 'nope' }), 'ERR_INVALID_STATE');
    assert.equal(h.events(job.jobId).length, count, 'nothing appended');
    assert.equal(h.store.get(job.jobId).commitTests, false);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('accept-result on a tester failure routes a fix task', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const findings = [{ id: 'E1', severity: 'major', text: 'GET /hello returns 500' }];
    const { h, job, stuck, offer } = await stuckOnTestFile({
      implement: publishCode(),
      test: ({ card, publish }) => publish({ status: 'failed', summary: '1 test fails', findings }, { files: { [TEST_FILE]: `// ${card.attemptId}\n` } }),
    });
    assert.equal(stuck.detail.phase, 'test');
    assert.ok(offer, 'a tester failure with findings is offered');
    await acceptResult(h, job, { needsYouSeq: stuck.needsYouSeq, attemptId: offer.attemptId });
    await h.drive(job.jobId, lastEvent('test-routed'));
    const routed = h.events(job.jobId).at(-1);
    assert.equal(routed.attemptId, offer.attemptId);
    assert.equal(routed.task.acceptance, 'GET /hello returns 500');
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('no offer for a blocked result', { timeout: TEST_TIMEOUT_MS }, async () => {
  try {
    const { h, job, stuck, offer } = await stuckOnTestFile({ implement: withTestFile({ status: 'blocked', summary: 'Cannot go on.' }) });
    assert.equal(offer, null);
    const { needsYou } = jobDetail(stuck, { isLive: () => false });
    assert.equal(needsYou.testOverride, null);
    assert.equal(needsYou.testOverrideRefused, 'the worker published blocked; use Retry');
    await rejectsWith(acceptResult(h, job, { needsYouSeq: stuck.needsYouSeq, attemptId: stuck.attempts.at(-1).attemptId }), 'ERR_INVALID_STATE');
    await h.sa.stop();
  } finally { registry._reset(); }
});
