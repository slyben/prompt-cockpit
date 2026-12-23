// Which tests a change needs. scripts/test.mjs is the command line around this.
// Everything here is pure: the caller passes the test files and their text.

// Real git repos and whole supervised jobs, seconds per file. `npm test` leaves
// these out; `npm run test:slow` and `npm run test:all` run them.
export const SLOW = [
  'superagent', 'superagent-part2', 'superagent-part3', 'superagent-part4', 'superagent-part5', 'superagent-part6',
  'superagent-pipeline', 'superagent-pipeline-part2', 'superagent-pipeline-part3',
  'superagent-results', 'superagent-results-part2', 'superagent-runner',
  'superagent-inplace', 'superagent-merge', 'superagent-worktree', 'superagent-stop-provisioning',
].map((name) => `tests/${name}.test.mjs`);

const named = (...names) => {
  const files = new Set(names.map((name) => `tests/${name}.test.mjs`));
  return (file) => files.has(file);
};
const provider = (id) => (file) => file.startsWith(`tests/${id}`) || named('provider-guards', 'provider-registry')(file);

// First match wins. `tests` picks files by path or text; a changed file that is
// in no group gets the whole quick suite, so forgetting one here costs time, not
// coverage. Tests that name the changed file are always added on top.
export const GROUPS = [
  { name: 'docs', source: /\.md$|^LICENSE$|^\.gitignore$/, exclude: /^prompts\//, tests: () => false },
  {
    name: 'pricing',
    source: /^src\/(pricing\w*\.json|usage\.js)$/,
    tests: named('usage', 'global-stats', 'antigravity', 'codex-session', 'superagent-transcripts', 'frontend-criticals', 'autopilot-format', 'autopilot-log'),
  },
  { name: 'thinking rules', source: /^src\/thinking-rules\.js$/, tests: named('thinking-rules') },
  { name: 'grok', source: /^src\/grok-/, tests: provider('grok') },
  { name: 'codex', source: /^src\/codex-/, tests: provider('codex') },
  { name: 'antigravity', source: /^src\/antigravity-/, tests: provider('antigravity') },
  { name: 'vibe', source: /^src\/vibe-/, tests: provider('vibe') },
  { name: 'auto-pilot', source: /^src\/(routes\/)?autopilot/, tests: (file) => file.startsWith('tests/autopilot') || named('shutdown')(file) },
  {
    name: 'superagent',
    source: /^(src\/superagent|src\/routes\/superagent|prompts\/superagent\/|workflows\/)/,
    tests: (file) => file.startsWith('tests/superagent') || named('watch-only')(file),
  },
  { name: 'frontend', source: /^public\//, tests: (file, text) => text.includes('public/') },
];

const isTest = (file) => /^tests\/[^/]+\.test\.mjs$/.test(file);

// changed: repo-relative paths with forward slashes. tests: Map of test path to
// its text. Returns the files to run, one line per changed file saying why, and
// the slow files that name a changed file but were not picked.
export function selectTests(changed, tests) {
  const files = [...tests.keys()];
  const quick = files.filter((file) => !SLOW.includes(file));
  const picked = new Set();
  const reasons = [];
  const skippedSlow = new Set();
  for (const source of changed) {
    if (isTest(source)) {
      if (tests.has(source)) picked.add(source);
      reasons.push(`${source}: ${tests.has(source) ? 'itself' : 'deleted'}`);
      continue;
    }
    const inTests = source.startsWith('tests/');
    const group = GROUPS.find((g) => g.source.test(source) && !g.exclude?.test(source));
    const naming = files.filter((file) => tests.get(file).includes(inTests ? source.split('/').pop() : source));
    if (group) {
      const chosen = files.filter((file) => group.tests(file, tests.get(file)));
      // A doc is never code under test, even when a test's comment names it.
      for (const file of group.name === 'docs' ? [] : [...chosen, ...naming]) picked.add(file);
      reasons.push(`${source}: ${group.name}`);
    } else if (inTests && naming.length > 0) {
      for (const file of naming) picked.add(file);
      reasons.push(`${source}: tests that use it`);
    } else {
      for (const file of quick) picked.add(file);
      for (const file of naming) if (SLOW.includes(file)) skippedSlow.add(file);
      if (/^package(-lock)?\.json$/.test(source)) for (const file of SLOW) skippedSlow.add(file);
      reasons.push(`${source}: in no group, whole quick suite`);
    }
  }
  return {
    files: files.filter((file) => picked.has(file)),
    reasons,
    skippedSlow: [...skippedSlow].filter((file) => !picked.has(file)),
  };
}
