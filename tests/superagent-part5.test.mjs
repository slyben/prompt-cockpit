import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import * as registry from '../src/session-registry.js';
import { tempDir, initRepo, sessionFactory, scriptedWorker, jobCreated, deferred, taskCreated, ev, missingTranscripts, T0, MIN } from './superagent-helpers.mjs';
import { createSuperagentStore } from '../src/superagent/store.js';
import { createSuperagentConfig, defaultConfig, MILESTONE_1_PIPELINE, MILESTONE_2_PIPELINE } from '../src/superagent/config.js';
import { RESULT_FILE, artifactPaths, attemptDir } from '../src/superagent/results.js';
import { createWorktree, defaultGit, slugify } from '../src/superagent/worktree.js';
import { createSuperagent, TICK_MS } from '../src/superagent/index.js';
import { workflowsDir } from '../src/superagent/workflows.js';
import { jobDetail } from '../src/superagent/view-model.js';

const quiet = () => {};
const gitIn = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const branchExists = (repo, branch) => {
  try {
    gitIn(repo, 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`);
    return true;
  } catch {
    return false;
  }
};

async function harness({ configJson = {}, ...over } = {}) {
  registry._reset();
  const root = await tempDir('sa-index-');
  const repo = path.join(root, 'repo');
  const baseSha = await initRepo(repo);
  const configFile = path.join(root, 'config.json');
  await fs.writeFile(configFile, JSON.stringify({ allowUnattendedWorkers: true, ...(typeof configJson === 'function' ? configJson(repo) : configJson) }));
  const jobsRoot = path.join(root, 'jobs');
  const worktreesRoot = path.join(root, 'worktrees');
  const globalWorkflows = path.join(root, 'workflows');
  const clock = { t: T0 };

  async function build({ storeOpts = {}, ...opts } = {}) {
    const store = createSuperagentStore({ rootDir: jobsRoot, now: () => clock.t, logImpl: quiet, ...storeOpts });
    const config = createSuperagentConfig({ filePath: configFile, home: root });
    await config.load();
    const factory = sessionFactory(registry);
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
      workflowDirs: { builtin: workflowsDir(), global: globalWorkflows },
      transcripts: missingTranscripts(),
      ...opts,
    });
    const events = (jobId) => readFileSync(path.join(jobsRoot, jobId, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const inputs = () => [...factory.impls.values()].flatMap((impl) => impl.allInputs ?? []);
    return {
      root, repo, baseSha, jobsRoot, worktreesRoot, globalWorkflows, configFile, clock, store, config, factory, sa, events, inputs,
      dirFor: (job, attemptId) => attemptDir(job.repos[0].worktree, { jobId: job.jobId, phase: 'spec', task: null, attemptId }),
      started: (jobId) => events(jobId).filter((e) => e.type === 'attempt-started'),
      async restart(opts2 = {}) {
        registry._reset();
        return build(opts2);
      },
    };
  }
  return build(over);
}

// Plays the spec-writer: writes the spec in the worktree (a ledger job commits
// no artifact) and publishes a valid result.json via result.json.tmp + rename.
async function publishSpec(job, attempt) {
  const wt = job.repos[0].worktree;
  const rel = artifactPaths(job).spec;
  await fs.mkdir(path.dirname(path.join(wt, ...rel.split('/'))), { recursive: true });
  await fs.writeFile(path.join(wt, ...rel.split('/')), '# Hello design\n');
  await fs.mkdir(attempt.dir, { recursive: true });
  const body = {
    jobId: job.jobId,
    phaseId: 'spec',
    taskId: null,
    attemptId: attempt.attemptId,
    status: 'done',
    artifacts: [rel],
    summary: 'Wrote the hello design.',
    question: null,
  };
  await fs.writeFile(path.join(attempt.dir, `${RESULT_FILE}.tmp`), JSON.stringify(body));
  await fs.rename(path.join(attempt.dir, `${RESULT_FILE}.tmp`), path.join(attempt.dir, RESULT_FILE));
}

function rejectionSpy() {
  const seen = [];
  const on = (reason) => seen.push(reason);
  process.on('unhandledRejection', on);
  return {
    seen,
    async stop() {
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      process.off('unhandledRejection', on);
    },
  };
}

const create = (h, over = {}) => h.sa.createJob({ title: 'Add hello', idea: 'Add hello.txt', primaryRepo: h.repo, fixture: 'milestone-1', ...over });





const until = async (cond, what) => {
  for (let i = 0; i < 200; i++) {
    if (await cond()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
};




















const createM2 = (h, over = {}) => create(h, { fixture: 'milestone-2', ...over });

let synthetic = 0;
const syntheticId = () => `${(++synthetic).toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`;

// Records a finished attempt straight into the store, as if a worker had run.
async function recordAttempt(h, job, { phase, purpose = 'author', round = null, final = false, task = null, outcome = 'done', feedbackRound = 0, ...end }) {
  const attemptId = syntheticId();
  await h.store.append(job.jobId, { type: 'attempt-started', attemptId, phase, task, role: 'stand-in', model: 'claude-opus-5-5', n: 1, recovery: false, previousAttemptId: null, dir: null, purpose, round, final, ...(feedbackRound > 0 && { feedbackRound }) });
  await h.store.append(job.jobId, { type: 'attempt-ended', attemptId, outcome, ...end });
  return attemptId;
}

const M2_STEPS = {
  spec: (h, job) => recordAttempt(h, job, { phase: 'spec' }),
  'spec-review': (h, job) => h.store.append(job.jobId, ev.phaseCompleted('spec-review', 1)),
  plan: (h, job) => recordAttempt(h, job, { phase: 'plan' }),
  'plan-review': (h, job) => h.store.append(job.jobId, ev.phaseCompleted('plan-review', 1)),
  implement: async (h, job) => {
    await h.store.append(job.jobId, ev.tasksLoaded([taskCreated('T1')]));
    await h.store.append(job.jobId, ev.phaseCompleted('implement', 1));
  },
};

async function advanceTo(h, job, phaseId) {
  while (h.store.get(job.jobId).phaseId !== phaseId) await M2_STEPS[h.store.get(job.jobId).phaseId](h, job);
}

const BLOCKER = { id: 'B1', severity: 'blocker', text: 'the spec omits error handling' };
const MAJOR = { id: 'M1', severity: 'major', text: 'name the config file' };

// Three review rounds whose fixes decline both findings, then one verifier.
async function reviewToVerdict(h, job, verified) {
  for (let round = 1; round <= 3; round++) {
    await recordAttempt(h, job, { phase: 'spec-review', purpose: 'review', round, verdict: 'changes', findings: [BLOCKER, MAJOR] });
    await recordAttempt(h, job, {
      phase: 'spec-review',
      purpose: 'fix',
      round,
      final: round === 3,
      findings: [{ ...BLOCKER, disposition: 'declined: out of scope' }, { ...MAJOR, disposition: 'declined: kept as is' }],
    });
  }
  await recordAttempt(h, job, { phase: 'spec-review', purpose: 'verify', verified: [{ id: 'B1', verified, evidence: 'src/app.js:12 throws on a missing file' }] });
}

function failingAppendOpen() {
  const arm = { next: false };
  const openImpl = async (file, flags) => {
    const fh = await fs.open(file, flags);
    if (flags !== 'a' || !arm.next) return fh;
    arm.next = false;
    return {
      write: (buf) => fh.write(buf),
      datasync: async () => {
        await fh.datasync();
        throw new Error('injected datasync failure');
      },
      close: () => fh.close(),
    };
  };
  return { arm, openImpl };
}

const noJobDirs = async (jobsRoot) => {
  const entries = await fs.readdir(jobsRoot).catch((err) => (err.code === 'ENOENT' ? [] : Promise.reject(err)));
  assert.deepEqual(entries, []);
};

const writeTasksFile = async (job, text) => {
  const file = path.join(job.repos[0].worktree, ...artifactPaths(job).tasks.split('/'));
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
};



const plainFolder = async (h) => {
  const plain = path.join(h.root, 'plain');
  await fs.mkdir(plain, { recursive: true });
  return plain;
};



// --- Plan 7: jobs are created from a workflow ---

const NOTE_PROMPT = '# Note writer\n\nNOTE-WRITER-MARKER\n';
const QUICK = {
  format: 1,
  id: 'quick',
  name: 'Quick note',
  artifacts: { note: 'docs/notes/{date}-{slug}.md' },
  phases: [
    { phase: 'write', kind: 'author', role: 'note-writer', inputs: ['idea'], outputs: ['note'] },
    { phase: 'accept', kind: 'human', inputs: ['note'] },
  ],
  roles: { 'note-writer': { prompt: 'prompts/note-writer.md', model: 'claude-sonnet-5-5', maxTurns: 12 } },
};

async function writeWorkflow(dir, doc, { file = `${doc.id}.json`, prompts = { 'note-writer.md': NOTE_PROMPT } } = {}) {
  await fs.mkdir(path.join(dir, 'prompts'), { recursive: true });
  await fs.writeFile(path.join(dir, file), JSON.stringify(doc));
  for (const [name, text] of Object.entries(prompts)) await fs.writeFile(path.join(dir, 'prompts', name), text);
}

const projectWorkflows = (repo) => path.join(repo, '.superpowers', 'superagent', 'workflows');
const createFrom = (h, workflow, over = {}) => create(h, { fixture: null, workflow, ...over });
// As a pre-Plan-7 config.json wrote it: no `test` flag.
const shortPipeline = () => defaultConfig().pipeline.map(({ test, ...p }) => (p.phase === 'spec-review' ? { ...p, maxRounds: 1 } : p));












// The win32 guard's arithmetic, written out independently of index.js:
// <root>/<slug>/primary/.superpowers/superagent/<jobId>/attempts/<phase>
// [/<12-char task>]/<36-char attempt id>/result.json.tmp. milestone-1's
// longest phase is spec; milestone-2's is implement with a task segment.
const FIXED_JOB = '0123abcd-0000-4000-8000-000000000000';
const M1_LONGEST = ['spec'];
const M2_LONGEST = ['implement', 'f'.repeat(12)];
const longestPath = (root, slug, segments) => path.join(path.resolve(root), slug, 'primary', '.superpowers', 'superagent', FIXED_JOB, 'attempts', ...segments, 'f'.repeat(36), 'result.json.tmp').length;
// A root under the harness's temp dir for which the longest path is `length`.
const rootFor = (base, slug, segments, length) => {
  const pad = length - longestPath(base, slug, segments) - 1;
  assert.ok(pad > 0, 'the temp dir leaves room for the boundary root');
  const root = path.join(base, 'w'.repeat(pad));
  assert.equal(longestPath(root, slug, segments), length);
  return root;
};
const win32 = (worktreesRoot) => harness({ platform: 'win32', worktreesRoot, idImpl: () => FIXED_JOB });











const lineCount = (h, jobId) => readFileSync(path.join(h.jobsRoot, jobId, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).length;








// A two-repo worktree job at ready-to-try. `failRename(args, cwd)` returning
// true makes that `git branch -m` fail.
async function readyTwoRepoJob({ failRename = () => false } = {}) {
  const extra = path.join(await tempDir('sa-index-rename-'), 'lib');
  await initRepo(extra);
  const git = async (args, opts) => {
    if (args[0] === 'branch' && args[1] === '-m' && failRename(args, path.resolve(opts.cwd))) return { code: 128, stdout: '', stderr: 'fatal: injected' };
    return defaultGit(args, opts);
  };
  const h = await harness({ git });
  const job = await create(h, { additionalRepos: [extra] });
  await h.store.append(job.jobId, { type: 'needs-you', reason: 'ready-to-try', detail: null });
  return { h, extra, job: h.store.get(job.jobId), origins: [h.repo, extra] };
}

const tailTypes = (h, jobId, n) => h.events(jobId).slice(-n).map((e) => e.type);









// A commit on the job branch in every worktree, and, with `remote`, a bare
// upstream for each origin's parent branch.
async function withWork({ h, job, origins }, { remote = true } = {}) {
  const parent = gitIn(origins[0], 'symbolic-ref', '--short', 'HEAD');
  const remotes = [];
  for (const [i, repo] of job.repos.entries()) {
    await fs.writeFile(path.join(repo.worktree, `work-${repo.id}.txt`), 'work\n');
    gitIn(repo.worktree, 'add', `work-${repo.id}.txt`);
    gitIn(repo.worktree, 'commit', '-q', '-m', `work in ${repo.id}`);
    if (!remote) continue;
    const bare = path.join(path.dirname(origins[i]), `${path.basename(origins[i])}-remote.git`);
    gitIn(path.dirname(origins[i]), 'init', '-q', '--bare', bare);
    gitIn(origins[i], 'remote', 'add', 'origin', bare);
    gitIn(origins[i], 'push', '-q', '-u', 'origin', parent);
    remotes.push(bare);
  }
  return { parent, remotes };
}




// A conflict in lib only: its parent got its own work-lib.txt meanwhile.
async function conflictingTwoRepoJob() {
  const ready = await readyTwoRepoJob();
  const { origins } = ready;
  const { parent } = await withWork(ready, { remote: false });
  await fs.writeFile(path.join(origins[1], 'work-lib.txt'), 'theirs\n');
  gitIn(origins[1], 'add', 'work-lib.txt');
  gitIn(origins[1], 'commit', '-q', '-m', 'theirs');
  return { ...ready, parent, before: origins.map((o) => gitIn(o, 'rev-parse', `refs/heads/${parent}`)) };
}

const resolvingMerger = ({ card }) => {
  for (const m of card.merge) {
    for (const file of m.conflicts) writeFileSync(path.join(m.folder, file), 'both\n');
    gitIn(m.folder, 'add', '--', ...m.conflicts);
    gitIn(m.folder, 'commit', '-q', '--no-edit');
  }
  return { status: 'done', artifacts: [], summary: 'kept both sides', question: null };
};

// The push after a merge resolved in a tick runs on the job's queue after it,
// so a wait for it polls in real time.
async function tickUntil(h, jobId, done, { max = 10 } = {}) {
  for (let i = 0; i < max && !done(h.store.get(jobId)); i++) {
    await h.sa.tick();
    await h.sa.drain();
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return h.store.get(jobId);
}











// --- Give feedback (step 6): the supervisor records, routes and appends rounds ---

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const ledgerRoot = (job) => `.superpowers/superagent/${job.jobId}/artifacts`;

async function writeLedger(job, files) {
  const wt = job.repos[0].worktree;
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(wt, ...`${ledgerRoot(job)}/${rel}`.split('/'));
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text);
  }
}

// A milestone-2 job whose T1 was implemented and reviewed, at ready-to-try.
async function readyM2(h, over = {}) {
  const job = await createM2(h, over);
  await advanceTo(h, job, 'implement');
  await h.store.append(job.jobId, ev.tasksLoaded([taskCreated('T1')]));
  await recordAttempt(h, job, { phase: 'implement', task: 'T1', purpose: 'implement' });
  await recordAttempt(h, job, { phase: 'implement', task: 'T1', purpose: 'task-review', round: 1, verdict: 'approve', findings: [] });
  await h.store.append(job.jobId, ev.phaseCompleted('implement', 1));
  await recordAttempt(h, job, { phase: 'test', purpose: 'test' });
  await h.sa.tick();
  const ready = h.store.get(job.jobId);
  assert.deepEqual([ready.state, ready.reason], ['needs-you', 'ready-to-try']);
  return ready;
}

const FIX_DECISION = { route: 'fix', summary: 'One more task.', requirementChanges: ['hello says hi'], task: { title: 'Say hi', repos: ['primary'], acceptance: 'GET /hello says hi', verify: 'npm test' } };
const SUBPLAN_DECISION = { route: 'subplan', summary: 'A small plan.', requirementChanges: [] };
const typed = (h, jobId, type) => h.events(jobId).filter((e) => e.type === type);
const roundTasksFile = (job, round) => path.join(job.repos[0].worktree, ...`${ledgerRoot(job)}/feedback/round-${round}/outputs/tasks.json`.split('/'));





test('feedback works when the workflow file is gone', async () => {
  try {
    const h = await harness();
    const feature = JSON.parse(await fs.readFile(path.join(workflowsDir(), 'feature.json'), 'utf8'));
    const doc = { ...feature, id: 'my-feature', name: 'My feature' };
    await fs.mkdir(h.globalWorkflows, { recursive: true });
    const file = path.join(h.globalWorkflows, 'my-feature.json');
    await fs.writeFile(file, JSON.stringify(doc));
    const job = await createFrom(h, 'my-feature');
    assert.equal(h.store.get(job.jobId).workflow.id, 'my-feature');
    await h.store.append(job.jobId, { type: 'needs-you', reason: 'ready-to-try', detail: null });
    await fs.rm(file);
    const got = await h.sa.giveFeedback(job.jobId, { needsYouSeq: h.store.get(job.jobId).needsYouSeq, text: 'more' });
    assert.equal(got.feedbackRound, 1);
    assert.equal(typed(h, job.jobId, 'feedback-given')[0].triageModel.model, 'claude-sonnet-5-5');
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('feedback and accept on one needs-you: only the first lands', async () => {
  try {
    for (const feedbackFirst of [true, false]) {
      const h = await harness();
      const job = await readyM2(h);
      const seq = job.needsYouSeq;
      const calls = [() => h.sa.giveFeedback(job.jobId, { needsYouSeq: seq, text: 'more' }), () => h.sa.accept(job.jobId, { needsYouSeq: seq })];
      const [a, b] = await Promise.allSettled((feedbackFirst ? calls : calls.reverse()).map((call) => call()));
      assert.equal(a.status, 'fulfilled');
      assert.equal(b.status, 'rejected');
      assert.equal(b.reason.code, 'ERR_INVALID_STATE');
      const landed = h.events(job.jobId).filter((e) => e.type === 'feedback-given' || e.type === 'job-accepted').map((e) => e.type);
      assert.deepEqual(landed, [feedbackFirst ? 'feedback-given' : 'job-accepted']);
      await h.sa.stop();
    }
  } finally { registry._reset(); }
});

test('routes after a restart before feedback-routed', async () => {
  try {
    const h = await harness();
    const job = await readyM2(h);
    await h.sa.giveFeedback(job.jobId, { needsYouSeq: job.needsYouSeq, text: 'Also say hi.' });
    const triage = await recordAttempt(h, job, { phase: 'accept', purpose: 'triage', feedbackRound: 1, triage: FIX_DECISION });
    await h.sa.stop();

    const fresh = await h.restart();
    await fresh.sa.start();
    await fresh.sa.tick();
    await fresh.sa.tick();
    const routed = typed(fresh, job.jobId, 'feedback-routed');
    const id = `B1-${triage.slice(0, 8)}`;
    assert.deepEqual(routed.map(({ type, round, attemptId, route, task }) => ({ type, round, attemptId, route, task })), [{
      type: 'feedback-routed', round: 1, attemptId: triage, route: 'fix',
      task: { id, title: 'Say hi', repos: ['primary'], dependsOn: [], acceptance: 'GET /hello says hi', verify: 'npm test' },
    }]);
    const got = fresh.store.get(job.jobId);
    assert.deepEqual(got.tasks.filter((t) => t.origin === 'feedback'), [{ id, title: 'Say hi', repos: ['primary'], dependsOn: [], acceptance: 'GET /hello says hi', verify: 'npm test', origin: 'feedback', round: 1, fromAttemptId: triage }]);
    assert.equal(got.phaseId, 'implement');
    const launched = fresh.started(job.jobId).at(-1);
    assert.deepEqual([launched.phase, launched.task, launched.feedbackRound], ['implement', id, 1]);
    await fresh.sa.stop();
  } finally { registry._reset(); }
});

// A subplan round whose planner wrote the round's files and whose plan review completed.
async function subplanReviewed(h, tasksText) {
  const job = await readyM2(h);
  await h.sa.giveFeedback(job.jobId, { needsYouSeq: job.needsYouSeq, text: 'Add a goodbye.' });
  const triage = await recordAttempt(h, job, { phase: 'accept', purpose: 'triage', feedbackRound: 1, triage: SUBPLAN_DECISION });
  await h.store.append(job.jobId, { type: 'feedback-routed', round: 1, attemptId: triage, route: 'subplan' });
  await recordAttempt(h, job, { phase: 'plan', purpose: 'feedback-plan', feedbackRound: 1 });
  await h.store.append(job.jobId, ev.phaseCompleted('plan-review', 2));
  const file = roundTasksFile(job, 1);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, tasksText);
  assert.equal(h.store.get(job.jobId).phaseId, 'implement');
  return job;
}

test('appends round tasks after a restart before tasks-appended', async () => {
  try {
    const h = await harness();
    const job = await subplanReviewed(h, JSON.stringify([{ id: 'R1', title: 'Goodbye', repos: ['primary'], dependsOn: ['T1'], acceptance: 'GET /bye works', verify: '' }]));
    await h.sa.stop();
    const fresh = await h.restart();
    await fresh.sa.start();
    await fresh.sa.tick();
    await fresh.sa.tick();
    const appended = typed(fresh, job.jobId, 'tasks-appended');
    assert.equal(appended.length, 1);
    assert.equal(appended[0].round, 1);
    assert.deepEqual(appended[0].tasks.map((t) => [t.id, t.dependsOn, t.origin, t.round]), [['R1', ['T1'], 'feedback', 1]]);
    const got = fresh.store.get(job.jobId);
    assert.deepEqual(got.tasks.map((t) => t.id), ['T1', 'R1']);
    assert.equal(got.visits.implement, 2);
    const launched = fresh.started(job.jobId).at(-1);
    assert.deepEqual([launched.phase, launched.task, launched.purpose], ['implement', 'R1', 'implement']);
    await fresh.sa.stop();
  } finally { registry._reset(); }
});

test('invalid round tasks go stuck with the round', async () => {
  try {
    const h = await harness();
    const job = await subplanReviewed(h, JSON.stringify([{ id: 't1', title: 'Clash', repos: ['primary'], dependsOn: [], acceptance: 'x', verify: '' }]));
    await h.sa.tick();
    const parked = h.events(job.jobId).at(-1);
    assert.deepEqual([parked.type, parked.reason, parked.detail.why, parked.detail.round], ['needs-you', 'stuck', 'tasks-invalid', 1]);
    assert.match(parked.detail.errors[0], /collides with an existing task/);
    assert.equal(typed(h, job.jobId, 'tasks-appended').length, 0);
    await h.sa.stop();

    // A feedback task id is reserved like a generated fix id.
    const other = await harness();
    const reserved = await subplanReviewed(other, JSON.stringify([{ id: 'B1-0123abcd', title: 'Taken', repos: ['primary'], dependsOn: [], acceptance: 'x', verify: '' }]));
    await other.sa.tick();
    assert.match(other.events(reserved.jobId).at(-1).detail.errors[0], /reserved/);
    await other.sa.stop();
  } finally { registry._reset(); }
});

test('retry in a round never resumes from an earlier round\'s attempt', async () => {
  try {
    const h = await harness();
    const job = await readyM2(h);
    await h.sa.giveFeedback(job.jobId, { needsYouSeq: job.needsYouSeq, text: 'more' });
    const triage = await recordAttempt(h, job, { phase: 'accept', purpose: 'triage', feedbackRound: 1, triage: FIX_DECISION });
    await h.store.append(job.jobId, { type: 'feedback-routed', round: 1, attemptId: triage, route: 'fix', task: { id: 'B1-00000000', title: 'Say hi', repos: ['primary'], dependsOn: [], acceptance: 'hi', verify: '' } });
    await recordAttempt(h, job, { phase: 'implement', task: 'B1-00000000', purpose: 'implement', feedbackRound: 1 });
    await recordAttempt(h, job, { phase: 'implement', task: 'B1-00000000', purpose: 'task-review', round: 1, verdict: 'approve', findings: [], feedbackRound: 1 });
    await h.store.append(job.jobId, ev.phaseCompleted('implement', 2));
    assert.equal(h.store.get(job.jobId).phaseId, 'test');
    await h.store.append(job.jobId, { type: 'needs-you', reason: 'stuck', detail: { phase: 'test', task: null, why: 'attempt-cap' } });
    const retried = await h.sa.retryJob(job.jobId, { needsYouSeq: h.store.get(job.jobId).needsYouSeq });
    const event = typed(h, job.jobId, 'job-retried').at(-1);
    assert.deepEqual([event.phase, event.feedbackRound, event.fromAttemptId, event.reopen], ['test', 1, null, undefined]);
    assert.equal(retried.retries.at(-1).feedbackRound, 1);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('a round-0 retry event carries feedbackRound 0', async () => {
  try {
    const h = await harness();
    const job = await create(h);
    await h.store.append(job.jobId, { type: 'needs-you', reason: 'stuck', detail: { phase: 'spec', task: null, why: 'attempt-cap' } });
    await h.sa.retryJob(job.jobId, {});
    assert.equal(typed(h, job.jobId, 'job-retried')[0].feedbackRound, 0);
    await h.sa.stop();
  } finally { registry._reset(); }
});

// --- user folders (settings, setUserFolders, job-created.userFolders) ---

async function writeFeatureCopy(file, id) {
  const doc = JSON.parse(await fs.readFile(path.join(workflowsDir(), 'feature.json'), 'utf8'));
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify({ ...doc, id, name: id }));
}
async function writeText(file, text) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
}
const rowItem = (row, key, name) => row[key].find((i) => (key === 'prompts' ? i.file : i.id ?? i.name) === name);

test('createJob records userFolders in order, skipping invalid entries', async () => {
  const h = await harness({ configJson: () => ({}) });
  const u1 = path.join(h.root, 'u1');
  const u2 = path.join(h.root, 'u2');
  await fs.writeFile(h.configFile, JSON.stringify({ allowUnattendedWorkers: true, userFolders: [u1, 'relative', u2] }));
  const h2 = await h.restart();
  const job = await create(h2);
  const created = h2.events(job.jobId).find((e) => e.type === 'job-created');
  assert.deepEqual(created.userFolders, [u1, u2]);
  assert.equal('userFolder' in created, false);
});

test('settings lists each folder with used, shadowed and invalid items', async () => {
  const h = await harness();
  const u1 = path.join(h.root, 'u1');
  const u2 = path.join(h.root, 'u2');
  await fs.writeFile(h.configFile, JSON.stringify({ userFolders: [u1, u2] }));
  await writeFeatureCopy(path.join(u1, 'workflows', 'x.json'), 'x');
  await writeFeatureCopy(path.join(u2, 'workflows', 'x.json'), 'x');
  await writeText(path.join(u2, 'workflows', 'broken.json'), '{');
  await writeFeatureCopy(path.join(h.globalWorkflows, 'y.json'), 'y');
  await writeText(path.join(u1, 'prompts', 'tester.md'), 'u1');
  await writeText(path.join(u2, 'prompts', 'tester.md'), 'u2');
  await writeText(path.join(u2, 'prompts', 'contract.md'), 'c');
  const { sa } = await h.restart();
  const s = await sa.settings();
  assert.equal(s.isDefault, false);
  assert.deepEqual(s.folders.map((f) => [f.resolved, f.fixed, f.exists]), [[u1, false, true], [u2, false, true], [h.globalWorkflows, true, true]]);
  const [r1, r2, global] = s.folders;
  assert.deepEqual([r1.index, r1.configured, r2.index, global.index, global.configured], [0, u1, 1, null, null]);
  assert.deepEqual([rowItem(r1, 'workflows', 'x').status, rowItem(r1, 'workflows', 'x').shadowedBy], ['used', null]);
  assert.deepEqual([rowItem(r2, 'workflows', 'x').status, rowItem(r2, 'workflows', 'x').shadowedBy], ['shadowed', u1]);
  assert.equal(rowItem(r2, 'workflows', 'broken.json').status, 'invalid');
  assert.equal(rowItem(global, 'workflows', 'y').status, 'used');
  assert.deepEqual(global.prompts, []);
  assert.deepEqual([rowItem(r1, 'prompts', 'tester.md').status, rowItem(r1, 'prompts', 'tester.md').reason], ['used', null]);
  assert.deepEqual([rowItem(r2, 'prompts', 'tester.md').status, rowItem(r2, 'prompts', 'tester.md').shadowedBy], ['shadowed', u1]);
  assert.deepEqual([rowItem(r2, 'prompts', 'contract.md').status, rowItem(r2, 'prompts', 'contract.md').reason], ['ignored', 'the contract is built in']);
  assert.equal(rowItem(r1, 'workflows', 'x').doc, undefined);
});

test('a global workflow shadowed by a user folder names that folder', async () => {
  const h = await harness();
  const u1 = path.join(h.root, 'u1');
  await fs.writeFile(h.configFile, JSON.stringify({ userFolders: [u1] }));
  await writeFeatureCopy(path.join(u1, 'workflows', 'g.json'), 'g');
  await writeFeatureCopy(path.join(h.globalWorkflows, 'g.json'), 'g');
  const { sa } = await h.restart();
  const global = (await sa.settings()).folders.at(-1);
  assert.deepEqual([rowItem(global, 'workflows', 'g').status, rowItem(global, 'workflows', 'g').shadowedBy], ['shadowed', u1]);
});

test('setUserFolders keeps stored entries as-is', async () => {
  const h = await harness();
  const gone = path.join(h.root, 'gone');
  const fresh = path.join(h.root, 'new');
  await fs.writeFile(h.configFile, JSON.stringify({ userFolders: [gone, 'relative'] }));
  const { sa } = await h.restart();
  const s = await sa.setUserFolders(['relative', gone, fresh]);
  assert.equal(existsSync(path.join(fresh, 'workflows')), true);
  assert.equal(existsSync(path.join(fresh, 'prompts')), true);
  assert.equal(existsSync(gone), false);
  assert.deepEqual(JSON.parse(await fs.readFile(h.configFile, 'utf8')).userFolders, ['relative', gone, fresh]);
  assert.deepEqual(s.folders.map((f) => f.configured), ['relative', gone, fresh, null]);
  assert.ok(s.folders[0].error);
});

test('setUserFolders refuses a duplicate new folder', async () => {
  const h = await harness();
  const a = path.join(h.root, 'a');
  await fs.writeFile(h.configFile, JSON.stringify({ userFolders: [a] }));
  const before = await fs.readFile(h.configFile, 'utf8');
  const { sa } = await h.restart();
  await assert.rejects(sa.setUserFolders([a, a + path.sep]), (err) => err.code === 'ERR_INVALID_REQUEST' && /same folder as #1/.test(err.message));
  await assert.rejects(sa.setUserFolders([a, 'relative']), (err) => err.code === 'ERR_INVALID_REQUEST');
  assert.equal(await fs.readFile(h.configFile, 'utf8'), before);
});

test('setUserFolders leaves config.json untouched when a folder cannot be created', async () => {
  const h = await harness();
  const blocker = path.join(h.root, 'blocker');
  await fs.writeFile(blocker, 'a file');
  await fs.writeFile(h.configFile, JSON.stringify({ userFolders: [] }));
  const before = await fs.readFile(h.configFile, 'utf8');
  const { sa } = await h.restart();
  await assert.rejects(sa.setUserFolders([path.join(blocker, 'inside')]), (err) => err.code === 'ERR_INVALID_FOLDER');
  assert.equal(await fs.readFile(h.configFile, 'utf8'), before);
});

test('setUserFolders(null) resets to the default', async () => {
  const h = await harness();
  await fs.writeFile(h.configFile, JSON.stringify({ userFolders: [path.join(h.root, 'a')], userFolder: path.join(h.root, 'b') }));
  const { sa } = await h.restart();
  const s = await sa.setUserFolders(null);
  assert.equal(s.isDefault, true);
  assert.equal(s.folders[0].resolved, path.join(h.root, '.prompt-cockpit'));
  assert.deepEqual(JSON.parse(await fs.readFile(h.configFile, 'utf8')), {});
});

test('overlapping setUserFolders calls do not lose a write', async () => {
  const h = await harness();
  const a = path.join(h.root, 'a');
  const b = path.join(h.root, 'b');
  await fs.writeFile(h.configFile, JSON.stringify({ userFolders: [] }));
  const { sa } = await h.restart();
  const first = sa.setUserFolders([a]);
  const second = sa.setUserFolders([a, b]);
  await Promise.all([first, second]);
  assert.deepEqual(JSON.parse(await fs.readFile(h.configFile, 'utf8')).userFolders, [a, b]);
  assert.equal(existsSync(path.join(a, 'workflows')), true);
  assert.equal(existsSync(path.join(b, 'prompts')), true);
});

test('a non-array setting shows as one invalid row and hides nothing', async () => {
  const h = await harness();
  await fs.writeFile(h.configFile, JSON.stringify({ userFolders: 'x' }));
  await writeFeatureCopy(path.join(h.globalWorkflows, 'y.json'), 'y');
  const { sa } = await h.restart();
  const s = await sa.settings();
  assert.equal(s.error, 'userFolders must be a list of paths');
  assert.deepEqual([s.folders[0].index, s.folders[0].error], [null, s.error]);
  assert.equal(rowItem(s.folders.at(-1), 'workflows', 'y').status, 'used');
  const { workflows } = await sa.listWorkflows(h.repo);
  const user = workflows.filter((w) => w.source === 'user');
  assert.deepEqual(user.map((w) => [w.id, w.valid]), [[null, false]]);
  assert.ok(workflows.some((w) => w.id === 'feature' && w.valid));
});

test('a prompt that differs only by case is shadowed on win32', { skip: process.platform !== 'win32' }, async () => {
  const h = await harness();
  const u1 = path.join(h.root, 'u1');
  const u2 = path.join(h.root, 'u2');
  await fs.writeFile(h.configFile, JSON.stringify({ userFolders: [u1, u2] }));
  await writeText(path.join(u1, 'prompts', 'Tester.md'), 'u1');
  await writeText(path.join(u2, 'prompts', 'tester.md'), 'u2');
  const { sa } = await h.restart();
  const [r1, r2] = (await sa.settings()).folders;
  assert.equal(rowItem(r1, 'prompts', 'Tester.md').status, 'used');
  assert.deepEqual([rowItem(r2, 'prompts', 'tester.md').status, rowItem(r2, 'prompts', 'tester.md').shadowedBy], ['shadowed', u1]);
});

test('promptHistory marks a missing folder and drops a folder config adds today', async () => {
  const root = await tempDir('sa-hist-');
  const cfgLib = path.join(root, 'cfg-lib');
  const extra = path.join(root, 'extra');
  await initRepo(cfgLib);
  await initRepo(extra);
  const h = await harness({ configJson: { defaults: { additionalRepos: [cfgLib] } } });
  const job = await create(h, { additionalRepos: [extra] });
  assert.deepEqual(job.repos.map((r) => r.origin).slice(1), [cfgLib, extra].map((p) => path.resolve(p)));
  await fs.rm(extra, { recursive: true, force: true });
  const { entries } = await h.sa.promptHistory();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].jobId, job.jobId);
  assert.deepEqual(entries[0].primary, { path: path.resolve(h.repo), inPlace: false, exists: true });
  assert.deepEqual(entries[0].additional, [{ path: path.resolve(extra), inPlace: false, exists: false }]);
  await h.sa.stop();
});

test('promptHistory is empty without jobs', async () => {
  const h = await harness();
  assert.deepEqual(await h.sa.promptHistory(), { entries: [], folders: [] });
});

const tplFile = (name, extra = '') => `---\nname: ${JSON.stringify(name)}\n${extra}---\nDo ${name}\n`;

test('listJobTemplates lists winners with and without a project', async () => {
  const h = await harness();
  const u1 = path.join(h.root, 'u1');
  await fs.writeFile(h.configFile, JSON.stringify({ userFolders: [u1] }));
  const globalTemplates = path.join(h.root, 'templates');
  await writeText(path.join(globalTemplates, 'a.md'), tplFile('Global A'));
  await writeText(path.join(globalTemplates, 'b.md'), tplFile('Global B'));
  await writeText(path.join(u1, 'templates', 'a.md'), tplFile('User A'));
  await writeText(path.join(h.repo, '.superpowers', 'superagent', 'templates', 'b.md'), tplFile('Project B'));
  const { sa } = await h.restart();
  const without = (await sa.listJobTemplates(null)).templates;
  assert.deepEqual(without.map((t) => [t.id, t.name, t.source, t.valid]), [['a', 'User A', 'user', true], ['b', 'Global B', 'global', true]]);
  assert.equal(without[0].folder, u1);
  assert.equal('file' in without[0], false);
  const withProject = (await sa.listJobTemplates(h.repo)).templates;
  assert.deepEqual(withProject.map((t) => [t.id, t.source]).sort(), [['a', 'user'], ['b', 'project']]);
});




const tpl = (name, idea = `Do ${name}`) => ({ name, idea });
const rejects = (p, code) => assert.rejects(p, (err) => err.code === code);
















