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






test('accept with an empty branch or the job branch keeps the current name', async () => {
  try {
    for (const branch of [undefined, '', '   ']) {
      const { h, job, origins } = await readyTwoRepoJob();
      const accepted = await h.sa.accept(job.jobId, { needsYouSeq: job.needsYouSeq, branch });
      assert.deepEqual([accepted.state, accepted.finalBranch], ['done', null], String(branch));
      assert.deepEqual(tailTypes(h, job.jobId, 2), ['needs-you', 'job-accepted']);
      for (const origin of origins) assert.ok(branchExists(origin, job.branch));
      await h.sa.stop();
    }
    const { h, job } = await readyTwoRepoJob();
    const accepted = await h.sa.accept(job.jobId, { needsYouSeq: job.needsYouSeq, branch: job.branch });
    assert.deepEqual([accepted.state, accepted.finalBranch], ['done', null]);
    assert.deepEqual(tailTypes(h, job.jobId, 2), ['needs-you', 'job-accepted']);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('accept is idempotent after a rename', async () => {
  try {
    const { h, job, origins } = await readyTwoRepoJob();
    for (const origin of origins) gitIn(origin, 'branch', '-m', job.branch, 'bugfix/1-x');
    await h.store.append(job.jobId, { type: 'branch-renamed', from: job.branch, to: 'bugfix/1-x' });
    const renamed = h.store.get(job.jobId);
    assert.deepEqual([renamed.state, renamed.reason, renamed.finalBranch], ['needs-you', 'ready-to-try', 'bugfix/1-x']);
    const lines = lineCount(h, job.jobId);
    const accepted = await h.sa.accept(job.jobId, { needsYouSeq: renamed.needsYouSeq, branch: 'bugfix/1-x' });
    assert.deepEqual([accepted.state, accepted.finalBranch], ['done', 'bugfix/1-x']);
    assert.equal(lineCount(h, job.jobId), lines + 1);
    assert.equal(h.events(job.jobId).at(-1).type, 'job-accepted');
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('accept after a crash between the git rename and its event appends branch-renamed then job-accepted', async () => {
  try {
    const { h, job, origins } = await readyTwoRepoJob();
    for (const origin of origins) gitIn(origin, 'branch', '-m', job.branch, 'bugfix/1-x');
    const accepted = await h.sa.accept(job.jobId, { needsYouSeq: job.needsYouSeq, branch: 'bugfix/1-x' });
    assert.deepEqual([accepted.state, accepted.finalBranch], ['done', 'bugfix/1-x']);
    const [renamed, done] = h.events(job.jobId).slice(-2);
    assert.deepEqual([renamed.type, renamed.from, renamed.to, done.type], ['branch-renamed', job.branch, 'bugfix/1-x', 'job-accepted']);
    for (const origin of origins) assert.ok(branchExists(origin, 'bugfix/1-x'));
    await h.sa.stop();
  } finally { registry._reset(); }
});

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

test('provisioning records each origin branch as the parent; ready-to-try offers the merge', async () => {
  try {
    const { h, job, origins } = await readyTwoRepoJob();
    const parent = gitIn(origins[0], 'symbolic-ref', '--short', 'HEAD');
    assert.deepEqual(h.events(job.jobId).filter((e) => e.type === 'worktree-created').map((e) => e.parentBranch), [parent, parent]);
    assert.deepEqual(job.repos.map((r) => r.parentBranch), [parent, parent]);
    assert.deepEqual(jobDetail(h.sa.getJob(job.jobId)).mergeOffer, { available: true, default: false, repos: [{ repo: 'primary', parent }, { repo: 'lib', parent }], note: null });
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('accept with merge merges into every parent, pushes, then removes the worktrees and the branch', async () => {
  try {
    const ready = await readyTwoRepoJob();
    const { h, job, origins } = ready;
    const { parent, remotes } = await withWork(ready);
    const ledger = path.join(job.repos[0].worktree, '.superpowers', 'superagent', job.jobId);
    await fs.mkdir(ledger, { recursive: true });
    await fs.writeFile(path.join(ledger, 'note.md'), 'kept\n');
    const accepted = await h.sa.accept(job.jobId, { needsYouSeq: job.needsYouSeq, branch: 'feature/x', merge: true });
    assert.equal(accepted.state, 'done');
    const [renamed, done, pushed] = h.events(job.jobId).slice(-3);
    assert.deepEqual([renamed.type, done.type, pushed.type], ['branch-renamed', 'job-accepted', 'job-pushed']);
    assert.deepEqual(done.merged.map((m) => [m.repo, m.parent, m.how]), [['primary', parent, 'fast-forward'], ['lib', parent, 'fast-forward']]);
    assert.deepEqual(pushed.repos.map((r) => [r.repo, r.pushed, r.worktreeRemoved, r.branchDeleted]), [['primary', true, true, true], ['lib', true, true, true]]);
    for (const [i, origin] of origins.entries()) {
      const tip = gitIn(origin, 'rev-parse', `refs/heads/${parent}`);
      assert.equal(gitIn(origin, 'log', '-1', '--format=%s', tip), `work in ${job.repos[i].id}`);
      assert.equal(gitIn(remotes[i], 'rev-parse', `refs/heads/${parent}`), tip);
      assert.equal(branchExists(origin, 'feature/x'), false);
      assert.equal(existsSync(job.repos[i].worktree), false);
    }
    assert.equal(existsSync(path.join(h.worktreesRoot, job.slug)), false);
    assert.equal(readFileSync(path.join(h.jobsRoot, job.jobId, 'ledger', 'note.md'), 'utf8'), 'kept\n', 'the ledger was archived before the worktree went');
    const detail = jobDetail(h.sa.getJob(job.jobId));
    assert.deepEqual(detail.merge.repos.map((r) => [r.repo, r.pushed, r.error]), [['primary', true, null], ['lib', true, null]]);
    assert.equal(detail.mergeOffer, null);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('a failed push keeps the job accepted, the merge, the worktrees and the branch', async () => {
  try {
    const ready = await readyTwoRepoJob();
    const { h, job, origins } = ready;
    const { parent } = await withWork(ready, { remote: false });
    const accepted = await h.sa.accept(job.jobId, { needsYouSeq: job.needsYouSeq, merge: true });
    assert.equal(accepted.state, 'done');
    const pushed = h.events(job.jobId).at(-1);
    assert.equal(pushed.type, 'job-pushed');
    for (const r of pushed.repos) {
      assert.deepEqual([r.pushed, r.worktreeRemoved, r.branchDeleted], [false, false, false]);
      assert.match(r.error, /has no upstream branch/);
    }
    for (const [i, origin] of origins.entries()) {
      assert.equal(gitIn(origin, 'log', '-1', '--format=%s', parent), `work in ${job.repos[i].id}`);
      assert.ok(branchExists(origin, job.branch));
      assert.ok(existsSync(job.repos[i].worktree));
    }
    await h.sa.stop();
  } finally { registry._reset(); }
});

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

test('accept with merge hands a conflict to a merge worker; its resolution comes back for review and is merged only on a second accept', async () => {
  try {
    const { h, job, origins, parent, before } = await conflictingTwoRepoJob();
    const worker = scriptedWorker({ factory: h.factory, handlers: { merge: resolvingMerger } });
    const requested = await h.sa.accept(job.jobId, { needsYouSeq: job.needsYouSeq, branch: 'feature/x', merge: true });
    assert.deepEqual([requested.state, requested.mergeRequest.branch, requested.mergeRequest.model.model], ['running', 'feature/x', 'claude-sonnet-5-5']);
    assert.match(requested.mergeRequest.conflict, /in lib conflicts/);
    assert.deepEqual(origins.map((o) => gitIn(o, 'rev-parse', `refs/heads/${parent}`)), before, 'nothing merged yet');
    assert.equal(jobDetail(requested).merging.branch, 'feature/x');

    const review = await tickUntil(h, job.jobId, (j) => j.state === 'needs-you', { max: 300 });
    assert.deepEqual([review.state, review.reason], ['needs-you', 'ready-to-try']);
    const [card] = worker.cards();
    assert.equal(card.purpose, 'merge');
    assert.deepEqual(card.merge.map((m) => [m.repo, m.parent, m.branch, m.conflicts]), [['lib', parent, 'feature/x', ['work-lib.txt']]]);
    assert.equal(h.factory.calls.at(-1).cwd, card.merge[0].folder);
    assert.equal(h.factory.calls.at(-1).model, 'claude-sonnet-5-5');
    const attempt = review.attempts.find((a) => a.purpose === 'merge');
    assert.deepEqual([attempt.role, attempt.outcome, attempt.merged.map((m) => m.repo)], ['merger', 'done', ['lib']]);
    const { resolution } = review.detail;
    assert.deepEqual([resolution.branch, resolution.summary, resolution.repos.map((r) => [r.repo, r.commit, r.files])], ['feature/x', 'kept both sides', [['lib', attempt.merged[0].commit, ['work-lib.txt']]]]);
    assert.deepEqual(jobDetail(review).needsYou.detail.resolution, resolution);
    assert.deepEqual(origins.map((o) => gitIn(o, 'rev-parse', `refs/heads/${parent}`)), before, 'nothing merged before the review');
    assert.ok(existsSync(card.merge[0].folder), 'the resolution folder is kept for the review');

    const shown = await h.sa.resolutionFor(job.jobId);
    assert.deepEqual(shown.repos.map((r) => [r.repo, r.commit, r.error, r.truncated]), [['lib', resolution.repos[0].commit, null, false]]);
    assert.match(shown.repos[0].diff, /work-lib\.txt/);
    assert.match(shown.repos[0].diff, /^\+both$/m);
    await assert.rejects(h.sa.resolutionFor('missing-job'), { code: 'ERR_UNKNOWN_JOB' });

    const accepted = await h.sa.accept(job.jobId, { needsYouSeq: review.needsYouSeq, merge: true });
    assert.equal(accepted.state, 'done');
    assert.equal(worker.cards().length, 1, 'no second merge agent');
    await assert.rejects(h.sa.resolutionFor(job.jobId), { code: 'ERR_INVALID_STATE' });
    assert.equal(gitIn(origins[0], 'log', '-1', '--format=%s', parent), 'work in primary');
    assert.equal(gitIn(origins[1], 'show', `${parent}:work-lib.txt`), 'both');
    assert.deepEqual(gitIn(origins[1], 'rev-list', '--parents', '-n', '1', parent).split(' ').slice(1), [before[1], gitIn(origins[1], 'rev-parse', 'refs/heads/feature/x')]);
    assert.deepEqual(accepted.merge.repos.map((r) => r.how), ['fast-forward', 'fast-forward']);
    assert.deepEqual(accepted.merge.repos.map((r) => [r.pushed, r.error]), [[false, `${parent} has no upstream branch, so it was not pushed; push it by hand`], [false, `${parent} has no upstream branch, so it was not pushed; push it by hand`]]);
    await assert.rejects(fs.stat(path.join(h.worktreesRoot, `${job.slug}-resolve`)), { code: 'ENOENT' });
    assert.ok(!gitIn(origins[1], 'worktree', 'list').includes('-resolve'));
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('a resolution made stale by a commit on the job branch is not merged; a fresh merge agent resolves the new tip', async () => {
  try {
    const { h, job, origins, parent, before } = await conflictingTwoRepoJob();
    const worker = scriptedWorker({ factory: h.factory, handlers: { merge: resolvingMerger } });
    await h.sa.accept(job.jobId, { needsYouSeq: job.needsYouSeq, merge: true });
    const review = await tickUntil(h, job.jobId, (j) => j.state === 'needs-you', { max: 300 });
    assert.ok(review.detail.resolution);

    const libTree = review.repos.find((r) => r.id === 'lib').worktree;
    await fs.writeFile(path.join(libTree, 'fix.txt'), 'fix\n');
    gitIn(libTree, 'add', 'fix.txt');
    gitIn(libTree, 'commit', '-q', '-m', 'fix while trying');

    const again = await h.sa.accept(job.jobId, { needsYouSeq: review.needsYouSeq, merge: true });
    assert.deepEqual([again.state, again.mergeRequest.branch], ['running', job.branch], 'a fresh merge agent is requested');
    assert.deepEqual(origins.map((o) => gitIn(o, 'rev-parse', `refs/heads/${parent}`)), before, 'the stale resolution was not merged');

    const second = await tickUntil(h, job.jobId, (j) => j.state === 'needs-you', { max: 300 });
    assert.equal(worker.cards().length, 2);
    const accepted = await h.sa.accept(job.jobId, { needsYouSeq: second.needsYouSeq, merge: true });
    assert.equal(accepted.state, 'done');
    assert.equal(gitIn(origins[1], 'show', `${parent}:fix.txt`), 'fix');
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('a resolution under review is thrown away by accept without merging', async () => {
  try {
    const { h, job, origins, parent, before } = await conflictingTwoRepoJob();
    scriptedWorker({ factory: h.factory, handlers: { merge: resolvingMerger } });
    await h.sa.accept(job.jobId, { needsYouSeq: job.needsYouSeq, merge: true });
    const review = await tickUntil(h, job.jobId, (j) => j.state === 'needs-you', { max: 300 });
    assert.ok(review.detail.resolution);
    const accepted = await h.sa.accept(job.jobId, { needsYouSeq: review.needsYouSeq, merge: false });
    assert.deepEqual([accepted.state, accepted.merge], ['done', null]);
    assert.deepEqual(origins.map((o) => gitIn(o, 'rev-parse', `refs/heads/${parent}`)), before);
    await assert.rejects(fs.stat(path.join(h.worktreesRoot, `${job.slug}-resolve`)), { code: 'ENOENT' });
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('a merge worker that cannot resolve leaves the job stuck with what to do; Retry runs it again, accept without merging finishes', async () => {
  try {
    const { h, job, origins, parent, before } = await conflictingTwoRepoJob();
    const worker = scriptedWorker({ factory: h.factory, handlers: { merge: () => ({ status: 'failed', artifacts: [], summary: 'work-lib.txt: both sides rewrote it; which wins?', question: null }) } });
    await h.sa.accept(job.jobId, { needsYouSeq: job.needsYouSeq, merge: true });
    let stuck = await tickUntil(h, job.jobId, (j) => j.state === 'needs-you');
    assert.deepEqual([stuck.reason, stuck.detail.why, stuck.detail.phase, stuck.detail.branch], ['stuck', 'merge-conflict', 'accept', job.branch]);
    assert.match(stuck.detail.summary, /which wins/);
    assert.deepEqual(stuck.detail.conflicts, [{ repo: 'lib', parent, files: ['work-lib.txt'] }]);
    assert.deepEqual(stuck.detail.manual.map((m) => [m.repo, m.parent, m.commands.at(-2)]), [['primary', parent, 'fix the conflicts, `git add` them, then `git commit --no-edit`'], ['lib', parent, 'fix the conflicts, `git add` them, then `git commit --no-edit`']]);
    assert.ok(stuck.detail.manual.every((m) => m.commands.includes(`git merge ${job.branch}`)));
    const view = jobDetail(stuck).needsYou;
    assert.deepEqual([view.retryable, view.acceptable], [true, true]);
    assert.deepEqual(origins.map((o) => gitIn(o, 'rev-parse', `refs/heads/${parent}`)), before);
    await assert.rejects(fs.stat(path.join(h.worktreesRoot, `${job.slug}-resolve`)), { code: 'ENOENT' });

    await h.sa.retryJob(job.jobId, { needsYouSeq: stuck.needsYouSeq, note: 'keep both lines' });
    stuck = await tickUntil(h, job.jobId, (j) => j.state === 'needs-you');
    assert.equal(stuck.detail.why, 'merge-conflict');
    assert.equal(worker.cards().length, 2);
    assert.equal(worker.cards()[1].retryNote, 'keep both lines');
    assert.match(worker.cards()[1].previousFailure.summary, /which wins/);

    const accepted = await h.sa.accept(job.jobId, { needsYouSeq: stuck.needsYouSeq, merge: false });
    assert.deepEqual([accepted.state, accepted.merge], ['done', null]);
    assert.deepEqual(origins.map((o) => gitIn(o, 'rev-parse', `refs/heads/${parent}`)), before);
    assert.ok(branchExists(origins[1], job.branch));
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('a merge worker whose commit keeps conflict markers is told so, then failed', async () => {
  try {
    const { h, job } = await conflictingTwoRepoJob();
    const worker = scriptedWorker({
      factory: h.factory,
      handlers: {
        merge: ({ card }) => {
          for (const m of card.merge) {
            gitIn(m.folder, 'add', '--', ...m.conflicts);
            gitIn(m.folder, 'commit', '-q', '--no-edit');
          }
          return { status: 'done', artifacts: [], summary: 'done', question: null };
        },
      },
    });
    await h.sa.accept(job.jobId, { needsYouSeq: job.needsYouSeq, merge: true });
    const stuck = await tickUntil(h, job.jobId, (j) => j.state === 'needs-you');
    assert.equal(stuck.detail.why, 'merge-conflict');
    assert.match(stuck.detail.error, /conflict markers are still in the merge commit/);
    assert.ok(h.inputs().some((t) => /rejected: conflict markers/.test(t)), 'the worker was nudged with the reason');
    assert.equal(worker.cards().length, 1);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('accept with merge is refused when a repo recorded no parent, and a bad merge value is refused', async () => {
  try {
    const { h, job } = await readyTwoRepoJob();
    const lines = lineCount(h, job.jobId);
    await assert.rejects(h.sa.accept(job.jobId, { needsYouSeq: job.needsYouSeq, merge: 'yes' }), { code: 'ERR_INVALID_REQUEST' });
    const old = path.join(h.jobsRoot, job.jobId, 'events.jsonl');
    const text = readFileSync(old, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    await fs.writeFile(old, text.map((e) => JSON.stringify(e.type === 'worktree-created' && e.repo === 'lib' ? { ...e, parentBranch: undefined } : e)).join('\n') + '\n');
    const h2 = await h.restart();
    const reloaded = await h2.store.load(job.jobId);
    assert.match(jobDetail(h2.sa.getJob(job.jobId)).mergeOffer.note, /no parent branch was recorded for lib/);
    await assert.rejects(h2.sa.accept(job.jobId, { needsYouSeq: reloaded.needsYouSeq, merge: true }), { code: 'ERR_MERGE_UNAVAILABLE' });
    assert.equal(lineCount(h2, job.jobId), lines);
    const accepted = await h2.sa.accept(job.jobId, { needsYouSeq: reloaded.needsYouSeq });
    assert.equal(accepted.state, 'done');
    await h2.sa.stop();
  } finally { registry._reset(); }
});

test('mergeOnAccept is recorded per workflow from config, Feature on by default', async () => {
  try {
    const h = await harness({ configJson: (repo) => ({ projects: { [repo]: { pipeline: MILESTONE_1_PIPELINE } } }) });
    const feature = await h.sa.createJob({ title: 'F', idea: 'f', primaryRepo: h.repo, workflow: 'feature' });
    assert.equal(h.events(feature.jobId)[0].mergeOnAccept, true);
    const fixture = await create(h);
    assert.equal(h.events(fixture.jobId)[0].mergeOnAccept, false);
    await h.sa.stop();
    const off = await harness({ configJson: { defaults: { mergeOnAccept: { Feature: false } } } });
    const featureOff = await off.sa.createJob({ title: 'F', idea: 'f', primaryRepo: off.repo, workflow: 'feature' });
    assert.equal(off.events(featureOff.jobId)[0].mergeOnAccept, false);
    await off.sa.stop();
  } finally { registry._reset(); }
});

test('a worktree whose job was accepted under another superagent/ name is not an orphan', async () => {
  try {
    const { h, job } = await readyTwoRepoJob();
    await h.sa.accept(job.jobId, { needsYouSeq: job.needsYouSeq, branch: 'superagent/final-name' });
    assert.deepEqual(await h.sa.orphanWorktrees(), []);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('createJob records commitTests and testPaths: the option beats the config default, absent takes the resolved value', async () => {
  try {
    const h = await harness({ configJson: { defaults: { commitTests: false, testPaths: ['custom/**'] } } });
    const opted = await create(h, { commitTests: true });
    const plain = await create(h, { title: 'Other thing', idea: 'Other.', primaryRepo: h.repo });
    const a = h.events(opted.jobId)[0];
    const b = h.events(plain.jobId)[0];
    assert.equal(a.commitTests, true);
    assert.deepEqual(a.testPaths, ['custom/**']);
    assert.equal(b.commitTests, false);
    assert.deepEqual(b.testPaths, ['custom/**']);
    assert.equal(h.store.get(opted.jobId).commitTests, true);
    assert.deepEqual(h.store.get(plain.jobId).testPaths, ['custom/**']);
  } finally { registry._reset(); }
});

test('createJob records the workflow branch template, null for a fixture job', async () => {
  try {
    const h = await harness();
    const ts = await h.sa.createJob({ title: 'Fix hello', idea: 'GET /hello returns 500.', primaryRepo: h.repo, fixture: null, workflow: 'troubleshooting' });
    const fx = await create(h, { title: 'Other thing' });
    assert.equal(h.events(ts.jobId)[0].branchTemplate, 'bugfix/{ticket}-{description}');
    assert.equal(h.store.get(ts.jobId).branchTemplate, 'bugfix/{ticket}-{description}');
    assert.equal(h.events(fx.jobId)[0].branchTemplate, null);
    assert.equal(h.store.get(fx.jobId).branchTemplate, null);
  } finally { registry._reset(); }
});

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

test('giveFeedback validates and records the round', async () => {
  try {
    const h = await harness();
    const job = await readyM2(h);
    const files = {
      'spec.md': '# spec\n',
      'plan.md': '# plan\n',
      'tasks.json': '[]\n',
      'test-report.md': '# report\n',
      'reviews/plan-review-r1.md': '# review\n',
      'tasks/T1-report.md': '# T1\n',
      'tasks/T1-tests/primary/test/hello.test.js': 'test()\n',
      'feedback/round-1/triage.md': '# left by nothing\n',
    };
    await writeLedger(job, files);
    await fs.writeFile(path.join(job.repos[0].worktree, 'notes.txt'), 'mine\n');

    const got = await h.sa.giveFeedback(job.jobId, { needsYouSeq: job.needsYouSeq, text: '  Also say hi.  ' });
    assert.deepEqual([got.state, got.feedbackRound], ['running', 1]);
    const [given] = typed(h, job.jobId, 'feedback-given');
    assert.deepEqual(
      { round: given.round, forNeedsYouSeq: given.forNeedsYouSeq, text: given.text, triageModel: given.triageModel },
      { round: 1, forNeedsYouSeq: job.needsYouSeq, text: 'Also say hi.', triageModel: { provider: 'claude', model: 'claude-sonnet-5-5', maxTurns: 20 } },
    );
    const expected = Object.fromEntries(['plan.md', 'reviews/plan-review-r1.md', 'spec.md', 'tasks.json', 'tasks/T1-report.md', 'test-report.md'].map((k) => [k, sha256(files[k])]));
    assert.deepEqual(given.baseline, expected);
    assert.deepEqual(given.pendingChanges, { primary: { paths: ['notes.txt'], total: 1 } });
    // The supervisor keeps its own copy of every baseline file, outside the worktree.
    const copies = path.join(h.jobsRoot, job.jobId, 'feedback', 'round-1', 'baseline');
    for (const key of Object.keys(expected)) assert.equal(await fs.readFile(path.join(copies, ...key.split('/')), 'utf8'), files[key], key);
    const copied = (await fs.readdir(copies, { recursive: true })).map((n) => n.split(path.sep).join('/'));
    assert.ok(!copied.some((n) => n.startsWith('feedback') || n.includes('-tests')), copied.join(', '));
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('retryJob in a round restores changed and missing baseline files from the copy, skipping a bad copy', async () => {
  try {
    const h = await harness();
    const job = await readyM2(h);
    const files = { 'spec.md': '# spec\n', 'plan.md': '# plan\n', 'tasks.json': '[]\n', 'test-report.md': '# report\n' };
    await writeLedger(job, files);
    await h.sa.giveFeedback(job.jobId, { needsYouSeq: job.needsYouSeq, text: 'more' });
    const ledgerFile = (rel) => path.join(job.repos[0].worktree, ...`${ledgerRoot(job)}/${rel}`.split('/'));
    const copy = (rel) => path.join(h.jobsRoot, job.jobId, 'feedback', 'round-1', 'baseline', ...rel.split('/'));
    await fs.writeFile(ledgerFile('plan.md'), '# plan, edited by a worker\n');
    await fs.rm(ledgerFile('spec.md'));
    await fs.writeFile(ledgerFile('tasks.json'), '[1]\n');
    await fs.writeFile(copy('tasks.json'), 'not the baseline\n');
    await fs.writeFile(ledgerFile('test-report.md'), '# report, edited\n');
    await fs.rm(copy('test-report.md'));
    await h.store.append(job.jobId, { type: 'needs-you', reason: 'stuck', detail: { phase: 'plan', task: null, why: 'attempt-cap' } });

    await h.sa.retryJob(job.jobId, { needsYouSeq: h.store.get(job.jobId).needsYouSeq });
    assert.equal(typed(h, job.jobId, 'job-retried').length, 1);
    assert.equal(await fs.readFile(ledgerFile('plan.md'), 'utf8'), files['plan.md']);
    assert.equal(await fs.readFile(ledgerFile('spec.md'), 'utf8'), files['spec.md']);
    assert.equal(await fs.readFile(ledgerFile('tasks.json'), 'utf8'), '[1]\n', 'a copy that does not match the baseline is not used');
    assert.equal(await fs.readFile(ledgerFile('test-report.md'), 'utf8'), '# report, edited\n', 'a missing copy is skipped');
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('giveFeedback refuses', async () => {
  try {
    const h = await harness();
    const job = await readyM2(h);
    const seq = job.needsYouSeq;
    const lines = lineCount(h, job.jobId);
    await assert.rejects(h.sa.giveFeedback(job.jobId, { text: 'more' }), { code: 'ERR_INVALID_REQUEST' });
    await assert.rejects(h.sa.giveFeedback(job.jobId, { needsYouSeq: seq - 1, text: 'more' }), { code: 'ERR_INVALID_STATE' });
    await assert.rejects(h.sa.giveFeedback(job.jobId, { needsYouSeq: seq, text: '   ' }), { code: 'ERR_INVALID_REQUEST' });
    await assert.rejects(h.sa.giveFeedback(job.jobId, { needsYouSeq: seq, text: 'x'.repeat(4001) }), { code: 'ERR_INVALID_REQUEST' });
    await assert.rejects(h.sa.giveFeedback(job.jobId, { needsYouSeq: seq, text: 7 }), { code: 'ERR_INVALID_REQUEST' });
    await assert.rejects(h.sa.giveFeedback('nope', { needsYouSeq: seq, text: 'more' }), { code: 'ERR_UNKNOWN_JOB' });
    assert.equal(lineCount(h, job.jobId), lines);
    assert.equal((await h.sa.giveFeedback(job.jobId, { needsYouSeq: seq, text: 'x'.repeat(4000) })).feedbackRound, 1);
    await assert.rejects(h.sa.giveFeedback(job.jobId, { needsYouSeq: seq, text: 'again' }), { code: 'ERR_INVALID_STATE' });

    const running = await createM2(h, { title: 'Other thing' });
    await assert.rejects(h.sa.giveFeedback(running.jobId, { needsYouSeq: 1, text: 'more' }), { code: 'ERR_INVALID_STATE' });

    const m1 = await create(h, { title: 'Third thing' });
    await h.store.append(m1.jobId, { type: 'needs-you', reason: 'ready-to-try', detail: null });
    await assert.rejects(h.sa.giveFeedback(m1.jobId, { needsYouSeq: h.store.get(m1.jobId).needsYouSeq, text: 'more' }), (err) => {
      assert.equal(err.code, 'ERR_FEEDBACK_UNSUPPORTED');
      assert.equal(err.why, 'workflow-shape');
      return true;
    });

    // A legacy job: its artifacts are committed (no artifactRoot).
    const legacy = await createM2(h, { title: 'Legacy thing' });
    const file = path.join(h.jobsRoot, legacy.jobId, 'events.jsonl');
    const [first, ...rest] = readFileSync(file, 'utf8').split('\n');
    const { artifactRoot, ...created } = JSON.parse(first);
    assert.equal(artifactRoot, 'ledger');
    await fs.writeFile(file, [JSON.stringify(created), ...rest].join('\n'));
    await h.sa.stop();
    const fresh = await h.restart();
    await fresh.sa.start();
    await fresh.store.append(legacy.jobId, { type: 'needs-you', reason: 'ready-to-try', detail: null });
    const legacySeq = fresh.store.get(legacy.jobId).needsYouSeq;
    await assert.rejects(fresh.sa.giveFeedback(legacy.jobId, { needsYouSeq: legacySeq, text: 'more' }), (err) => {
      assert.equal(err.code, 'ERR_FEEDBACK_UNSUPPORTED');
      assert.equal(err.why, 'legacy-artifacts');
      return true;
    });
    await fresh.sa.stop();
  } finally { registry._reset(); }
});

test('giveFeedback resolves the triage model for a job created before triage existed', async () => {
  try {
    const h = await harness();
    const job = await readyM2(h);
    await h.sa.stop();
    const file = path.join(h.jobsRoot, job.jobId, 'events.jsonl');
    const [first, ...rest] = readFileSync(file, 'utf8').split('\n');
    const created = JSON.parse(first);
    delete created.models.triage;
    await fs.writeFile(file, [JSON.stringify(created), ...rest].join('\n'));

    const old = await h.restart();
    await old.sa.start();
    assert.equal(old.store.get(job.jobId).models.triage, undefined);
    await old.sa.giveFeedback(job.jobId, { needsYouSeq: job.needsYouSeq, text: 'more' });
    assert.deepEqual(typed(old, job.jobId, 'feedback-given')[0].triageModel, { provider: 'claude', model: 'claude-sonnet-5-5', maxTurns: 20 });
    await old.sa.stop();

    const opus = await harness({ configJson: (repo) => ({ projects: { [repo]: { models: { triage: { model: 'claude-opus-5-5' } } } } }) });
    const other = await readyM2(opus);
    await opus.sa.giveFeedback(other.jobId, { needsYouSeq: other.needsYouSeq, text: 'more' });
    assert.deepEqual(typed(opus, other.jobId, 'feedback-given')[0].triageModel, { provider: 'claude', model: 'claude-opus-5-5', maxTurns: 20 });
    await opus.sa.stop();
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
















