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


test('settings lists templates per row with statuses and workflowIds', async () => {
  const h = await harness();
  const u1 = path.join(h.root, 'u1');
  const u2 = path.join(h.root, 'u2');
  await fs.writeFile(h.configFile, JSON.stringify({ userFolders: [u1, u2, 'relative'] }));
  const globalTemplates = path.join(h.root, 'templates');
  await writeText(path.join(u1, 'templates', 'x.md'), tplFile('X1'));
  await writeText(path.join(u2, 'templates', 'x.md'), tplFile('X2'));
  await writeText(path.join(u2, 'templates', 'bad.md'), '---\nbogus: 1\n---\nx\n');
  await writeText(path.join(globalTemplates, 'x.md'), tplFile('XG'));
  await writeText(path.join(globalTemplates, 'g.md'), tplFile('G'));
  await writeFeatureCopy(path.join(u1, 'workflows', 'wf1.json'), 'wf1');
  const { sa } = await h.restart();
  const s = await sa.settings();
  const [r1, r2, bad, global] = s.folders;
  const tpl = (row, id) => row.templates.find((t) => t.id === id);
  assert.equal(r1.templatesDir, path.join(u1, 'templates'));
  assert.deepEqual([tpl(r1, 'x').status, tpl(r1, 'x').shadowedBy, tpl(r1, 'x').name], ['used', null, 'X1']);
  assert.deepEqual([tpl(r2, 'x').status, tpl(r2, 'x').shadowedBy], ['shadowed', u1]);
  assert.equal(tpl(r2, 'bad').status, 'invalid');
  assert.equal(tpl(r2, 'x').file, 'x.md');
  assert.deepEqual([bad.templates, bad.templatesDir], [[], null]);
  assert.equal(global.templatesDir, globalTemplates);
  assert.deepEqual([tpl(global, 'x').status, tpl(global, 'x').shadowedBy], ['shadowed', u1]);
  assert.equal(tpl(global, 'g').status, 'used');
  const ids = s.workflowIds.map((w) => w.id);
  assert.ok(ids.includes('wf1') && ids.includes('feature'));
  assert.ok(s.workflowIds.every((w) => typeof w.name === 'string'));
});

test('createSuperagent takes templatesGlobalDir', async () => {
  const h = await harness();
  const dir = path.join(h.root, 'elsewhere');
  await writeText(path.join(dir, 't.md'), tplFile('T'));
  const { sa } = await h.restart({ templatesGlobalDir: dir });
  assert.deepEqual((await sa.listJobTemplates(null)).templates.map((t) => t.id), ['t']);
  assert.equal((await sa.settings()).folders.at(-1).templatesDir, dir);
});

test('setUserFolders with a new folder creates templates/', async () => {
  const h = await harness();
  const fresh = path.join(h.root, 'fresh');
  await h.sa.setUserFolders([fresh]);
  assert.equal(existsSync(path.join(fresh, 'templates')), true);
});

const tpl = (name, idea = `Do ${name}`) => ({ name, idea });
const rejects = (p, code) => assert.rejects(p, (err) => err.code === code);

test('createJobTemplate derives the id, writes a file that loads back and returns settings', async () => {
  const h = await harness();
  const res = await h.sa.createJobTemplate({ folder: null, template: { ...tpl('Fix the Bug!'), mode: 'guided', commitTests: false } });
  assert.equal(res.id, 'fix-the-bug');
  const file = path.join(h.root, 'templates', 'fix-the-bug.md');
  assert.equal(existsSync(file), true);
  assert.equal(readFileSync(file, 'utf8').includes('mode: "guided"'), true);
  const row = res.settings.folders.at(-1);
  assert.deepEqual(row.templates.map((t) => [t.id, t.name, t.status]), [['fix-the-bug', 'Fix the Bug!', 'used']]);
  assert.equal(row.templates[0].template.commitTests, false);
});

test('createJobTemplate writes into a listed user folder and refuses unknown or missing folders', async () => {
  const h = await harness();
  const u1 = path.join(h.root, 'u1');
  await fs.mkdir(u1, { recursive: true });
  await fs.writeFile(h.configFile, JSON.stringify({ userFolders: [u1, path.join(h.root, 'gone')] }));
  const { sa } = await h.restart();
  const res = await sa.createJobTemplate({ folder: u1, template: tpl('Mine') });
  assert.equal(existsSync(path.join(u1, 'templates', 'mine.md')), true);
  assert.equal(res.settings.folders[0].templates[0].id, 'mine');
  await rejects(sa.createJobTemplate({ folder: path.join(h.root, 'other'), template: tpl('X') }), 'ERR_INVALID_REQUEST');
  await rejects(sa.createJobTemplate({ folder: 5, template: tpl('X') }), 'ERR_INVALID_REQUEST');
  await rejects(sa.createJobTemplate({ folder: path.join(h.root, 'gone'), template: tpl('X') }), 'ERR_INVALID_REQUEST');
  assert.equal(existsSync(path.join(h.root, 'gone')), false);
});

test('createJobTemplate refuses invalid templates and same-folder collisions, also in another case', async () => {
  const h = await harness();
  await rejects(h.sa.createJobTemplate({ folder: null, template: { name: 'A', idea: '', bogus: 1 } }), 'ERR_INVALID_TEMPLATE');
  await h.sa.createJobTemplate({ folder: null, template: tpl('Bug') });
  await rejects(h.sa.createJobTemplate({ folder: null, template: tpl('bug') }), 'ERR_TEMPLATE_EXISTS');
  await writeText(path.join(h.root, 'templates', 'Other.md'), tplFile('Other'));
  await rejects(h.sa.createJobTemplate({ folder: null, template: tpl('other') }), 'ERR_TEMPLATE_EXISTS');
});

test('the same template id is allowed in another folder', async () => {
  const h = await harness();
  const u1 = path.join(h.root, 'u1');
  await fs.mkdir(u1, { recursive: true });
  await fs.writeFile(h.configFile, JSON.stringify({ userFolders: [u1] }));
  const { sa } = await h.restart();
  await sa.createJobTemplate({ folder: null, template: tpl('Bug') });
  const res = await sa.createJobTemplate({ folder: u1, template: tpl('Bug', 'user version') });
  const [user, global] = res.settings.folders;
  assert.equal(user.templates[0].status, 'used');
  assert.equal(global.templates[0].status, 'shadowed');
});

test('updateJobTemplate overwrites under the stored spelling and refuses missing ids', async () => {
  const h = await harness();
  await writeText(path.join(h.root, 'templates', 'Bug.md'), 'broken\n---\n');
  const res = await h.sa.updateJobTemplate({ folder: null, id: 'bug', template: tpl('Bug renamed', 'new idea') });
  assert.equal(res.id, 'Bug');
  assert.equal(readFileSync(path.join(h.root, 'templates', 'Bug.md'), 'utf8'), '---\nname: "Bug renamed"\n---\nnew idea\n');
  assert.equal(res.settings.folders.at(-1).templates[0].name, 'Bug renamed');
  await rejects(h.sa.updateJobTemplate({ folder: null, id: 'nope', template: tpl('X') }), 'ERR_UNKNOWN_TEMPLATE');
  await rejects(h.sa.updateJobTemplate({ folder: null, id: '../x', template: tpl('X') }), 'ERR_UNKNOWN_TEMPLATE');
  await rejects(h.sa.updateJobTemplate({ folder: null, id: 'Bug', template: { name: 'x' } }), 'ERR_INVALID_TEMPLATE');
});

test('deleteJobTemplate removes the file and refuses missing ids', async () => {
  const h = await harness();
  await h.sa.createJobTemplate({ folder: null, template: tpl('Gone') });
  const res = await h.sa.deleteJobTemplate({ folder: null, id: 'GONE' });
  assert.equal(res.id, 'gone');
  assert.equal(existsSync(path.join(h.root, 'templates', 'gone.md')), false);
  assert.deepEqual(res.settings.folders.at(-1).templates, []);
  await rejects(h.sa.deleteJobTemplate({ folder: null, id: 'gone' }), 'ERR_UNKNOWN_TEMPLATE');
});

test('template writes refuse a link target', async (t) => {
  const h = await harness();
  const real = path.join(h.root, 'real');
  await writeText(path.join(real, 'x.md'), tplFile('X'));
  const dir = path.join(h.root, 'templates');
  await fs.mkdir(dir, { recursive: true });
  try {
    await fs.symlink(path.join(real, 'x.md'), path.join(dir, 'x.md'), 'file');
  } catch {
    t.skip('cannot create symbolic links here');
    return;
  }
  await rejects(h.sa.updateJobTemplate({ folder: null, id: 'x', template: tpl('Y') }), 'ERR_INVALID_REQUEST');
  await rejects(h.sa.deleteJobTemplate({ folder: null, id: 'x' }), 'ERR_INVALID_REQUEST');
  assert.equal(readFileSync(path.join(real, 'x.md'), 'utf8'), tplFile('X'));
});

test('two overlapping creates of one name give one success and one ERR_TEMPLATE_EXISTS', async () => {
  const h = await harness();
  const results = await Promise.allSettled([h.sa.createJobTemplate({ folder: null, template: tpl('Same') }), h.sa.createJobTemplate({ folder: null, template: tpl('Same') })]);
  assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(results.find((r) => r.status === 'rejected').reason.code, 'ERR_TEMPLATE_EXISTS');
});

test('setCommitTests turns the rule on, and the same value appends nothing', async () => {
  try {
    const h = await harness();
    const job = await create(h);
    assert.equal(job.commitTests, false);
    await assert.rejects(h.sa.setCommitTests(job.jobId, 'yes'), { code: 'ERR_INVALID_REQUEST' });
    let lines = lineCount(h, job.jobId);
    assert.equal((await h.sa.setCommitTests(job.jobId, false)).commitTests, false);
    assert.equal(lineCount(h, job.jobId), lines, 'the same value appends nothing');
    const on = await h.sa.setCommitTests(job.jobId, true);
    assert.equal(on.commitTests, true);
    assert.equal(lineCount(h, job.jobId), lines + 1);
    assert.equal(h.store.get(job.jobId).commitTests, true);
    lines = lineCount(h, job.jobId);
    await h.sa.setCommitTests(job.jobId, true);
    assert.equal(lineCount(h, job.jobId), lines);
    assert.equal((await h.sa.setCommitTests(job.jobId, false)).commitTests, false, 'off on a clean branch');
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('setCommitTests is refused for a stopped job and for a legacy job', async () => {
  try {
    const h = await harness();
    const job = await create(h);
    await h.sa.stopJob(job.jobId);
    await assert.rejects(h.sa.setCommitTests(job.jobId, true), { code: 'ERR_INVALID_STATE' });
    await assert.rejects(h.sa.setCommitTests('nope', true), { code: 'ERR_UNKNOWN_JOB' });
    const legacy = await create(h, { title: 'Legacy thing' });
    const file = path.join(h.jobsRoot, legacy.jobId, 'events.jsonl');
    const [first, ...rest] = readFileSync(file, 'utf8').split('\n');
    const { artifactRoot, ...created } = JSON.parse(first);
    await fs.writeFile(file, [JSON.stringify(created), ...rest].join('\n'));
    await h.sa.stop();
    const fresh = await h.restart();
    await fresh.sa.start();
    await assert.rejects(fresh.sa.setCommitTests(legacy.jobId, true), { code: 'ERR_INVALID_REQUEST' });
    await fresh.sa.stop();
  } finally { registry._reset(); }
});

test('setCommitTests off refuses a branch with a test commit, and a repo it cannot check', async () => {
  try {
    const h = await harness();
    const job = await create(h, { commitTests: true });
    const repo = job.repos[0];
    await fs.mkdir(path.join(repo.worktree, 'tests'), { recursive: true });
    await fs.writeFile(path.join(repo.worktree, 'tests', 'a.test.mjs'), 'x\n');
    gitIn(repo.worktree, 'add', 'tests/a.test.mjs');
    gitIn(repo.worktree, 'commit', '-q', '-m', 'add a test');
    const sha = gitIn(repo.worktree, 'rev-parse', 'HEAD');
    const lines = lineCount(h, job.jobId);
    await assert.rejects(h.sa.setCommitTests(job.jobId, false), (err) => {
      assert.equal(err.code, 'ERR_BRANCH_HAS_TESTS');
      assert.ok(err.message.includes(repo.id) && err.message.includes(sha.slice(0, 7)) && err.message.includes('tests/a.test.mjs'), err.message);
      return true;
    });
    assert.equal(lineCount(h, job.jobId), lines);
    assert.equal(h.store.get(job.jobId).commitTests, true);

    gitIn(repo.worktree, 'revert', '--no-edit', 'HEAD');
    await assert.rejects(h.sa.setCommitTests(job.jobId, false), { code: 'ERR_BRANCH_HAS_TESTS' }, 'a reverted test commit still counts');

    const other = await create(h, { title: 'Other', commitTests: true });
    await h.store.append(other.jobId, { type: 'job-settings-changed', commitTests: true });
    gitIn(other.repos[0].worktree, 'checkout', '-q', '--detach');
    gitIn(other.repos[0].worktree, 'branch', '-D', other.branch);
    await assert.rejects(h.sa.setCommitTests(other.jobId, false), { code: 'ERR_BRANCH_CHECK_FAILED' });
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('the first job needs the one-time unattended opt-in; given once it is saved and not asked again', async () => {
  try {
    const h = await harness({ configJson: { allowUnattendedWorkers: false } });
    const plain = await plainFolder(h);
    await assert.rejects(create(h, { primaryRepo: plain }), (err) => err.code === 'ERR_UNATTENDED_NOT_ALLOWED' && /the "auto" permission mode/.test(err.message) && /acknowledgeUnattended: true/.test(err.message));
    assert.equal(existsSync(path.join(plain, '.git')), false, 'refused before any repo preparation');
    await noJobDirs(h.jobsRoot);
    assert.equal(h.config.unattendedAllowed(), false);

    const job = await create(h, { acknowledgeUnattended: true });
    assert.equal(job.state, 'running');
    assert.equal(h.config.unattendedAllowed(), true);
    assert.equal(JSON.parse(readFileSync(h.configFile, 'utf8')).allowUnattendedWorkers, true);
    const again = await create(h, { title: 'Add more', idea: 'Add more.txt' });
    assert.equal(again.state, 'running');
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('a job at its spend cap goes stuck on the budget instead of launching; Retry after raising the cap launches', async () => {
  try {
    const h = await harness({ configJson: { defaults: { budget: { perJobUsd: 0 } } } });
    const job = await create(h);
    await h.sa.tick();
    const stuck = h.sa.getJob(job.jobId);
    assert.deepEqual([stuck.state, stuck.reason, stuck.detail.why, stuck.detail.phase], ['needs-you', 'stuck', 'budget', 'spec']);
    assert.match(stuck.detail.text, /the job has spent \$0\.00 of its \$0\.00 cap \(budget\.perJobUsd/);
    assert.equal(h.factory.calls.length, 0);
    assert.equal(jobDetail(stuck).needsYou.retryable, true);

    await fs.writeFile(h.configFile, JSON.stringify({ allowUnattendedWorkers: true, defaults: { budget: { perJobUsd: null } } }));
    await h.sa.retryJob(job.jobId, { needsYouSeq: stuck.needsYouSeq });
    await h.sa.tick();
    assert.equal(h.factory.calls.length, 1, 'the raised cap applies from the Retry, without a restart');
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('a hand-edited spend cap that is not a number makes the job stuck with its own reason instead of hanging', async () => {
  try {
    const h = await harness({ configJson: { defaults: { budget: { perJobUsd: 0 } } } });
    const job = await create(h);
    await h.sa.tick();
    const capped = h.sa.getJob(job.jobId);
    assert.equal(capped.detail.why, 'budget');

    await fs.writeFile(h.configFile, JSON.stringify({ allowUnattendedWorkers: true, defaults: { budget: { perJobUsd: '20' } } }));
    await h.sa.retryJob(job.jobId, { needsYouSeq: capped.needsYouSeq });
    await h.sa.tick();
    const stuck = h.sa.getJob(job.jobId);
    assert.deepEqual([stuck.state, stuck.reason, stuck.detail.why], ['needs-you', 'stuck', 'budget']);
    assert.ok(stuck.needsYouSeq > capped.needsYouSeq);
    assert.match(stuck.detail.text, /budget\.perJobUsd in the superagent config\.json is "20", not a non-negative number or null/);
    assert.equal(h.factory.calls.length, 0);

    await fs.writeFile(h.configFile, JSON.stringify({ allowUnattendedWorkers: true, defaults: { budget: { perJobUsd: 20 } } }));
    await h.sa.retryJob(job.jobId, { needsYouSeq: stuck.needsYouSeq });
    await h.sa.tick();
    assert.equal(h.factory.calls.length, 1);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('a live attempt is stopped once the job passes its spend cap, and the job goes stuck on the budget', async () => {
  try {
    const h = await harness();
    const job = await create(h);
    await h.sa.tick();
    assert.equal(registry.list().length, 1);
    await fs.writeFile(h.configFile, JSON.stringify({ allowUnattendedWorkers: true, defaults: { budget: { perJobUsd: 0 } } }));
    await h.config.load();
    await h.sa.tick();
    const stuck = h.sa.getJob(job.jobId);
    assert.deepEqual([stuck.state, stuck.reason, stuck.detail.why, stuck.detail.phase], ['needs-you', 'stuck', 'budget', 'spec']);
    assert.equal(stuck.attempts.at(-1).outcome, 'stopped');
    assert.equal(registry.list().length, 0);
    await h.sa.stop();
  } finally { registry._reset(); }
});

test('a hidden Claude default account blocks every launch with a stuck job', async () => {
  try {
    const seen = [];
    const h = await harness({ isHiddenTarget: (target) => { seen.push(target); return true; } });
    const job = await create(h);
    await h.sa.tick();
    const stuck = h.sa.getJob(job.jobId);
    assert.deepEqual([stuck.state, stuck.reason, stuck.detail.why], ['needs-you', 'stuck', 'account-hidden']);
    assert.match(stuck.detail.text, /hidden in Settings > Server > Accounts/);
    assert.deepEqual(seen[0], { provider: 'claude', subscription: 'default' });
    assert.equal(h.factory.calls.length, 0);
    await h.sa.stop();
  } finally { registry._reset(); }
});
