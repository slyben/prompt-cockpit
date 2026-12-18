import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tempDir, initRepo, provisionedEvents } from './superagent-helpers.mjs';
import { slugify, createWorktree, defaultGit } from '../src/superagent/worktree.js';
import { deriveJob } from '../src/superagent/store.js';
import { MILESTONE_2_PIPELINE, defaultConfig } from '../src/superagent/config.js';
import {
  ANSWER_TAGS, BRAINSTORM_BATCH, BRIEF_HEADINGS, RESULT_FILE, artifactPaths, attemptDir, baselineErrors, branchHeads, branchTestCommit, commitPathErrors, isTestFileError, headingErrors, ledgerArtifactRoot, outcomeForResult, parseTasks, readResult, requiredOutputs, reviewPaths, reviseOutputs, validateResult,
} from '../src/superagent/results.js';
import { roundOutputPaths } from '../src/superagent/feedback.js';

const JOB_ID = '12345678-aaaa-bbbb-cccc-000000000000';
const REVIEW_PHASE = { phase: 'spec-review', kind: 'review', role: 'spec-reviewer', author: 'spec-writer', target: 'spec', maxRounds: 3 };

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

async function commitFile(cwd, rel, content, message) {
  const abs = path.join(cwd, ...rel.split('/'));
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content);
  git(cwd, 'add', '--', rel);
  git(cwd, 'commit', '-q', '-m', message);
  return git(cwd, 'rev-parse', 'HEAD');
}

async function writeAt(cwd, rel, content) {
  const abs = path.join(cwd, ...rel.split('/'));
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content);
}

async function writeResult(dir, value) {
  await fs.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `${RESULT_FILE}.tmp`);
  await fs.writeFile(tmp, JSON.stringify(value));
  await fs.rename(tmp, path.join(dir, RESULT_FILE));
}

async function fixture({ commitSpec = true, specContent = '# Hello design\n', pipeline, extraRepos = [], created = {} } = {}) {
  const root = await tempDir('sa-res-');
  const origin = path.join(root, 'origin');
  await initRepo(origin);
  const slug = slugify('Add hello', JOB_ID);
  const branch = `superagent/${slug}`;
  const worktree = path.join(root, 'wt');
  const { baseSha } = await createWorktree({ origin, worktree, branch, copyLocalClaudeSettings: false });
  const worktrees = { primary: { worktree, baseSha } };
  for (const id of extraRepos) {
    await initRepo(path.join(root, id));
    const wt = path.join(root, `wt-${id}`);
    worktrees[id] = { worktree: wt, ...(await createWorktree({ origin: path.join(root, id), worktree: wt, branch, copyLocalClaudeSettings: false })) };
  }
  const repos = [{ id: 'primary', origin }, ...extraRepos.map((id) => ({ id, origin: path.join(root, id) }))];
  const events = provisionedEvents({ jobId: JOB_ID, slug, branch, createdDate: '2026-11-03', repos, ...(pipeline ? { pipeline } : {}), ...created })
    .map((ev) => (ev.type === 'worktree-created' ? { ...ev, worktree: worktrees[ev.repo].worktree, baseSha: worktrees[ev.repo].baseSha } : ev));
  const job = deriveJob(events);
  const phase = job.pipeline.find((p) => p.phase === 'spec');
  const dir = attemptDir(worktree, { jobId: JOB_ID, phase: 'spec', task: null, attemptId: 'a2' });
  const specSha = commitSpec ? await commitFile(worktree, artifactPaths(job).spec, specContent, 'spec') : null;
  const goodResult = (over = {}) => ({
    jobId: JOB_ID,
    phaseId: 'spec',
    taskId: null,
    attemptId: 'a2',
    status: 'done',
    artifacts: [artifactPaths(job).spec],
    summary: 'Wrote the hello design.',
    question: null,
    evidence: { commits: specSha ? [specSha] : [], checks: [{ cmd: 'npm test', exit: 0 }] },
    ...over,
  });
  const expected = (over = {}) => ({ jobId: JOB_ID, phaseId: 'spec', taskId: null, attemptId: 'a2', ...over });
  const check = (value, { phase: p = phase, expect = {}, attempt } = {}) => validateResult(value, { expected: expected(expect), phase: p, job, attempt });
  const commit = (rel, content = '# x\n', message = rel) => commitFile(worktree, rel, content, message);
  const commitIn = (repo, rel, content = 'x\n', message = rel) => commitFile(worktrees[repo].worktree, rel, content, message);
  return { root, origin, worktree, baseSha, job, phase, dir, specSha, goodResult, check, commit, commitIn };
}





















const SLUG = 'add-hello-12345678';
const JOBS = `docs/superpowers/jobs/${SLUG}`;
const m2Job = () => deriveJob(provisionedEvents({ jobId: JOB_ID, slug: SLUG, createdDate: '2026-11-03', pipeline: MILESTONE_2_PIPELINE }));
const phaseOf = (job, id) => job.pipeline.find((p) => p.phase === id);
const finding = (id, severity, disposition) => ({ id, severity, text: `Finding ${id}.`, disposition });





async function reviewFixture(opts) {
  const f = await fixture({ pipeline: MILESTONE_2_PIPELINE, ...opts });
  const review = phaseOf(f.job, 'spec-review');
  const paths = reviewPaths(f.job, { phase: 'spec-review', round: 1 });
  const result = (rel, sha, over = {}) => f.goodResult({ phaseId: 'spec-review', artifacts: [rel], evidence: { commits: sha ? [sha] : [] }, ...over });
  const as = (attempt) => ({ phase: review, expect: { phaseId: 'spec-review' }, attempt: { round: 1, final: false, task: null, ...attempt } });
  return { ...f, review, paths, result, as };
}











async function testFixture(opts) {
  const f = await fixture({ pipeline: MILESTONE_2_PIPELINE, ...opts });
  const failed = (over = {}) => f.goodResult({ phaseId: 'test', status: 'failed', artifacts: [], evidence: { commits: [] }, summary: 'Two tests fail.', ...over });
  const as = { phase: phaseOf(f.job, 'test'), expect: { phaseId: 'test' }, attempt: { purpose: 'test', round: null, final: false, task: null } };
  return { ...f, failed, as };
}







const task = (id, over = {}) => ({ id, title: `Task ${id}`, repos: ['primary'], dependsOn: [], acceptance: `${id} works.`, verify: 'npm test', ...over });
const libJob = () => deriveJob(provisionedEvents({ jobId: JOB_ID, slug: SLUG, repos: [{ id: 'primary', origin: '/repo' }, { id: 'lib', origin: '/lib' }] }));




async function commitFiles(cwd, files, message) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(cwd, ...rel.split('/'));
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content);
    git(cwd, 'add', '--', rel);
  }
  git(cwd, 'commit', '-q', '-m', message);
  return git(cwd, 'rev-parse', 'HEAD');
}

const CYCLIC = [task('A', { dependsOn: ['B'] }), task('B', { dependsOn: ['A'] })];
const VALID = [task('A'), task('B', { dependsOn: ['A'] })];

async function planFixture(tasks) {
  const f = await fixture({ pipeline: MILESTONE_2_PIPELINE });
  const a = artifactPaths(f.job);
  const sha = await commitFiles(f.worktree, { [a.plan]: '# plan\n', [a.tasks]: JSON.stringify(tasks) }, 'plan');
  return { ...f, a, sha };
}



async function implementFixture({ created } = {}) {
  const ledger = created?.artifactRoot === 'ledger';
  const f = await fixture({ pipeline: MILESTONE_2_PIPELINE, extraRepos: ['lib'], commitSpec: !ledger, created });
  const report = reviewPaths(f.job, { taskId: 'T1' }).report;
  const reportSha = ledger ? (await writeAt(f.worktree, report, '# T1 report\n'), null) : await f.commit(report, '# T1 report\n');
  const primary = (sha) => ({ repo: 'primary', sha });
  const lib = (sha) => ({ repo: 'lib', sha });
  const result = (commits, checks = [{ cmd: 'npm test', exit: 0 }], over = {}) => f.goodResult({
    phaseId: 'implement', taskId: 'T1', artifacts: [report], evidence: { commits, checks }, ...over,
  });
  const as = (taskDef, attempt = {}) => ({
    phase: phaseOf(f.job, 'implement'),
    expect: { phaseId: 'implement', taskId: 'T1' },
    attempt: { purpose: 'implement', round: 1, final: false, task: 'T1', taskDef: task('T1', taskDef), ...attempt },
  });
  return { ...f, report, reportSha, primary, lib, result, as };
}









test('test: a blocked tester with valid findings and no question is accepted as failed/blocked', async () => {
  const f = await testFixture();
  const findings = [{ id: 'F1', severity: 'major', text: 'The dev server would not start.' }];
  const v = await f.check(f.failed({ status: 'blocked', question: null, findings }), f.as);
  assert.equal(v.ok, true, JSON.stringify(v.errors));
  const outcome = outcomeForResult(v.result);
  assert.equal(outcome.outcome, 'failed');
  assert.equal(outcome.reason, 'blocked');
  assert.deepEqual(outcome.findings, findings);
  const bare = await f.check(f.failed({ status: 'blocked', question: 'Which port?' }), f.as);
  assert.equal(bare.ok, true, JSON.stringify(bare.errors));
  assert.equal(outcomeForResult(bare.result).outcome, 'question');
});

test('blocked: review, task-review, fix and verify workers can ask a question; without one they are failed/blocked; done still needs the purpose fields', async () => {
  const f = await reviewFixture();
  const verify = reviewPaths(f.job, { phase: 'spec-review' }).verify;
  const purposes = {
    review: { attempt: { purpose: 'review' }, output: f.paths.review },
    'task-review': { attempt: { purpose: 'task-review' }, output: f.paths.review },
    fix: { attempt: { purpose: 'fix', reviewFindings: [finding('F1', 'blocker', 'open')] }, output: f.paths.response },
    verify: { attempt: { purpose: 'verify', round: null, contested: ['F1'] }, output: verify },
  };
  const blocked = (question) => f.result(null, null, { status: 'blocked', artifacts: [], question });
  for (const [purpose, { attempt, output }] of Object.entries(purposes)) {
    const asked = await f.check(blocked('Which database?'), f.as(attempt));
    assert.equal(asked.ok, true, `${purpose}: ${JSON.stringify(asked.errors)}`);
    assert.deepEqual([outcomeForResult(asked.result).outcome, outcomeForResult(asked.result).question], ['question', 'Which database?'], purpose);

    const silent = await f.check(blocked(null), f.as(attempt));
    assert.equal(silent.ok, true, `${purpose}: ${JSON.stringify(silent.errors)}`);
    assert.deepEqual([outcomeForResult(silent.result).outcome, outcomeForResult(silent.result).reason], ['failed', 'blocked'], purpose);

    const sha = await f.commit(output, `# ${purpose}\n`, purpose);
    const done = await f.check(f.result(output, sha), f.as(attempt));
    assert.equal(done.ok, false, purpose);
  }
});

async function brainstormFixture(pipeline = defaultConfig().pipeline, created = {}) {
  const f = await fixture({ commitSpec: false, pipeline, created });
  const brief = artifactPaths(f.job).brief;
  const result = (over = {}) => f.goodResult({ phaseId: 'brainstorm', artifacts: [], evidence: { commits: [] }, ...over });
  const as = (attempt) => ({ phase: f.job.pipeline.find((p) => p.phase === 'brainstorm'), expect: { phaseId: 'brainstorm' }, attempt });
  return { ...f, brief, result, as };
}

const BOTH_HEADINGS = '# Brief\n\nBuild hello.\n\n## Assumptions made for you\n\n- Q1: none.\n\n## Your answers\n\n- none\n';
const answer = (id, over = {}) => ({ id, tag: 'from-idea', answer: `Answer to ${id}`, reason: 'The idea says so.', ...over });

test('brainstorm constants are exported verbatim', () => {
  assert.equal(BRAINSTORM_BATCH, 5);
  assert.deepEqual(ANSWER_TAGS, ['from-idea', 'from-project', 'assumed']);
  assert.deepEqual(BRIEF_HEADINGS, ['Assumptions made for you', 'Your answers']);
  assert.deepEqual(headingErrors('## Assumptions made for you\n##  Your answers  \n', 'brief'), []);
  assert.deepEqual(headingErrors('# Your answers\n', 'spec'), [
    'spec is missing the heading "## Assumptions made for you"',
    'spec is missing the heading "## Your answers"',
  ]);
});

test('requiredOutputs: ask is the brainstorm phase outputs, answer has none', () => {
  const job = deriveJob(provisionedEvents({ jobId: JOB_ID, slug: 'add-hello-12345678', createdDate: '2026-11-03', pipeline: defaultConfig().pipeline }));
  const phase = job.pipeline.find((p) => p.phase === 'brainstorm');
  assert.deepEqual(requiredOutputs(job, { phase, purpose: 'ask' }), [artifactPaths(job).brief]);
  assert.deepEqual(requiredOutputs(job, { phase, purpose: 'answer' }), []);
});

test('ask with questions needs no outputs', async () => {
  const f = await brainstormFixture();
  const questions = [{ id: 'Q1', text: 'Who uses it?' }];
  const v = await f.check(f.result({ questions }), f.as({ purpose: 'ask', final: false, askedIds: [] }));
  assert.equal(v.ok, true, JSON.stringify(v.errors));
  assert.deepEqual(outcomeForResult(v.result), { outcome: 'done', questions });
});

test('ask questions are validated', async () => {
  const f = await brainstormFixture();
  const attempt = { purpose: 'ask', final: false, askedIds: ['Q1'] };
  const errorsFor = async (questions) => {
    const v = await f.check(f.result({ questions }), f.as(attempt));
    assert.equal(v.ok, false, JSON.stringify(questions));
    return v.errors.join('\n');
  };
  const six = [2, 3, 4, 5, 6, 7].map((n) => ({ id: `Q${n}`, text: `Question ${n}?` }));
  assert.match(await errorsFor(six), /at most 5/);
  assert.match(await errorsFor([{ id: 'X1', text: 'Who?' }]), /id/);
  assert.match(await errorsFor([{ id: 'Q2', text: 'Who?' }, { id: 'Q2', text: 'Why?' }]), /duplicate/);
  assert.match(await errorsFor([{ id: 'Q1', text: 'Who?' }]), /already asked/);
  assert.match(await errorsFor([{ id: 'Q2', text: '  ' }]), /text/);
  assert.match(await errorsFor('Q2'), /questions must be an array/);
});

test('a final ask may not ask questions', async () => {
  const f = await brainstormFixture();
  const v = await f.check(f.result({ questions: [{ id: 'Q1', text: 'Who?' }] }), f.as({ purpose: 'ask', final: true, askedIds: [] }));
  assert.equal(v.ok, false);
  assert.ok(v.errors.includes('a final brainstorm turn must write the brief, not ask questions'), JSON.stringify(v.errors));
});

test('ask with no questions needs the brief with both headings', async () => {
  const f = await brainstormFixture();
  const attempt = { purpose: 'ask', final: true, askedIds: ['Q1'] };
  const missingBrief = await f.check(f.result({ questions: [] }), f.as(attempt));
  assert.equal(missingBrief.ok, false);
  assert.ok(missingBrief.errors.includes(`missing output: ${f.brief}`), JSON.stringify(missingBrief.errors));

  const partial = await f.commit(f.brief, '# Brief\n\n## Assumptions made for you\n\n- Q1: none.\n', 'brief');
  const noAnswers = await f.check(f.result({ questions: [], artifacts: [f.brief], evidence: { commits: [partial] } }), f.as(attempt));
  assert.equal(noAnswers.ok, false);
  assert.deepEqual(noAnswers.errors, ['brief is missing the heading "## Your answers"']);

  const full = await f.commit(f.brief, BOTH_HEADINGS, 'brief headings');
  const ok = await f.check(f.result({ questions: [], artifacts: [f.brief], evidence: { commits: [full] } }), f.as(attempt));
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  assert.deepEqual(outcomeForResult(ok.result), { outcome: 'done', questions: [] });
});

test('a blocked ask is refused', async () => {
  const f = await brainstormFixture();
  const v = await f.check(f.result({ status: 'blocked', question: 'q' }), f.as({ purpose: 'ask', final: false, askedIds: [] }));
  assert.equal(v.ok, false);
  assert.deepEqual(v.errors, ['the brainstormer asks through questions, not a blocked result']);
});

test('answer results must cover exactly the open questions', async () => {
  const f = await brainstormFixture();
  const attempt = { purpose: 'answer', openQuestions: [{ id: 'Q1', text: 'Who?' }, { id: 'Q2', text: 'Which database?' }] };
  const bad = async (answers, pattern) => {
    const v = await f.check(f.result({ answers }), f.as(attempt));
    assert.equal(v.ok, false, JSON.stringify(answers));
    assert.match(v.errors.join('\n'), pattern);
  };
  await bad([answer('Q1')], /Q2/);
  await bad([answer('Q1'), answer('Q2'), answer('Q3')], /Q3/);
  await bad([answer('Q1'), answer('Q1'), answer('Q2')], /duplicate/);
  await bad([answer('Q1', { tag: 'from-you' }), answer('Q2')], /tag/);
  await bad([answer('Q1', { reason: undefined }), answer('Q2')], /reason/);
  await bad([answer('Q1', { answer: '' }), answer('Q2')], /answer must/);
  await bad(undefined, /answers must be an array/);

  const answers = [answer('Q1'), answer('Q2', { tag: 'assumed', reason: 'Nothing points either way; SQLite is the safe default.' })];
  const v = await f.check(f.result({ answers }), f.as(attempt));
  assert.equal(v.ok, true, JSON.stringify(v.errors));
  assert.deepEqual(outcomeForResult(v.result), { outcome: 'done', answers });
});

test('a stand-in escalation', async () => {
  const f = await brainstormFixture();
  const attempt = { purpose: 'answer', openQuestions: [{ id: 'Q1', text: 'Who?' }, { id: 'Q2', text: 'Which database?' }] };
  const escalation = (over = {}) => f.result({ status: 'blocked', question: 'Which database?', escalated: 'Q2', answers: [answer('Q1')], ...over });
  const v = await f.check(escalation(), f.as(attempt));
  assert.equal(v.ok, true, JSON.stringify(v.errors));
  assert.deepEqual(outcomeForResult(v.result), { outcome: 'question', question: 'Which database?', answers: [answer('Q1')], escalated: 'Q2' });

  for (const [over, pattern] of [
    [{ escalated: 'Q9' }, /Q9/],
    [{ question: null }, /question/],
    [{ answers: [answer('Q1'), answer('Q2')] }, /Q2/],
    [{ answers: [] }, /Q1/],
    [{ escalated: undefined }, /escalated/],
  ]) {
    const bad = await f.check(escalation(over), f.as(attempt));
    assert.equal(bad.ok, false, JSON.stringify(over));
    assert.match(bad.errors.join('\n'), pattern, JSON.stringify(over));
  }
  const doneEscalated = await f.check(f.result({ answers: [answer('Q1'), answer('Q2')], escalated: 'Q2' }), f.as(attempt));
  assert.equal(doneEscalated.ok, false);
  assert.match(doneEscalated.errors.join('\n'), /escalated/);
});

test('spec carries the brief headings when the job brainstorms', async () => {
  const specContent = '# Design\n\n## Your answers\n\n- Q1: SQLite.\n';
  const attempt = { purpose: 'author' };
  const brainstorms = await fixture({ specContent, pipeline: defaultConfig().pipeline });
  const v = await brainstorms.check(brainstorms.goodResult(), { attempt });
  assert.equal(v.ok, false);
  assert.deepEqual(v.errors, ['spec is missing the heading "## Assumptions made for you"']);

  const m2 = await fixture({ specContent, pipeline: MILESTONE_2_PIPELINE });
  const plain = await m2.check(m2.goodResult(), { attempt });
  assert.equal(plain.ok, true, JSON.stringify(plain.errors));
});

test('the headings check follows the brief input', async () => {
  const pipeline = [
    { phase: 'brainstorm', kind: 'brainstorm', role: 'brainstormer', inputs: ['idea'], outputs: ['brief'] },
    { phase: 'diagnose', kind: 'author', role: 'diagnosis-writer', inputs: ['brief'], outputs: ['diagnosis', 'notes'] },
    { phase: 'summarise', kind: 'author', role: 'summariser', inputs: ['diagnosis'], outputs: ['summary'] },
    { phase: 'accept', kind: 'human', inputs: ['summary'] },
  ];
  const workflow = { id: 'troubleshoot', name: 'Troubleshooting', source: 'built-in', file: '/w/troubleshoot.json' };
  const artifacts = { brief: 'work/brief.md', diagnosis: 'work/diagnosis.md', notes: 'work/notes.md', summary: 'work/summary.md' };
  const f = await fixture({ commitSpec: false, pipeline, created: { workflow, artifacts } });
  const attempt = { purpose: 'author' };
  const publish = async (phaseId, keys) => {
    const rels = keys.map((k) => artifacts[k]);
    const shas = [];
    for (const rel of rels) shas.push(await f.commit(rel, '# No headings here\n'));
    const value = f.goodResult({ phaseId, artifacts: rels, evidence: { commits: shas } });
    return f.check(value, { phase: f.job.pipeline.find((p) => p.phase === phaseId), expect: { phaseId }, attempt });
  };

  const diagnosed = await publish('diagnose', ['diagnosis', 'notes']);
  assert.equal(diagnosed.ok, false);
  assert.deepEqual(diagnosed.errors, [
    'diagnosis is missing the heading "## Assumptions made for you"',
    'diagnosis is missing the heading "## Your answers"',
  ]);
  const summarised = await publish('summarise', ['summary']);
  assert.equal(summarised.ok, true, JSON.stringify(summarised.errors));
});

test('only the first author phase taking the brief has its output checked', async () => {
  const pipeline = [
    { phase: 'brainstorm', kind: 'brainstorm', role: 'brainstormer', inputs: ['idea'], outputs: ['brief'] },
    { phase: 'diagnose', kind: 'author', role: 'diagnosis-writer', inputs: ['brief'], outputs: ['diagnosis'] },
    { phase: 'plan', kind: 'author', role: 'planner', inputs: ['brief', 'diagnosis'], outputs: ['plan'] },
    { phase: 'accept', kind: 'human', inputs: ['plan'] },
  ];
  const workflow = { id: 'troubleshoot', name: 'Troubleshooting', source: 'built-in', file: '/w/troubleshoot.json' };
  const artifacts = { brief: 'work/brief.md', diagnosis: 'work/diagnosis.md', plan: 'work/plan.md' };
  const f = await fixture({ commitSpec: false, pipeline, created: { workflow, artifacts } });
  const publish = async (phaseId, key) => {
    const sha = await f.commit(artifacts[key], '# No headings here\n');
    const value = f.goodResult({ phaseId, artifacts: [artifacts[key]], evidence: { commits: [sha] } });
    return f.check(value, { phase: f.job.pipeline.find((p) => p.phase === phaseId), expect: { phaseId }, attempt: { purpose: 'author' } });
  };

  const first = await publish('diagnose', 'diagnosis');
  assert.equal(first.ok, false);
  assert.deepEqual(first.errors, [
    'diagnosis is missing the heading "## Assumptions made for you"',
    'diagnosis is missing the heading "## Your answers"',
  ]);
  const second = await publish('plan', 'plan');
  assert.equal(second.ok, true, JSON.stringify(second.errors));
});

test('reviewPaths uses the ledger root for a ledger job', () => {
  const ledgerJob = deriveJob(provisionedEvents({ artifactRoot: 'ledger' }));
  const root = ledgerArtifactRoot(ledgerJob.jobId);
  assert.equal(root, `.superpowers/superagent/${ledgerJob.jobId}/artifacts`);
  const paths = reviewPaths(ledgerJob, { phase: 'spec-review', round: 2, taskId: 'T1' });
  assert.equal(paths.review, `${root}/reviews/spec-review-r2.md`);
  assert.equal(paths.report, `${root}/tasks/T1-report.md`);
  const legacy = reviewPaths(deriveJob(provisionedEvents()), { phase: 'spec-review', round: 2, taskId: 'T1' });
  assert.equal(legacy.review, 'docs/superpowers/jobs/add-hello/reviews/spec-review-r2.md');
});

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const LEDGER = { artifactRoot: 'ledger' };

test('ledger author output passes uncommitted with no commits', async () => {
  const f = await fixture({ commitSpec: false, created: LEDGER });
  const rel = artifactPaths(f.job).spec;
  assert.ok(rel.startsWith(`${ledgerArtifactRoot(JOB_ID)}/`), rel);
  await writeAt(f.worktree, rel, '# Hello design\n');
  for (const evidence of [{ checks: [] }, undefined]) {
    const v = await f.check(f.goodResult({ evidence }), { attempt: { purpose: 'author' } });
    assert.equal(v.ok, true, JSON.stringify(v.errors));
    assert.deepEqual(v.result.outputs, { [rel]: sha256('# Hello design\n') });
    assert.deepEqual(v.result.commits, []);
  }
});

test('ledger author output still must exist and be non-empty', async () => {
  const f = await fixture({ commitSpec: false, created: LEDGER });
  const rel = artifactPaths(f.job).spec;
  const missing = await f.check(f.goodResult({ evidence: {} }), { attempt: { purpose: 'author' } });
  assert.deepEqual(missing, { ok: false, errors: [`missing output: ${rel}`] });
  await writeAt(f.worktree, rel, '');
  const empty = await f.check(f.goodResult({ evidence: {} }), { attempt: { purpose: 'author' } });
  assert.deepEqual(empty, { ok: false, errors: [`empty output: ${rel}`] });
});

test('a ledger output reached through a link out of the worktree is refused, not read', async () => {
  const f = await fixture({ commitSpec: false, created: LEDGER });
  const rel = artifactPaths(f.job).spec;
  const outside = await tempDir('sa-outside-');
  await writeAt(outside, path.posix.basename(rel), '# Secret\n');
  const linkDir = path.join(f.worktree, ...path.posix.dirname(rel).split('/'));
  await fs.mkdir(path.dirname(linkDir), { recursive: true });
  await fs.symlink(outside, linkDir, 'junction');
  const v = await f.check(f.goodResult({ evidence: {} }), { attempt: { purpose: 'author' } });
  assert.deepEqual(v, { ok: false, errors: [`output resolves outside the worktree: ${rel}`] });
});

test('a legacy job records output hashes too; a result without outputs records none', async () => {
  const f = await fixture();
  const ok = await f.check(f.goodResult());
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  assert.deepEqual(ok.result.outputs, { [artifactPaths(f.job).spec]: sha256('# Hello design\n') });
  const failed = await f.check(f.goodResult({ status: 'failed' }));
  assert.equal(failed.ok, true, JSON.stringify(failed.errors));
  assert.deepEqual(failed.result.outputs, {});
});

test('review fix with no commits passes for a ledger job', async () => {
  const f = await reviewFixture({ commitSpec: false, created: LEDGER });
  await writeAt(f.worktree, artifactPaths(f.job).spec, '# Hello design\n');
  await writeAt(f.worktree, f.paths.response, '# response\n');
  const declined = { findings: [finding('F1', 'major', 'declined: not needed')] };
  const v = await f.check(f.result(f.paths.response, null, declined), f.as({ purpose: 'fix', reviewFindings: ['F1'] }));
  assert.equal(v.ok, true, JSON.stringify(v.errors));
  assert.deepEqual(v.result.outputs, { [f.paths.response]: sha256('# response\n') });
});

test('primary-only commit no longer passes for a non-primary task', async () => {
  const f = await implementFixture({ created: LEDGER });
  const codeSha = await f.commitIn('primary', 'src/hello.js');
  const v = await f.check(f.result([f.primary(codeSha)]), f.as({ repos: ['lib'] }));
  assert.equal(v.ok, false);
  assert.deepEqual(v.errors, [
    'evidence.commits[0]: repo "primary" is not one of the task\'s repos (lib)',
    'evidence.commits must include a commit in one of the task\'s repos (lib)',
  ]);
  const libSha = await f.commitIn('lib', 'lib.js');
  const ok = await f.check(f.result([f.lib(libSha)]), f.as({ repos: ['lib'] }));
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  assert.deepEqual(ok.result.outputs, { [f.report]: sha256('# T1 report\n') });
});

async function commitSuperagentFile(worktree, rel) {
  await writeAt(worktree, rel, 'x\n');
  git(worktree, 'add', '-f', '--', rel);
  git(worktree, 'commit', '-q', '-m', 'superagent file');
  return git(worktree, 'rev-parse', 'HEAD');
}

test('rejects a commit that touches .superpowers', async () => {
  const rel = '.superpowers/superagent/x/artifacts/a.md';
  const legacy = await fixture();
  const ls = await commitSuperagentFile(legacy.worktree, rel);
  const vl = await legacy.check(legacy.goodResult({ evidence: { commits: [legacy.specSha, ls] } }));
  assert.deepEqual(vl, { ok: false, errors: [`commit includes superagent files: ${rel}`] });

  const ledger = await fixture({ commitSpec: false, created: LEDGER });
  await writeAt(ledger.worktree, artifactPaths(ledger.job).spec, '# Hello design\n');
  const ds = await commitSuperagentFile(ledger.worktree, rel);
  const vd = await ledger.check(ledger.goodResult({ evidence: { commits: [ds] } }), { attempt: { purpose: 'author' } });
  assert.deepEqual(vd, { ok: false, errors: [`commit includes superagent files: ${rel}`] });
});

test('commitPathErrors names the first superagent path of each commit and passes clean commits', async () => {
  const f = await fixture();
  const files = ['.superpowers/superagent/x/a.md', '.superpowers/superagent/x/b.md', 'src/c.js'];
  for (const rel of files) await writeAt(f.worktree, rel, `${rel}\n`);
  git(f.worktree, 'add', '-f', '--', ...files);
  git(f.worktree, 'commit', '-q', '-m', 'mixed');
  const mixed = git(f.worktree, 'rev-parse', 'HEAD');
  const commits = [{ repo: 'primary', sha: f.specSha }, { repo: 'primary', sha: mixed }];
  assert.deepEqual(await commitPathErrors(commits, { job: f.job, git: defaultGit }), ['commit includes superagent files: .superpowers/superagent/x/a.md']);
  assert.deepEqual(await commitPathErrors([commits[0]], { job: f.job, git: defaultGit }), []);
});

test('rejects a commit with a non-ASCII .superpowers path', async () => {
  const f = await fixture();
  const rel = '.superpowers/superagent/x/artifacts/\u00e9.md';
  const sha = await commitSuperagentFile(f.worktree, rel);
  assert.deepEqual(await commitPathErrors([{ repo: 'primary', sha }], { job: f.job, git: defaultGit }), [`commit includes superagent files: ${rel}`]);
});

test('a job that does not commit tests rejects a commit with a test file', async () => {
  const rel = 'Tests/Editor/FooTests.cs';
  const noTests = { artifactRoot: 'ledger', commitTests: false, testPaths: defaultConfig().testPaths };
  const f = await fixture({ commitSpec: false, created: noTests });
  await writeAt(f.worktree, rel, 'x\n');
  await writeAt(f.worktree, `${rel}.meta`, 'm\n');
  git(f.worktree, 'add', '--', rel, `${rel}.meta`);
  git(f.worktree, 'commit', '-q', '-m', 'with tests');
  const sha = git(f.worktree, 'rev-parse', 'HEAD');
  const errs = await commitPathErrors([{ repo: 'primary', sha }], { job: f.job, git: defaultGit });
  assert.deepEqual(errs, [`commit includes test files: ${rel}`]);

  const opted = await fixture({ commitSpec: false, created: { ...noTests, commitTests: true } });
  await writeAt(opted.worktree, rel, 'x\n');
  git(opted.worktree, 'add', '--', rel);
  git(opted.worktree, 'commit', '-q', '-m', 'with tests');
  const osha = git(opted.worktree, 'rev-parse', 'HEAD');
  assert.deepEqual(await commitPathErrors([{ repo: 'primary', sha: osha }], { job: opted.job, git: defaultGit }), []);
});

test('validateResult rejects a test file in a listed commit when tests are not committed', async () => {
  const rel = 'src/app.test.js';
  const f = await fixture({ commitSpec: false, created: { artifactRoot: 'ledger', commitTests: false, testPaths: ['**/*.test.*'] } });
  await writeAt(f.worktree, artifactPaths(f.job).spec, '# Hello design\n');
  await writeAt(f.worktree, rel, 'x\n');
  git(f.worktree, 'add', '--', rel);
  git(f.worktree, 'commit', '-q', '-m', 'with tests');
  const sha = git(f.worktree, 'rev-parse', 'HEAD');
  const v = await f.check(f.goodResult({ evidence: { commits: [sha] } }), { attempt: { purpose: 'author' } });
  assert.deepEqual(v, { ok: false, errors: [`commit includes test files: ${rel}`] });
});

test('a legacy job (no commitTests recorded) still commits tests', async () => {
  const f = await fixture();
  const rel = 'Tests/Editor/FooTests.cs';
  await writeAt(f.worktree, rel, 'x\n');
  git(f.worktree, 'add', '--', rel);
  git(f.worktree, 'commit', '-q', '-m', 'with tests');
  const sha = git(f.worktree, 'rev-parse', 'HEAD');
  assert.equal(f.job.commitTests, true);
  assert.deepEqual(f.job.testPaths, []);
  assert.deepEqual(await commitPathErrors([{ repo: 'primary', sha }], { job: f.job, git: defaultGit }), []);
});

const NO_TESTS = { artifactRoot: 'ledger', commitTests: false, testPaths: defaultConfig().testPaths };
const onBranch = (sha, repo = 'primary') => ` (commit ${sha.slice(0, 7)} in ${repo}, already on the branch)`;

async function ledgerAuthor(created = NO_TESTS) {
  const f = await fixture({ commitSpec: false, created });
  await writeAt(f.worktree, artifactPaths(f.job).spec, '# Hello design\n');
  const author = (commits) => f.check(f.goodResult({ evidence: { commits } }), { attempt: { purpose: 'author' } });
  return { ...f, author };
}

test('an unlisted commit on the branch that adds a test file fails a later result', async () => {
  const f = await ledgerAuthor();
  const testSha = await f.commit('Tests/Editor/FooTests.cs', 'x\n');
  const clean = await f.commit('src/foo.js', 'x\n');
  const v = await f.author([clean]);
  assert.deepEqual(v, { ok: false, errors: [`commit includes test files: Tests/Editor/FooTests.cs${onBranch(testSha)}`] });
});

test('an unlisted commit on the branch that adds superagent files fails a later result', async () => {
  const rel = '.superpowers/superagent/x/artifacts/a.md';
  const f = await fixture();
  const bad = await commitSuperagentFile(f.worktree, rel);
  const clean = await f.commit('src/foo.js', 'x\n');
  const v = await f.check(f.goodResult({ evidence: { commits: [f.specSha, clean] } }));
  assert.deepEqual(v, { ok: false, errors: [`commit includes superagent files: ${rel}${onBranch(bad)}`] });
});

test('a follow-up commit deleting the test does not clear the branch; rewriting the commit does', async () => {
  const f = await ledgerAuthor();
  const rel = 'Tests/Editor/FooTests.cs';
  await writeAt(f.worktree, 'src/foo.js', 'x\n');
  await writeAt(f.worktree, rel, 'x\n');
  git(f.worktree, 'add', '--', 'src/foo.js', rel);
  git(f.worktree, 'commit', '-q', '-m', 'fix with test');
  const mixed = git(f.worktree, 'rev-parse', 'HEAD');
  git(f.worktree, 'rm', '-q', '--cached', '--', rel);
  git(f.worktree, 'commit', '-q', '-m', 'drop test');
  const dropped = git(f.worktree, 'rev-parse', 'HEAD');
  const v = await f.author([dropped]);
  assert.equal(v.ok, false);
  assert.deepEqual(v.errors, [`commit includes test files: ${rel}`, `commit includes test files: ${rel}${onBranch(mixed)}`]);

  git(f.worktree, 'reset', '-q', '--soft', f.baseSha);
  git(f.worktree, 'commit', '-q', '-m', 'fix');
  const rewritten = git(f.worktree, 'rev-parse', 'HEAD');
  const ok = await f.author([rewritten]);
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
});

test('a merge commit is checked against its first parent', async () => {
  const f = await ledgerAuthor();
  const rel = 'Tests/Editor/FooTests.cs';
  const branch = git(f.worktree, 'rev-parse', '--abbrev-ref', 'HEAD');
  git(f.worktree, 'switch', '-q', '-c', 'side');
  await f.commit('src/side.js', 'x\n');
  git(f.worktree, 'switch', '-q', branch);
  await f.commit('src/main.js', 'x\n');
  git(f.worktree, 'merge', '-q', '--no-ff', '--no-commit', 'side');
  await writeAt(f.worktree, rel, 'x\n');
  git(f.worktree, 'add', '--', rel);
  git(f.worktree, 'commit', '-q', '-m', 'merge side');
  const merge = git(f.worktree, 'rev-parse', 'HEAD');
  const clean = await f.commit('src/after.js', 'x\n');
  assert.deepEqual(await f.author([clean]), { ok: false, errors: [`commit includes test files: ${rel}${onBranch(merge)}`] });
  assert.deepEqual(await f.author([merge]), { ok: false, errors: [`commit includes test files: ${rel}`] });
});

test('a legacy job (commitTests absent) passes with tests committed on the branch', async () => {
  const f = await fixture();
  await f.commit('Tests/Editor/FooTests.cs', 'x\n');
  const clean = await f.commit('src/foo.js', 'x\n');
  const v = await f.check(f.goodResult({ evidence: { commits: [f.specSha, clean] } }));
  assert.equal(v.ok, true, JSON.stringify(v.errors));
});

test('a listed offending commit is reported once, before unlisted ones', async () => {
  const f = await ledgerAuthor();
  const first = await f.commit('Tests/Editor/ATests.cs', 'x\n');
  const listed = await f.commit('Tests/Editor/BTests.cs', 'x\n');
  const v = await f.author([listed]);
  assert.deepEqual(v, { ok: false, errors: ['commit includes test files: Tests/Editor/BTests.cs', `commit includes test files: Tests/Editor/ATests.cs${onBranch(first)}`] });
});

// Give feedback: round-aware paths, task parsing, triage schema and the baseline.
async function roundFixture({ tasks = [task('A1')], baseline = {} } = {}) {
  const f = await fixture({ pipeline: MILESTONE_2_PIPELINE, commitSpec: false, created: LEDGER });
  f.job.feedbackRound = 1;
  f.job.feedbackRounds = [{ round: 1, baseline, route: 'subplan' }];
  f.job.tasks = tasks;
  const out = roundOutputPaths(f.job, 1, ['plan', 'tasks']);
  return { ...f, out };
}

test('round review paths', async () => {
  const { job } = await roundFixture();
  const root = ledgerArtifactRoot(JOB_ID);
  const round = reviewPaths(job, { phase: 'plan-review', round: 1, feedbackRound: 2 });
  assert.equal(round.review, `${root}/feedback/round-2/reviews/plan-review-r1.md`);
  assert.equal(round.response, `${root}/feedback/round-2/reviews/plan-review-r1-response.md`);
  assert.equal(round.verify, `${root}/feedback/round-2/reviews/plan-review-verify-r1.md`);
  assert.equal(round.report, null);
  assert.deepEqual(reviewPaths(job, { phase: 'plan-review', round: 1, feedbackRound: 0 }), reviewPaths(job, { phase: 'plan-review', round: 1 }));
  assert.equal(reviewPaths(job, { phase: 'plan-review', round: 1 }).review, `${root}/reviews/plan-review-r1.md`);
  assert.equal(reviewPaths(job, { taskId: 'T1', round: 1, feedbackRound: 2 }).taskReview, `${root}/tasks/T1-review-r1.md`);
});

test('feedback-plan outputs', async () => {
  const { job, out } = await roundFixture();
  const root = ledgerArtifactRoot(JOB_ID);
  const planOutputs = requiredOutputs(job, { phase: phaseOf(job, 'plan'), purpose: 'feedback-plan', feedbackRound: 1 });
  assert.deepEqual(planOutputs, [`${root}/feedback/round-1/outputs/plan.md`, `${root}/feedback/round-1/outputs/tasks.json`]);
  assert.deepEqual(Object.values(out), planOutputs);
  assert.deepEqual(requiredOutputs(job, { phase: phaseOf(job, 'accept'), purpose: 'triage', feedbackRound: 1 }), [`${root}/feedback/round-1/triage.md`]);
});

test('round test outputs are numbered by report ordinal', async () => {
  const f = await roundFixture();
  const root = ledgerArtifactRoot(JOB_ID);
  const testPhase = phaseOf(f.job, 'test');
  assert.deepEqual(requiredOutputs(f.job, { phase: testPhase, purpose: 'test', feedbackRound: 1, reportOrdinal: 2 }), [`${root}/feedback/round-1/tests/testReport-2.md`]);
  assert.deepEqual(requiredOutputs(f.job, { phase: testPhase, purpose: 'test' }), [artifactPaths(f.job).testReport]);
  await writeAt(f.worktree, `${root}/feedback/round-1/tests/testReport-1.md`, '# report 1\n');
  const attempt = { purpose: 'test', round: 1, final: false, task: null, feedbackRound: 1, reportOrdinal: 2 };
  const value = f.goodResult({ phaseId: 'test', artifacts: [], evidence: {} });
  const missing = await f.check(value, { phase: testPhase, expect: { phaseId: 'test' }, attempt });
  assert.equal(missing.ok, false);
  assert.match(missing.errors.join('\n'), /missing output: .*tests\/testReport-2\.md/);
  await writeAt(f.worktree, `${root}/feedback/round-1/tests/testReport-2.md`, '# report 2\n');
  const ok = await f.check(value, { phase: testPhase, expect: { phaseId: 'test' }, attempt });
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
});

test('round review fix revises the round plan', async () => {
  const { job, out } = await roundFixture();
  const review = phaseOf(job, 'plan-review');
  assert.deepEqual(reviseOutputs(job, review, { feedbackRound: 1 }), [out.plan, out.tasks]);
  assert.deepEqual(reviseOutputs(job, review), [artifactPaths(job).plan, artifactPaths(job).tasks]);
});

test('round tasks may depend on earlier tasks', async () => {
  const { job } = await roundFixture();
  const ok = parseTasks(JSON.stringify([task('B1', { dependsOn: ['A1'] })]), job, { existing: [{ id: 'A1' }] });
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  assert.equal(parseTasks(JSON.stringify([task('B1', { dependsOn: ['A1'] })]), job).ok, false);
});

test('round task ids may not collide', async () => {
  const { job } = await roundFixture();
  const bad = parseTasks(JSON.stringify([task('a1')]), job, { existing: [{ id: 'A1' }] });
  assert.equal(bad.ok, false);
  assert.match(bad.errors.join('\n'), /collides with an existing task/);
});

test('round tasks file is checked at fix time', async () => {
  const run = async (tasks) => {
    const f = await roundFixture({ tasks: [task('X')] });
    const paths = reviewPaths(f.job, { phase: 'plan-review', round: 1, feedbackRound: 1 });
    await writeAt(f.worktree, f.out.plan, '# round plan\n');
    await writeAt(f.worktree, f.out.tasks, JSON.stringify(tasks));
    await writeAt(f.worktree, paths.response, '# response\n');
    const value = f.goodResult({ phaseId: 'plan-review', artifacts: [], evidence: {}, findings: [finding('F1', 'major', 'declined: fine as is')] });
    const attempt = { purpose: 'fix', round: 1, final: false, task: null, feedbackRound: 1, reviewFindings: ['F1'] };
    return f.check(value, { phase: phaseOf(f.job, 'plan-review'), expect: { phaseId: 'plan-review' }, attempt });
  };
  const cyclic = await run([task('A', { dependsOn: ['B'] }), task('B', { dependsOn: ['A'] })]);
  assert.equal(cyclic.ok, false);
  assert.match(cyclic.errors.join('\n'), /dependsOn: dependency cycle among "A", "B"/);
  const collides = await run([task('x')]);
  assert.match(collides.errors.join('\n'), /collides with an existing task/);
  const ok = await run([task('N1', { dependsOn: ['X'] })]);
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
});

test('round feedback-plan results check the round tasks file', async () => {
  const f = await roundFixture({ tasks: [task('X')] });
  await writeAt(f.worktree, f.out.plan, '# round plan\n');
  await writeAt(f.worktree, f.out.tasks, JSON.stringify([task('x')]));
  const value = f.goodResult({ phaseId: 'plan', artifacts: [], evidence: {} });
  const attempt = { purpose: 'feedback-plan', round: 1, final: false, task: null, feedbackRound: 1 };
  const v = await f.check(value, { phase: phaseOf(f.job, 'plan'), expect: { phaseId: 'plan' }, attempt });
  assert.equal(v.ok, false);
  assert.match(v.errors.join('\n'), /feedback\/round-1\/outputs\/tasks\.json: .*collides with an existing task/);
});

test('triage result schema', async () => {
  const f = await roundFixture();
  const root = ledgerArtifactRoot(JOB_ID);
  await writeAt(f.worktree, `${root}/feedback/round-1/triage.md`, '# stale triage from a rejected result\n');
  const phase = phaseOf(f.job, 'accept');
  const run = (over) => f.check(f.goodResult({
    phaseId: 'accept', artifacts: [], evidence: {}, route: 'subplan', brief: 'Do the thing.', requirementChanges: [], ...over,
  }), { phase, expect: { phaseId: 'accept' }, attempt: { purpose: 'triage', round: 1, final: false, task: null, feedbackRound: 1 } });
  const errorsOf = async (over) => {
    const v = await run(over);
    assert.equal(v.ok, false, JSON.stringify(over));
    return v.errors.join('\n');
  };
  assert.match(await errorsOf({ brief: undefined }), /brief must be a non-empty string/);
  assert.match(await errorsOf({ brief: '  ' }), /brief must be a non-empty string/);
  assert.match(await errorsOf({ route: 'later' }), /route must be one of fix\|subplan\|separate/);
  assert.match(await errorsOf({ route: 'fix' }), /task must be an object/);
  assert.match(await errorsOf({ route: 'fix', task: { repos: ['primary'], acceptance: 'x', verify: '' } }), /task\.title must be a non-empty string/);
  assert.match(await errorsOf({ route: 'separate', idea: 'x'.repeat(4001) }), /idea must be 1-4000 characters/);
  assert.match(await errorsOf({ route: 'separate' }), /idea must be 1-4000 characters/);
  assert.match(await errorsOf({ requirementChanges: 'x' }), /requirementChanges must be an array of strings/);
  assert.match(await errorsOf({ requirementChanges: [1] }), /requirementChanges must be an array of strings/);
  assert.match(await errorsOf({ route: 'separate', idea: 'A new job.', requirementChanges: ['GET /bye says goodbye'] }), /requirementChanges must be empty for route separate/);
  assert.match(await errorsOf({ summary: 'x'.repeat(4001) }), /summary must be at most 4000 characters/);
  const good = await run({});
  assert.equal(good.ok, true, JSON.stringify(good.errors));
  const fix = await run({ route: 'fix', task: { title: 'Fix it', repos: ['primary'], acceptance: 'It works.', verify: '' } });
  assert.equal(fix.ok, true, JSON.stringify(fix.errors));
  const separate = await run({ route: 'separate', idea: 'x'.repeat(4000) });
  assert.equal(separate.ok, true, JSON.stringify(separate.errors));
  const long = await run({ summary: 'x'.repeat(4000) });
  assert.equal(long.ok, true, JSON.stringify(long.errors));
});

test('a blocked triage needs no decision fields', async () => {
  const f = await roundFixture();
  const v = await f.check(f.goodResult({ phaseId: 'accept', status: 'blocked', question: 'Which screen?', artifacts: [], evidence: {} }), {
    phase: phaseOf(f.job, 'accept'), expect: { phaseId: 'accept' }, attempt: { purpose: 'triage', round: 1, final: false, task: null, feedbackRound: 1 },
  });
  assert.equal(v.ok, true, JSON.stringify(v.errors));
});

test('baseline refuses a changed original', async () => {
  const f = await roundFixture();
  const root = ledgerArtifactRoot(JOB_ID);
  const planRel = artifactPaths(f.job).plan;
  const key = planRel.slice(root.length + 1);
  const gone = 'reviews/spec-review-r1.md';
  await writeAt(f.worktree, planRel, '# plan\n');
  await writeAt(f.worktree, `${root}/${gone}`, '# review\n');
  f.job.feedbackRounds[0].baseline = { [key]: sha256('# plan\n'), [gone]: sha256('# review\n') };
  assert.deepEqual(await baselineErrors(f.job, 1), []);
  await writeAt(f.worktree, planRel, '# plan edited\n');
  await fs.rm(path.join(f.worktree, ...`${root}/${gone}`.split('/')));
  assert.deepEqual(await baselineErrors(f.job, 1), [
    `changed since feedback was given: ${planRel} (the user's Retry restores the original)`,
    `missing since feedback was given: ${root}/${gone} (the user's Retry restores the original)`,
  ]);

  const testPhase = phaseOf(f.job, 'test');
  const attempt = { purpose: 'test', round: 1, final: false, task: null, feedbackRound: 1, reportOrdinal: 1 };
  await writeAt(f.worktree, `${root}/feedback/round-1/tests/testReport-1.md`, '# report\n');
  for (const status of ['done', 'failed']) {
    const value = f.goodResult({ phaseId: 'test', status, artifacts: [], evidence: {}, findings: [{ id: 'F1', severity: 'major', text: 'Broken.' }] });
    const v = await f.check(value, { phase: testPhase, expect: { phaseId: 'test' }, attempt });
    assert.equal(v.ok, false, status);
    assert.ok(v.errors.includes(`changed since feedback was given: ${planRel} (the user's Retry restores the original)`), status);
  }
  await writeAt(f.worktree, planRel, '# plan\n');
  await writeAt(f.worktree, `${root}/${gone}`, '# review\n');
  const ok = await f.check(f.goodResult({ phaseId: 'test', artifacts: [], evidence: {} }), { phase: testPhase, expect: { phaseId: 'test' }, attempt });
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
});

test('results and feedback load in either import order', () => {
  for (const [first, second] of [['results', 'feedback'], ['feedback', 'results']]) {
    const script = `await import('./src/superagent/${first}.js'); await import('./src/superagent/${second}.js'); console.log('ok');`;
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: path.resolve(import.meta.dirname, '..'), encoding: 'utf8' });
    assert.equal(out.trim(), 'ok', `${first} first`);
  }
});

test('parseTasks reserves checkpoint task ids', () => {
  for (const id of ['C-12', 'c-7', 'C-12-2', 'c-3-10']) {
    const parsed = parseTasks(JSON.stringify([task(id)]), libJob());
    assert.equal(parsed.ok, false, id);
    assert.match(parsed.errors.join('\n'), /tasks\[0\]\.id: .*reserved for checkpoint feedback tasks \(C-<n>\)/, id);
  }
  for (const id of ['C-', 'C-x', 'C1', 'C-1-', 'CC-1']) assert.equal(parseTasks(JSON.stringify([task(id)]), libJob()).ok, true, id);
});

const LIVE_PIPELINE = defaultConfig().pipeline.map((p) => (p.kind === 'brainstorm' ? { ...p, live: 'creative' } : p));
const SEMI = { mode: 'semi-automatic' };

test('a live attempt may not publish a question', async () => {
  const f = await fixture();
  const blocked = (question) => f.goodResult({ status: 'blocked', question, artifacts: [], evidence: {} });
  const asked = await f.check(blocked('Which database?'), { attempt: { purpose: 'author', liveChat: true } });
  assert.equal(asked.ok, false);
  assert.deepEqual(asked.errors, ['ask the user in the chat instead of publishing a question']);
  const gaveUp = await f.check(blocked(null), { attempt: { purpose: 'author', liveChat: true } });
  assert.equal(gaveUp.ok, true, JSON.stringify(gaveUp.errors));
  assert.deepEqual([outcomeForResult(gaveUp.result).outcome, outcomeForResult(gaveUp.result).reason], ['failed', 'blocked']);
  const unattended = await f.check(blocked('Which database?'), { attempt: { purpose: 'author', liveChat: false } });
  assert.equal(unattended.ok, true, JSON.stringify(unattended.errors));
  assert.equal(outcomeForResult(unattended.result).outcome, 'question');
});

test('a live brainstorm may block without a question but not ask questions', async () => {
  const f = await brainstormFixture(LIVE_PIPELINE, SEMI);
  const live = { purpose: 'ask', final: true, askedIds: [], liveChat: true };
  const gaveUp = await f.check(f.result({ status: 'blocked' }), f.as(live));
  assert.equal(gaveUp.ok, true, JSON.stringify(gaveUp.errors));
  assert.equal(outcomeForResult(gaveUp.result).reason, 'blocked');
  const asked = await f.check(f.result({ status: 'blocked', question: 'Which database?' }), f.as(live));
  assert.deepEqual(asked.errors, ['ask the user in the chat instead of publishing a question']);
  const batch = await f.check(f.result({ questions: [{ id: 'Q1', text: 'Who uses it?' }] }), f.as(live));
  assert.equal(batch.ok, false);
  assert.deepEqual(batch.errors, ['a live brainstorm writes the brief with the user, not questions']);
  const unattended = await f.check(f.result({ status: 'blocked' }), f.as({ ...live, liveChat: false }));
  assert.deepEqual(unattended.errors, ['the brainstormer asks through questions, not a blocked result']);
});

test('a live brief needs no headings, nor the spec after a live brainstorm', async () => {
  const f = await brainstormFixture(LIVE_PIPELINE, SEMI);
  const sha = await f.commit(f.brief, '# Brief\n\nBuild hello, as agreed with the user.\n', 'brief');
  const brief = f.result({ questions: [], artifacts: [f.brief], evidence: { commits: [sha] } });
  const live = await f.check(brief, f.as({ purpose: 'ask', final: true, askedIds: [], liveChat: true }));
  assert.equal(live.ok, true, JSON.stringify(live.errors));
  const unattended = await f.check(brief, f.as({ purpose: 'ask', final: true, askedIds: [] }));
  assert.deepEqual(unattended.errors, ['brief is missing the heading "## Assumptions made for you"', 'brief is missing the heading "## Your answers"']);

  const specContent = '# Design\n';
  const afterLive = await fixture({ specContent, pipeline: LIVE_PIPELINE, created: SEMI });
  const spec = await afterLive.check(afterLive.goodResult(), { attempt: { purpose: 'author' } });
  assert.equal(spec.ok, true, JSON.stringify(spec.errors));
  const automatic = await fixture({ specContent, pipeline: LIVE_PIPELINE });
  const headed = await automatic.check(automatic.goodResult(), { attempt: { purpose: 'author' } });
  assert.equal(headed.ok, false);
  assert.deepEqual(headed.errors, ['spec is missing the heading "## Assumptions made for you"', 'spec is missing the heading "## Your answers"']);
});

test('an unchanged checkpoint revise needs unchanged', async () => {
  const specContent = '# Hello design\n';
  const f = await fixture({ specContent });
  const revise = (spec = sha256(specContent)) => ({ attempt: { purpose: 'author', checkpointRound: 1, checkpointBaseline: { spec } } });
  const same = await f.check(f.goodResult(), revise());
  assert.equal(same.ok, false);
  assert.deepEqual(same.errors, ['you were given checkpoint feedback but no output changed: change it, or set unchanged to say why not']);

  const reason = 'Section 2 already covers the feedback.';
  const kept = await f.check(f.goodResult({ unchanged: reason }), revise());
  assert.equal(kept.ok, true, JSON.stringify(kept.errors));
  assert.deepEqual(outcomeForResult(kept.result), { outcome: 'done', unchanged: reason });

  const changed = await f.check(f.goodResult(), revise(sha256('# Older design\n')));
  assert.equal(changed.ok, true, JSON.stringify(changed.errors));
  assert.equal('unchanged' in outcomeForResult(changed.result), false);
  const noBaseline = await f.check(f.goodResult(), { attempt: { purpose: 'author', checkpointRound: 1, checkpointBaseline: null } });
  assert.equal(noBaseline.ok, true, JSON.stringify(noBaseline.errors));

  for (const bad of ['', '   ', 'x'.repeat(1001), 7]) {
    const v = await f.check(f.goodResult({ unchanged: bad }), { attempt: { purpose: 'author' } });
    assert.equal(v.ok, false, JSON.stringify(bad));
    assert.deepEqual(v.errors, ['unchanged must be 1-1000 characters'], JSON.stringify(bad));
  }
  assert.equal((await f.check(f.goodResult({ unchanged: 'x'.repeat(1000) }), revise())).ok, true);
});

test('reviewPaths adds the checkpoint round', () => {
  const job = m2Job();
  const c1 = reviewPaths(job, { phase: 'spec-review', round: 1, taskId: 'T1', checkpointRound: 1 });
  const c0 = reviewPaths(job, { phase: 'spec-review', round: 1, taskId: 'T1' });
  assert.equal(c1.review, `${JOBS}/reviews/spec-review-c1-r1.md`);
  assert.equal(c1.response, `${JOBS}/reviews/spec-review-c1-r1-response.md`);
  assert.equal(c1.verify, `${JOBS}/reviews/spec-review-c1-verify-r1.md`);
  assert.equal(reviewPaths(job, { phase: 'spec-review', checkpointRound: 1 }).verify, `${JOBS}/reviews/spec-review-c1-verify.md`);
  assert.equal(reviewPaths(job, { phase: 'spec-review', round: 2, checkpointRound: 3 }).review, `${JOBS}/reviews/spec-review-c3-r2.md`);
  for (const key of ['report', 'taskReview', 'taskVerify']) assert.equal(c1[key], c0[key], key);
  assert.deepEqual(reviewPaths(job, { phase: 'spec-review', round: 1, taskId: 'T1', checkpointRound: 0 }), c0);
});

test('required outputs of a checkpoint-round review name that round\'s file', async () => {
  const job = m2Job();
  const review = phaseOf(job, 'spec-review');
  assert.deepEqual(requiredOutputs(job, { phase: review, purpose: 'review', round: 1, checkpointRound: 1 }), [`${JOBS}/reviews/spec-review-c1-r1.md`]);
  assert.deepEqual(requiredOutputs(job, { phase: review, purpose: 'fix', round: 1, checkpointRound: 1 }), [`${JOBS}/reviews/spec-review-c1-r1-response.md`]);
  assert.deepEqual(requiredOutputs(job, { phase: review, purpose: 'verify', checkpointRound: 1 }), [`${JOBS}/reviews/spec-review-c1-verify.md`]);
  assert.deepEqual(requiredOutputs(job, { phase: phaseOf(job, 'implement'), purpose: 'task-review', round: 1, task: 'T1', checkpointRound: 1 }), [`${JOBS}/tasks/T1-review-r1.md`]);

  const f = await reviewFixture();
  const c1 = reviewPaths(f.job, { phase: 'spec-review', round: 1, checkpointRound: 1 }).review;
  const old = await f.commit(f.paths.review);
  const attempt = f.as({ purpose: 'review', checkpointRound: 1 });
  const stale = await f.check(f.result(f.paths.review, old, { verdict: 'approve', findings: [] }), attempt);
  assert.equal(stale.ok, false);
  assert.ok(stale.errors.includes(`missing output: ${c1}`), JSON.stringify(stale.errors));
  const sha = await f.commit(c1);
  const fresh = await f.check(f.result(c1, sha, { verdict: 'approve', findings: [] }), attempt);
  assert.equal(fresh.ok, true, JSON.stringify(fresh.errors));
});
