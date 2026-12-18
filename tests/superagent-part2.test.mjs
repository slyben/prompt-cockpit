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

















test('an ask during stop is denied until dispose', async () => {
  try {
    const h = await harness();
    const job = await create(h);
    await h.sa.start();
    await h.sa.tick();
    const { sessionId } = h.store.get(job.jobId).attempts.at(-1);
    const worker = h.factory.impls.get(sessionId);
    await h.sa.stop();
    assert.ok(registry.get(sessionId), 'stop leaves the row for shutdown to close');
    const asked = worker.emitApprovalRequest({ questions: [{ question: 'Which?' }] }, 'AskUserQuestion');
    assert.equal(registry.get(sessionId).pendingApprovals.length, 0, 'nothing reaches the human during stop');
    assert.equal((await asked).behavior, 'deny');
    h.sa.dispose();
    worker.emitApprovalRequest({ questions: [{ question: 'Which?' }] }, 'AskUserQuestion');
    assert.equal(registry.get(sessionId).pendingApprovals.length, 1, 'after dispose the registry default applies');
  } finally { registry._reset(); }
});

test('ownsSession is true from launch until removal', async () => {
  try {
    const factory = sessionFactory(registry);
    const h = await harness({ registry: { ...factory.registry, closeSession: () => false } });
    const job = await create(h);
    await h.sa.start();
    assert.equal(h.sa.ownsSession('not-a-session'), false);
    await h.sa.tick();
    const attempt = h.store.get(job.jobId).attempts.at(-1);
    assert.ok(h.events(job.jobId).some((e) => e.type === 'attempt-session' && e.sessionId === attempt.sessionId));
    assert.equal(h.sa.ownsSession(attempt.sessionId), true);
    await h.sa.stopJob(job.jobId);
    assert.ok(registry.get(attempt.sessionId), 'the row lingers');
    assert.equal(h.sa.ownsSession(attempt.sessionId), true);
    registry.closeSession(attempt.sessionId);
    assert.equal(h.sa.ownsSession(attempt.sessionId), false);
    await h.sa.stop();
    h.sa.dispose();
  } finally { registry._reset(); }
});

test('a corrupt job is listed as failed and never appended to', async () => {
  try {
    const h = await harness();
    const job = await create(h);
    const file = path.join(h.jobsRoot, job.jobId, 'events.jsonl');
    await fs.appendFile(file, 'not json\n{"seq":99}\n');
    const before = await fs.readFile(file, 'utf8');
    const fresh = await h.restart();
    await fresh.sa.start();
    assert.deepEqual(fresh.sa.getJob(job.jobId), { jobId: job.jobId, state: 'failed', reason: 'corrupt-events' });
    assert.deepEqual(fresh.sa.listJobs(), [{ jobId: job.jobId, state: 'failed', reason: 'corrupt-events' }]);
    await fresh.sa.tick();
    await fresh.sa.stop();
    assert.equal(await fs.readFile(file, 'utf8'), before);
  } finally { registry._reset(); }
});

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

test('createJob with the milestone-2 fixture provisions and validates', async () => {
  try {
    const h = await harness();
    const job = await createM2(h);
    assert.equal(job.state, 'running');
    assert.equal(job.pipeline.length, 7);
    assert.deepEqual(job.pipeline, JSON.parse(JSON.stringify(MILESTONE_2_PIPELINE)));
    assert.deepEqual(h.events(job.jobId)[0].pipeline, job.pipeline);
    assert.equal(job.phaseId, 'spec');
  } finally { registry._reset(); }
});

test('createJob rejects a pipeline whose role has no template with ERR_NO_TEMPLATE, and the default pipeline passes the template check', async () => {
  try {
    const plain = await harness();
    assert.equal((await create(plain, { fixture: undefined })).state, 'running');

    const ghost = { provider: 'claude', model: 'claude-opus-5-5', maxTurns: 10 };
    const pipeline = defaultConfig().pipeline.map((p) => {
      if (p.phase === 'spec-review') return { ...p, author: 'ghost-writer' };
      if (p.phase === 'implement') return { ...p, taskReview: 'ghost-reviewer' };
      return p;
    });
    const h = await harness({ configJson: (repo) => ({ projects: { [repo]: { pipeline, models: { 'ghost-writer': ghost, 'ghost-reviewer': ghost } } } }) });
    await assert.rejects(create(h, { fixture: undefined }), (err) => {
      assert.equal(err.code, 'ERR_NO_TEMPLATE');
      assert.deepEqual(err.roles, ['ghost-writer', 'ghost-reviewer']);
      return true;
    });
    await noJobDirs(h.jobsRoot);
    assert.deepEqual(h.sa.listJobs(), []);
  } finally { registry._reset(); }
});

const plainFolder = async (h) => {
  const plain = path.join(h.root, 'plain');
  await fs.mkdir(plain, { recursive: true });
  return plain;
};

test('createJob refuses an unknown mode before touching the folder', async () => {
  try {
    const h = await harness();
    const plain = await plainFolder(h);
    await assert.rejects(create(h, { primaryRepo: plain, fixture: undefined, mode: 'manual' }), { code: 'ERR_INVALID_REQUEST', message: 'superagent: mode must be automatic, semi-automatic or guided' });
    await assert.rejects(create(h, { primaryRepo: plain, mode: 'manual' }), { code: 'ERR_INVALID_REQUEST' });
    assert.equal(existsSync(path.join(plain, '.git')), false);
    await noJobDirs(h.jobsRoot);
    assert.deepEqual(h.sa.listJobs(), []);
  } finally { registry._reset(); }
});

test('a project override template satisfies the check', async () => {
  try {
    const h = await harness();
    const overrides = path.join(h.repo, '.superpowers', 'superagent', 'prompts');
    await fs.mkdir(overrides, { recursive: true });
    await fs.writeFile(path.join(overrides, 'spec-writer.md'), '# Custom spec writer');
    const job = await create(h, { fixture: undefined });
    assert.equal(job.state, 'running');
    assert.equal(job.pipeline[0].role, 'brainstormer');
  } finally { registry._reset(); }
});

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

test('createJob with a workflow records it', async () => {
  try {
    const h = await harness({
      configJson: (repo) => ({
        defaults: { models: { 'note-writer': { maxTurns: 30 } } },
        projects: { [repo]: { models: { 'note-writer': { alternate: 'claude-opus-5-5' } } } },
      }),
    });
    await writeWorkflow(h.globalWorkflows, QUICK);
    const job = await createFrom(h, 'quick');
    assert.equal(job.state, 'running');
    const created = h.events(job.jobId)[0];
    assert.deepEqual(created.workflow, { id: 'quick', name: 'Quick note', source: 'global', file: path.join(h.globalWorkflows, 'quick.json') });
    assert.deepEqual(created.artifacts, { note: `docs/notes/${created.createdDate}-${job.slug}.md` });
    assert.deepEqual(created.prompts, { 'note-writer': path.join(h.globalWorkflows, 'prompts', 'note-writer.md') });
    assert.deepEqual(created.pipeline, QUICK.phases);
    assert.deepEqual(created.models['note-writer'], { provider: 'claude', model: 'claude-sonnet-5-5', maxTurns: 30, alternate: 'claude-opus-5-5' });
    assert.deepEqual(created.models['spec-writer'], defaultConfig().models['spec-writer']);
    assert.deepEqual([job.workflow, job.artifacts, job.prompts], [created.workflow, { note: `.superpowers/superagent/${job.jobId}/artifacts/${created.artifacts.note}` }, created.prompts]);

    await h.sa.tick();
    assert.equal(h.started(job.jobId).at(-1).role, 'note-writer');
    assert.match(h.factory.calls.at(-1).sdkOptions.appendSystemPrompt, /NOTE-WRITER-MARKER/);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('a declared workflow prompt shadowed by a project override is still recorded', async () => {
  try {
    const h = await harness();
    await writeWorkflow(h.globalWorkflows, QUICK, { prompts: {} });
    const overrides = path.join(h.repo, '.superpowers', 'superagent', 'prompts');
    await fs.mkdir(overrides, { recursive: true });
    await fs.writeFile(path.join(overrides, 'note-writer.md'), '# Override\n');
    const job = await createFrom(h, 'quick');
    assert.deepEqual(h.events(job.jobId)[0].prompts, { 'note-writer': path.join(h.globalWorkflows, 'prompts', 'note-writer.md') });
  } finally { registry._reset(); }
});

test('createJob finds a workflow by id in any case and records the listed spelling', async () => {
  try {
    const h = await harness();
    await writeWorkflow(h.globalWorkflows, QUICK);
    const job = await createFrom(h, 'QUICK');
    assert.equal(h.events(job.jobId)[0].workflow.id, 'quick');
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('createJob refuses an unknown or invalid workflow before the job exists', async () => {
  try {
    const h = await harness();
    await writeWorkflow(h.globalWorkflows, { ...QUICK, id: 'broken', phases: QUICK.phases.slice(0, 1) });
    await assert.rejects(createFrom(h, 'nope'), { code: 'ERR_UNKNOWN_WORKFLOW' });
    await assert.rejects(createFrom(h, 'broken'), (err) => {
      assert.equal(err.code, 'ERR_INVALID_WORKFLOW');
      assert.ok(err.errors.length > 0);
      return true;
    });

    // A broken project `feature` shadows the built-in, also when it is the default.
    await writeWorkflow(projectWorkflows(h.repo), { ...QUICK, id: 'feature', phases: QUICK.phases.slice(0, 1) });
    await assert.rejects(createFrom(h, null), { code: 'ERR_INVALID_WORKFLOW' });
    await assert.rejects(createFrom(h, 'feature'), { code: 'ERR_INVALID_WORKFLOW' });
    await noJobDirs(h.jobsRoot);
    assert.deepEqual(h.sa.listJobs(), []);
  } finally { registry._reset(); }
});

test('createJob refuses semi-automatic on a workflow without creative phases before touching the folder', async () => {
  try {
    const h = await harness();
    const plain = await plainFolder(h);
    await writeWorkflow(projectWorkflows(plain), QUICK);
    await writeWorkflow(projectWorkflows(h.repo), QUICK);
    await assert.rejects(createFrom(h, 'quick', { primaryRepo: plain, mode: 'semi-automatic' }), { code: 'ERR_MODE_UNSUPPORTED', message: 'superagent: workflow "quick" cannot run semi-automatic' });
    assert.equal(existsSync(path.join(plain, '.git')), false);
    await noJobDirs(h.jobsRoot);
    assert.deepEqual(h.sa.listJobs(), []);
    assert.equal((await createFrom(h, 'quick', { mode: 'guided' })).mode, 'guided');
  } finally { registry._reset(); }
});

test('listWorkflows reports modes', async () => {
  try {
    const h = await harness();
    await writeWorkflow(projectWorkflows(h.repo), QUICK);
    await writeWorkflow(projectWorkflows(h.repo), { ...QUICK, id: 'broken', phases: QUICK.phases.slice(0, 1) });
    const { workflows } = await h.sa.listWorkflows(h.repo);
    const modes = Object.fromEntries(workflows.map((w) => [w.id, w.modes]));
    assert.deepEqual(modes.feature, ['automatic', 'semi-automatic', 'guided']);
    assert.deepEqual(modes.troubleshooting, ['automatic', 'semi-automatic', 'guided']);
    assert.deepEqual(modes.quick, ['automatic', 'guided']);
    assert.deepEqual(modes.broken, []);
  } finally { registry._reset(); }
});

test('a raw config pipeline is offered and pre-selected', async () => {
  try {
    const plain = await harness();
    const none = await plain.sa.listWorkflows(plain.repo);
    assert.equal(none.workflows.some((w) => w.id === 'config-pipeline'), false);
    assert.equal(none.default, 'feature');
    assert.ok(none.workflows.every((w) => !('doc' in w)));

    const global = await harness({ configJson: { defaults: { pipeline: defaultConfig().pipeline } } });
    const listed = await global.sa.listWorkflows(global.repo);
    const entry = listed.workflows.find((w) => w.id === 'config-pipeline');
    assert.deepEqual([entry.name, entry.valid, listed.default], ['custom (config.json)', true, 'config-pipeline']);
    assert.ok(listed.workflows.some((w) => w.id === 'feature'));

    const scoped = await harness({ configJson: (repo) => ({ defaults: { workflow: 'feature' }, projects: { [repo]: { pipeline: shortPipeline() } } }) });
    assert.equal((await scoped.sa.listWorkflows(scoped.repo)).default, 'config-pipeline');
    const job = await createFrom(scoped, 'config-pipeline');
    const created = scoped.events(job.jobId)[0];
    assert.equal(created.pipeline.find((p) => p.phase === 'spec-review').maxRounds, 1);
    assert.deepEqual(created.workflow, { id: 'config-pipeline', name: 'custom (config.json)', source: 'config', file: null });
    assert.equal(created.artifacts.spec, `docs/superpowers/specs/${created.createdDate}-${job.slug}-design.md`);
    assert.equal(created.pipeline.find((p) => p.phase === 'test').test, true);
  } finally { registry._reset(); }
});

test('createJob without workflow uses the default', async () => {
  try {
    const h = await harness();
    const job = await createFrom(h, undefined);
    const created = h.events(job.jobId)[0];
    assert.deepEqual(created.workflow, { id: 'feature', name: 'Feature', source: 'built-in', file: path.join(workflowsDir(), 'feature.json') });
    assert.deepEqual(created.pipeline.map(({ live, ...p }) => p), JSON.parse(JSON.stringify(defaultConfig().pipeline)));
    assert.equal(created.pipeline[0].live, 'creative');
    assert.equal(created.artifacts.brief, 'brief.md');
    assert.equal(job.artifacts.brief, `.superpowers/superagent/${job.jobId}/artifacts/brief.md`);
    assert.ok(Object.keys(created.prompts).includes('spec-writer'));
    assert.ok(Object.values(created.prompts).every((p) => p === null));
  } finally { registry._reset(); }
});

test('a new job keeps its artifacts in the ledger and off the branch', async () => {
  try {
    const h = await harness();
    const approve = ({ publish }) => publish({ verdict: 'approve', findings: [] });
    const diagnosis = '# Diagnosis\n\n## Reproduction\n\ncurl /hello\n';
    const worker = scriptedWorker({
      factory: h.factory,
      handlers: {
        'investigate:author': ({ publish }) => publish({}, { content: { diagnosis, tasks: JSON.stringify([taskCreated('T1')], null, 2) } }),
        'diagnosis-review:review': approve,
        'fix:implement': ({ publish }) => publish({}, { files: { 'src/hello.js': 'export const hello = () => 200;\n' } }),
        'fix:task-review': approve,
        'verify:test': ({ publish }) => publish(),
      },
    });
    const job = await createFrom(h, 'troubleshooting', { title: 'Fix hello', idea: 'GET /hello returns 500.' });
    const created = h.events(job.jobId)[0];
    assert.equal(created.artifactRoot, 'ledger');
    for (let i = 0; i < 40 && h.store.get(job.jobId).state === 'running'; i++) {
      h.clock.t += 6 * MIN;
      await h.sa.tick();
    }
    assert.deepEqual(worker.errors, []);
    const got = h.store.get(job.jobId);
    assert.deepEqual([got.state, got.reason], ['needs-you', 'ready-to-try']);

    const primary = got.repos[0];
    const rel = `.superpowers/superagent/${job.jobId}/artifacts/diagnosis.md`;
    assert.equal(got.artifacts.diagnosis, rel);
    assert.equal(readFileSync(path.join(primary.worktree, ...rel.split('/')), 'utf8'), diagnosis);
    const investigate = h.started(job.jobId).find((e) => e.phase === 'investigate');
    const ended = h.events(job.jobId).find((e) => e.type === 'attempt-ended' && e.attemptId === investigate.attemptId);
    assert.equal(ended.outputs[rel], createHash('sha256').update(diagnosis).digest('hex'));

    const touched = gitIn(primary.worktree, 'log', '--name-only', '--format=', `${primary.baseSha}..${job.branch}`).split('\n').filter(Boolean);
    assert.deepEqual(touched, ['src/hello.js']);
    assert.ok(touched.every((p) => !p.startsWith('docs/superpowers/') && !p.startsWith('.superpowers/')));
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('createJob with fixture keeps the legacy shape', async () => {
  try {
    const h = await harness();
    await writeWorkflow(h.globalWorkflows, QUICK);
    const job = await create(h, { workflow: 'quick' });
    const created = h.events(job.jobId)[0];
    for (const key of ['workflow', 'artifacts', 'prompts']) assert.equal(key in created, false, key);
    assert.deepEqual(created.pipeline, JSON.parse(JSON.stringify(MILESTONE_1_PIPELINE)));
    assert.equal(job.workflow, null);
  } finally { registry._reset(); }
});

test('an edited workflow file does not change an existing job', async () => {
  try {
    const h = await harness();
    await writeWorkflow(h.globalWorkflows, QUICK);
    const job = await createFrom(h, 'quick');
    const edited = { ...QUICK, phases: [{ ...QUICK.phases[0], phase: 'draft' }, QUICK.phases[1]], roles: { 'note-writer': { ...QUICK.roles['note-writer'], maxTurns: 99 } } };
    await writeWorkflow(h.globalWorkflows, edited);
    const fresh = await h.restart();
    await fresh.sa.start();
    const got = fresh.sa.getJob(job.jobId);
    assert.deepEqual(got.pipeline, QUICK.phases);
    assert.equal(got.models['note-writer'].maxTurns, 12);
    await fresh.sa.stop();
  } finally { registry._reset(); }
});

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

test('createJob on win32: an attempt path of exactly 259 characters passes and 260 is refused', async () => {
  try {
    const probe = await harness();
    const slug = 'abcdefgh-0123abcd';
    const atLimit = rootFor(probe.root, slug, M1_LONGEST, 259);
    const fits = await win32(atLimit);
    const job = await create(fits, { title: 'abcdefgh' });
    assert.equal(job.state, 'running');
    assert.equal(job.slug, slug);

    const over = await win32(`${atLimit}w`);
    await assert.rejects(create(over, { title: 'abcdefgh' }), (err) => {
      assert.equal(err.code, 'ERR_PATH_TOO_LONG');
      assert.deepEqual([err.length, err.limit], [260, 259]);
      assert.match(err.message, /COCKPIT_HOME/);
      return true;
    });
    await noJobDirs(over.jobsRoot);
  } finally { registry._reset(); }
});

test('createJob on win32 cuts a long title to fit the root and creates the job', async () => {
  try {
    const probe = await harness();
    const title = 'Add a hello endpoint and wire it into the router with tests';
    // Twelve title characters fit: the cut lands after "hello-", which is trimmed.
    const root = rootFor(probe.root, '-0123abcd', M1_LONGEST, 259 - 12);
    const h = await win32(root);
    const job = await create(h, { title });
    assert.equal(job.state, 'running');
    assert.equal(job.slug, 'add-a-hello-0123abcd');
    assert.ok(longestPath(root, job.slug, M1_LONGEST) <= 259);
    assert.equal(job.branch, 'superagent/add-a-hello-0123abcd');
  } finally { registry._reset(); }
});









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













const tplFile = (name, extra = '') => `---\nname: ${JSON.stringify(name)}\n${extra}---\nDo ${name}\n`;





const tpl = (name, idea = `Do ${name}`) => ({ name, idea });
const rejects = (p, code) => assert.rejects(p, (err) => err.code === code);
















