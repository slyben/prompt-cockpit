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

test('the heartbeat is 15 seconds', () => {
  assert.equal(TICK_MS, 15_000);
});

test('reconcile: started without a result becomes interrupted and relaunches uncounted', async () => {
  try {
    const h = await harness();
    const job = await h.sa.createJob({ title: 'Add hello', idea: 'Add hello.txt', primaryRepo: h.repo, fixture: 'milestone-1' });
    // Crash right after attempt-started: no session was ever created.
    await h.store.append(job.jobId, { type: 'attempt-started', attemptId: 'a1', phase: 'spec', task: null, role: 'spec-writer', model: 'claude-opus-5-5', n: 1, recovery: false, previousAttemptId: null, dir: h.dirFor(job, 'a1') });
    const fresh = await h.restart();
    await fresh.sa.start();
    assert.equal(fresh.events(job.jobId).at(-1).type, 'attempt-ended');
    assert.equal(fresh.events(job.jobId).at(-1).outcome, 'interrupted');
    await fresh.sa.tick();
    const started = fresh.events(job.jobId).filter((e) => e.type === 'attempt-started');
    assert.equal(started.length, 2);
    assert.deepEqual([started[1].n, started[1].recovery, started[1].previousAttemptId], [1, true, 'a1']);
    assert.match(fresh.inputs().at(-1), /check every worktree's git status and log/);
    await fresh.sa.stop();
  } finally { registry._reset(); }
});

test('two-phase pipeline end to end: spec-writer to ready-to-try to done', async () => {
  try {
    const h = await harness();
    const job = await create(h);
    const wtEvents = h.events(job.jobId).filter((e) => e.type === 'worktree-created');
    assert.equal(wtEvents.length, 1);
    assert.equal(wtEvents[0].settingsCopy, 'absent');
    assert.equal(wtEvents[0].baseSha, h.baseSha);
    assert.equal(wtEvents[0].branch, job.branch);
    assert.equal(job.state, 'running');
    assert.deepEqual(job.pipeline, JSON.parse(JSON.stringify(MILESTONE_1_PIPELINE)));

    await h.sa.tick();
    assert.equal(registry.list().length, 1);
    const attempt = h.store.get(job.jobId).attempts.at(-1);
    await publishSpec(job, attempt);
    const impl = h.factory.impls.get(attempt.sessionId);
    impl.emitMessage({ type: 'result', subtype: 'success' });
    impl.emitState('idle');

    await h.sa.tick();
    const tail = h.events(job.jobId).slice(-2);
    assert.equal(tail[0].type, 'attempt-ended');
    assert.equal(tail[0].outcome, 'done');
    assert.equal(tail[1].type, 'needs-you');
    assert.equal(tail[1].reason, 'ready-to-try');
    assert.equal(h.sa.getJob(job.jobId).state, 'needs-you');
    assert.equal(registry.list().length, 0);

    const accepted = await h.sa.accept(job.jobId);
    assert.equal(accepted.state, 'done');
    assert.ok(existsSync(path.join(h.jobsRoot, job.jobId, 'ledger', 'attempts', 'spec', attempt.attemptId, RESULT_FILE)));
    assert.ok(existsSync(job.repos[0].worktree));
    assert.ok(branchExists(h.repo, job.branch));
    assert.deepEqual(await h.sa.orphanWorktrees(), []);
    await assert.rejects(h.sa.accept(job.jobId), { code: 'ERR_INVALID_STATE' });
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('stopJob closes the live attempt and archives the ledger', async () => {
  try {
    const h = await harness();
    const job = await create(h);
    await h.sa.tick();
    assert.equal(registry.list().length, 1);
    const stopped = await h.sa.stopJob(job.jobId);
    assert.equal(stopped.state, 'stopped');
    const evs = h.events(job.jobId);
    const ended = evs.filter((e) => e.type === 'attempt-ended');
    assert.equal(ended.length, 1);
    assert.equal(ended[0].outcome, 'stopped');
    assert.equal(evs.at(-1).type, 'job-stopped');
    assert.equal(registry.list().length, 0);
    assert.ok(existsSync(path.join(h.jobsRoot, job.jobId, 'ledger')));
    await h.sa.tick();
    assert.equal(h.started(job.jobId).length, 1);
    assert.equal(registry.list().length, 0);
    await h.sa.stop();
  } finally { registry._reset(); }
});

const until = async (cond, what) => {
  for (let i = 0; i < 200; i++) {
    if (await cond()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
};

test('tick enqueues every known job, including finished ones', async () => {
  try {
    const seen = [];
    const transcripts = { ...missingTranscripts(), async find(job, attempt) { seen.push([job.jobId, job.state, attempt.attemptId]); return { status: 'missing' }; } };
    const h = await harness({ transcripts });
    const job = await create(h);
    await h.sa.tick();
    const { attemptId } = h.store.get(job.jobId).attempts.at(-1);
    await h.sa.stopJob(job.jobId);
    assert.deepEqual(seen, [], 'nothing is queued outside a tick');
    await h.sa.tick();
    await until(() => seen.length > 0, 'the finished job to be accounted');
    assert.deepEqual(seen, [[job.jobId, 'stopped', attemptId]]);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('accounting keeps an attempt provisional while its worker row is live, and the supervisor serves its usage and transcript', async () => {
  try {
    const file = path.join(await tempDir('sa-tx-'), 'claude-1.jsonl');
    await fs.writeFile(file, '{}\n');
    let usageCalls = 0;
    const transcripts = {
      find: async () => ({ status: 'found', claudeSessionId: 'claude-1', file, cwd: '/wt' }),
      usage: async () => {
        usageCalls += 1;
        return { knownCostUsd: 0.5, inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, byModel: {}, unpricedModels: [], complete: true, conflicts: 0, fingerprint: 'fp' };
      },
      verify: async () => true,
    };
    const factory = sessionFactory(registry);
    const h = await harness({ registry: { ...factory.registry, closeSession: () => false }, transcripts });
    const job = await create(h);
    await h.sa.tick();
    const { attemptId, sessionId } = h.store.get(job.jobId).attempts.at(-1);
    await h.sa.stopJob(job.jobId);
    assert.ok(registry.get(sessionId), 'the row lingers');
    assert.equal(h.sa.jobDir(job.jobId), path.join(h.jobsRoot, job.jobId));
    const entry = () => {
      try {
        return JSON.parse(readFileSync(path.join(h.sa.jobDir(job.jobId), 'usage.json'), 'utf8')).attempts[attemptId];
      } catch {
        return undefined;
      }
    };
    await h.sa.tick();
    await until(() => entry()?.state === 'provisional', 'a provisional entry');
    await h.sa.tick();
    await until(() => usageCalls === 2, 'the second scan');
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(entry().state, 'provisional', 'a live row keeps it provisional');
    registry.closeSession(sessionId);
    await h.sa.tick();
    await until(() => entry()?.state === 'final', 'the final entry');

    const usage = await h.sa.usageForJob(job.jobId);
    assert.equal(usage.get(attemptId).usage.state, 'final');
    assert.equal(usage.get(attemptId).usage.knownCostUsd, 0.5);
    assert.deepEqual(usage.get(attemptId).transcript, { available: true, claudeSessionId: 'claude-1', cwd: '/wt' });
    assert.deepEqual(await h.sa.transcriptFor(job.jobId, attemptId), { status: 'found', claudeSessionId: 'claude-1', file, cwd: '/wt' });
    await assert.rejects(h.sa.transcriptFor(job.jobId, 'no-such-attempt'), { code: 'ERR_UNKNOWN_ATTEMPT' });
    await assert.rejects(h.sa.usageForJob('no-such-job'), { code: 'ERR_UNKNOWN_JOB' });
    await assert.rejects(h.sa.transcriptFor('no-such-job', attemptId), { code: 'ERR_UNKNOWN_JOB' });
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('the supervisor snapshots an ended attempt\'s artifacts and reports their states', async () => {
  try {
    const h = await harness();
    const job = await create(h);
    await h.sa.tick();
    const attempt = h.store.get(job.jobId).attempts.at(-1);
    await publishSpec(job, attempt);
    const impl = h.factory.impls.get(attempt.sessionId);
    impl.emitMessage({ type: 'result', subtype: 'success' });
    impl.emitState('idle');
    await h.sa.tick();
    assert.equal(h.sa.getJob(job.jobId).state, 'needs-you');
    const snapshot = path.join(h.sa.jobDir(job.jobId), 'artifacts', 'spec');
    await h.sa.tick();
    await until(() => existsSync(snapshot), 'the spec snapshot');
    assert.equal(readFileSync(snapshot, 'utf8'), '# Hello design\n');
    assert.deepEqual(Object.fromEntries(await h.sa.artifactStates(job.jobId)), { spec: 'workspace' });
    await fs.rm(path.join(job.repos[0].worktree, artifactPaths(job).spec));
    assert.deepEqual(Object.fromEntries(await h.sa.artifactStates(job.jobId)), { spec: 'snapshot' });
    await assert.rejects(h.sa.artifactStates('no-such-job'), { code: 'ERR_UNKNOWN_JOB' });
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('stop drains the accounting queue within stopTickDeadlineMs', async () => {
  try {
    const called = { done: false };
    const transcripts = { ...missingTranscripts(), find: () => { called.done = true; return new Promise(() => {}); } };
    const h = await harness({ transcripts, stopTickDeadlineMs: 100 });
    const job = await create(h);
    await h.sa.tick();
    await h.sa.stopJob(job.jobId);
    await h.sa.tick();
    await until(() => called.done, 'the accounting item to start');
    const t0 = Date.now();
    await h.sa.stop();
    const elapsed = Date.now() - t0;
    assert.ok(elapsed >= 80 && elapsed < 1500, `stop took ${elapsed} ms`);
  } finally { registry._reset(); }
});

test('stop gives the in-flight tick and the accounting queue one shared deadline', async () => {
  const spy = rejectionSpy();
  try {
    const called = { done: false };
    const asked = deferred();
    let hold = false;
    const transcripts = { ...missingTranscripts(), find: () => { called.done = true; return new Promise(() => {}); } };
    const budgetCheck = () => {
      if (!hold) return { allow: true };
      asked.resolve();
      return new Promise(() => {});
    };
    // A running clock: the harness's frozen one would hand each wait the full budget.
    const h = await harness({ transcripts, budgetCheck, stopTickDeadlineMs: 150, now: () => Date.now() });
    const first = await create(h);
    await h.sa.tick();
    await h.sa.stopJob(first.jobId);
    await h.sa.tick();
    await until(() => called.done, 'the accounting item to start');
    hold = true;
    await create(h, { title: 'Add bye' });
    h.sa.tick();
    await asked.promise;
    const t0 = Date.now();
    await h.sa.stop();
    const elapsed = Date.now() - t0;
    assert.ok(elapsed >= 130 && elapsed < 290, `stop took ${elapsed} ms for a 150 ms deadline`);
  } finally {
    await spy.stop();
    registry._reset();
  }
  assert.deepEqual(spy.seen, []);
});

test('createJob refuses pipelines this plan cannot run', async () => {
  try {
    const h = await harness({ configJson: (repo) => ({ projects: { [repo]: { models: { 'spec-writer': { provider: 'grok' } } } } }) });
    // The config's models feed the default workflow's validation.
    await assert.rejects(create(h, { fixture: undefined }), { code: 'ERR_INVALID_WORKFLOW' });
    await assert.rejects(create(h, { fixture: 'milestone-9' }), { code: 'ERR_UNKNOWN_FIXTURE' });
    await assert.rejects(create(h), { code: 'ERR_INVALID_CONFIG' });

    const plain = await harness();
    await assert.rejects(create(plain, { fixture: 'milestone-9' }), { code: 'ERR_UNKNOWN_FIXTURE' });
    for (const jobsRoot of [h.jobsRoot, plain.jobsRoot]) {
      const entries = await fs.readdir(jobsRoot).catch((err) => (err.code === 'ENOENT' ? [] : Promise.reject(err)));
      assert.deepEqual(entries, []);
    }
    assert.deepEqual(plain.sa.listJobs(), []);
  } finally { registry._reset(); }
});

test('a provisioning failure records job-failed and keeps the worktrees already made', async () => {
  try {
    const root = await tempDir('sa-index-extra-');
    const extra = path.join(root, 'lib');
    await initRepo(extra);
    const git = async (args, opts) => {
      if (args[0] === 'worktree' && args[1] === 'add' && path.resolve(opts.cwd) === path.resolve(extra)) return { code: 128, stdout: '', stderr: 'fatal: injected' };
      return defaultGit(args, opts);
    };
    const h = await harness({ git });
    const job = await create(h, { additionalRepos: [extra] });
    assert.equal(job.state, 'failed');
    assert.match(job.detail.error, /git worktree add failed: fatal: injected/);
    assert.ok(existsSync(path.join(h.worktreesRoot, job.slug, 'primary')));
    assert.ok(branchExists(h.repo, job.branch));
    await h.sa.tick();
    assert.equal(h.started(job.jobId).length, 0);
  } finally { registry._reset(); }
});

test('provisioning gate: a tick during worktree creation launches nothing', async () => {
  try {
    const gate = deferred();
    const reached = deferred();
    const git = async (args, opts) => {
      if (args[0] === 'worktree' && args[1] === 'add') {
        reached.resolve();
        await gate.promise;
      }
      return defaultGit(args, opts);
    };
    const h = await harness({ git });
    const creating = create(h);
    await reached.promise;
    const [jobId] = await h.store.listJobIds();
    assert.equal(h.events(jobId)[0].type, 'job-created');
    await h.sa.tick();
    assert.equal(h.started(jobId).length, 0);
    assert.equal(h.sa.getJob(jobId).state, 'provisioning');
    gate.resolve();
    const job = await creating;
    assert.equal(job.state, 'running');
    assert.ok(h.events(jobId).some((e) => e.type === 'job-provisioned'));
    await h.sa.tick();
    assert.equal(h.started(jobId).length, 1);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('restart during provisioning fails the job and keeps its worktrees', async () => {
  try {
    const h = await harness();
    const second = path.join(h.root, 'lib');
    await initRepo(second);
    await h.store.append('ja', jobCreated({ jobId: 'ja', slug: 'a-ja', branch: 'superagent/a-ja', repos: [{ id: 'primary', origin: h.repo }] }));
    const repos = [{ id: 'primary', origin: h.repo }, { id: 'lib', origin: second }];
    await h.store.append('jb', jobCreated({ jobId: 'jb', slug: 'b-jb', branch: 'superagent/b-jb', repos }));
    const worktree = path.join(h.worktreesRoot, 'b-jb', 'primary');
    const made = await createWorktree({ origin: h.repo, worktree, branch: 'superagent/b-jb', copyLocalClaudeSettings: true });
    await h.store.append('jb', { type: 'worktree-created', repo: 'primary', ...made });

    const fresh = await h.restart();
    await fresh.sa.start();
    for (const jobId of ['ja', 'jb']) {
      assert.equal(fresh.events(jobId).at(-1).type, 'job-failed');
      assert.equal(fresh.sa.getJob(jobId).state, 'failed');
    }
    assert.ok(existsSync(worktree));
    assert.ok(branchExists(h.repo, 'superagent/b-jb'));
    await fresh.sa.tick();
    assert.equal(fresh.started('ja').length + fresh.started('jb').length, 0);
    assert.equal(registry.list().length, 0);
    await fresh.sa.stop();
  } finally { registry._reset(); }
});

test('stop while a budget check is pending launches nothing', async () => {
  const spy = rejectionSpy();
  try {
    const budget = deferred();
    const asked = deferred();
    const h = await harness({ budgetCheck: () => { asked.resolve(); return budget.promise; } });
    const job = await create(h);
    const t = h.sa.tick();
    await asked.promise;
    // The check is still pending: stop() can only return through its deadline.
    await h.sa.stop();
    budget.resolve({ allow: true });
    await t;
    await h.sa.drain();
    assert.equal(h.started(job.jobId).length, 0);
    assert.equal(registry.list().length, 0);
  } finally {
    await spy.stop();
    registry._reset();
  }
  assert.deepEqual(spy.seen, []);
});

test('stopJob while a budget check is pending: no attempt-started, job stopped', async () => {
  const spy = rejectionSpy();
  try {
    const budget = deferred();
    const asked = deferred();
    const h = await harness({ budgetCheck: () => { asked.resolve(); return budget.promise; } });
    const job = await create(h);
    const t = h.sa.tick();
    await asked.promise;
    const s = h.sa.stopJob(job.jobId);
    budget.resolve({ allow: true });
    const [, stopped] = await Promise.all([t, s]);
    assert.equal(h.started(job.jobId).length, 0);
    assert.equal(h.events(job.jobId).at(-1).type, 'job-stopped');
    assert.equal(stopped.state, 'stopped');
    assert.equal(h.sa.getJob(job.jobId).state, 'stopped');
    assert.equal(registry.list().length, 0);
    await h.sa.stop();
  } finally {
    await spy.stop();
    registry._reset();
  }
  assert.deepEqual(spy.seen, []);
});

test('overlapping ticks launch one attempt', async () => {
  try {
    const h = await harness();
    const job = await create(h);
    const first = h.sa.tick();
    const second = h.sa.tick();
    assert.equal(first, second, 'a tick while one is in flight joins it');
    await Promise.all([first, second]);
    assert.equal(h.started(job.jobId).length, 1);
    assert.equal(registry.list().length, 1);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('reconcile: started with a valid result is processed, not re-run', async () => {
  try {
    const h = await harness();
    const job = await create(h);
    const dir = h.dirFor(job, 'a1');
    await h.store.append(job.jobId, { type: 'attempt-started', attemptId: 'a1', phase: 'spec', task: null, role: 'spec-writer', model: 'claude-opus-5-5', n: 1, recovery: false, previousAttemptId: null, dir });
    await h.store.append(job.jobId, { type: 'attempt-session', attemptId: 'a1', sessionId: 's-gone' });
    await publishSpec(job, { attemptId: 'a1', dir });
    const other = await create(h, { title: 'Other job' });
    await h.store.append(other.jobId, { type: 'needs-you', reason: 'question', detail: { attemptId: null, question: 'Which colour?' } });
    const otherCount = h.events(other.jobId).length;

    const fresh = await h.restart();
    await fresh.sa.start();
    assert.equal(fresh.events(other.jobId).length, otherCount, 'a needs-you job is left as it is');
    await fresh.sa.tick();
    const evs = fresh.events(job.jobId);
    const ended = evs.filter((e) => e.type === 'attempt-ended');
    assert.equal(ended.length, 1);
    assert.equal(ended[0].attemptId, 'a1');
    assert.equal(ended[0].outcome, 'done');
    assert.equal(evs.at(-1).type, 'needs-you');
    assert.equal(evs.at(-1).reason, 'ready-to-try');
    assert.equal(fresh.started(job.jobId).length, 1);
    assert.equal(fresh.events(other.jobId).length, otherCount);
    assert.equal(registry.list().length, 0);
    await fresh.sa.stop();
  } finally { registry._reset(); }
});

test('budget denial before launch makes the job stuck on the budget and starts nothing', async () => {
  try {
    const h = await harness({ budgetCheck: () => ({ allow: false, reason: 'job budget of $5 reached' }) });
    const job = await create(h);
    await h.sa.tick();
    const last = h.events(job.jobId).at(-1);
    assert.equal(last.type, 'needs-you');
    assert.equal(last.reason, 'stuck');
    assert.deepEqual(last.detail, { phase: 'spec', task: null, why: 'budget', text: 'job budget of $5 reached' });
    assert.equal(h.started(job.jobId).length, 0);
    assert.equal(registry.list().length, 0);
    assert.equal(h.sa.getJob(job.jobId).state, 'needs-you');
  } finally { registry._reset(); }
});

test('a rejected attempt-started that landed is reconciled, never launched beside', async () => {
  const spy = rejectionSpy();
  try {
    let armed = 0;
    let failNextAppend = false;
    // The line reaches the file, then datasync fails: the store rejects and
    // keeps serving the last good state until something re-reads.
    const openImpl = async (file, flags) => {
      const fh = await fs.open(file, flags);
      if (flags !== 'a' || !failNextAppend) return fh;
      failNextAppend = false;
      return {
        write: (buf) => fh.write(buf),
        datasync: async () => {
          await fh.datasync();
          throw new Error('injected datasync failure');
        },
        close: () => fh.close(),
      };
    };
    const h = await harness({
      storeOpts: { openImpl },
      budgetCheck: () => {
        if (armed++ === 0) failNextAppend = true;
        return { allow: true };
      },
    });
    const job = await create(h);
    await h.sa.tick();
    const [first] = h.started(job.jobId);
    assert.equal(h.started(job.jobId).length, 1, 'the rejected attempt-started is on disk');
    assert.equal(registry.list().length, 0, 'no session for it');
    assert.equal(h.sa.getJob(job.jobId).attempts.length, 1, 'the job was reloaded after the rejection');

    await h.sa.tick();
    const evs = h.events(job.jobId);
    const ended = evs.filter((e) => e.type === 'attempt-ended');
    assert.deepEqual(ended.map((e) => [e.attemptId, e.outcome]), [[first.attemptId, 'interrupted']]);
    const started = h.started(job.jobId);
    assert.equal(started.length, 2);
    assert.deepEqual([started[1].n, started[1].recovery, started[1].previousAttemptId], [1, true, first.attemptId]);
    assert.equal(registry.list().length, 1);
    await h.sa.tick();
    assert.equal(h.started(job.jobId).length, 2, 'the live attempt is not launched beside');
    await h.sa.stop();
  } finally {
    await spy.stop();
    registry._reset();
  }
  assert.deepEqual(spy.seen, []);
});

test('start, stop and dispose are idempotent and own exactly one interceptor until disposed', async () => {
  try {
    const counts = { interceptors: 0, interceptorAdds: 0, removalAdds: 0, timers: 0, cleared: 0 };
    const factory = sessionFactory(registry);
    const reg = {
      ...factory.registry,
      addApprovalInterceptor(fn) {
        counts.interceptorAdds++;
        counts.interceptors++;
        const off = registry.addApprovalInterceptor(fn);
        let done = false;
        return () => {
          if (done) return;
          done = true;
          counts.interceptors--;
          off();
        };
      },
      addSessionRemovedListener(fn) {
        counts.removalAdds++;
        return registry.addSessionRemovedListener(fn);
      },
    };
    const h = await harness({
      registry: reg,
      setIntervalImpl: () => { counts.timers++; return 'timer'; },
      clearIntervalImpl: () => { counts.cleared++; },
    });
    assert.equal(counts.removalAdds, 1, 'the removal listener is registered once, in the constructor');
    await Promise.all([h.sa.start(), h.sa.start()]);
    await h.sa.start();
    assert.deepEqual([counts.interceptors, counts.interceptorAdds, counts.timers], [1, 1, 1]);
    await h.sa.stop();
    await h.sa.stop();
    assert.deepEqual([counts.interceptors, counts.cleared], [1, 1], 'stop keeps the interceptor');
    h.sa.dispose();
    h.sa.dispose();
    assert.equal(counts.interceptors, 0);
    await h.sa.start();
    assert.deepEqual([counts.interceptors, counts.interceptorAdds, counts.timers], [1, 2, 2]);
    await h.sa.stop();
    h.sa.dispose();
    assert.equal(counts.interceptors, 0);
    assert.equal(counts.removalAdds, 1);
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
















