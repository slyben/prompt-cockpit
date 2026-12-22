import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GROUPS, SLOW, selectTests } from './groups.mjs';

const dir = path.dirname(fileURLToPath(import.meta.url));
const tests = new Map(readdirSync(dir).filter((name) => name.endsWith('.test.mjs')).sort()
  .map((name) => [`tests/${name}`, readFileSync(path.join(dir, name), 'utf8')]));
const quickCount = tests.size - SLOW.length;
const pick = (...changed) => selectTests(changed, tests);

test('every slow file exists, and every group except docs picks something', () => {
  assert.deepEqual(SLOW.filter((file) => !tests.has(file)), []);
  for (const group of GROUPS.filter((g) => g.name !== 'docs')) {
    assert.ok([...tests].some(([file, text]) => group.tests(file, text)), group.name);
  }
});

test('a price change runs a handful of quick files', () => {
  const { files, skippedSlow } = pick('src/pricing.json', 'src/pricing_codex.json');
  assert.ok(files.includes('tests/usage.test.mjs'));
  assert.ok(files.length <= 10, `${files.length} files`);
  assert.deepEqual(files.filter((file) => SLOW.includes(file)), []);
  assert.deepEqual(skippedSlow, []);
});

test('superagent sources, prompts and workflows run the slow files too', () => {
  for (const source of ['src/superagent/merge.js', 'prompts/superagent/planner.md', 'workflows/feature.json']) {
    const { files } = pick(source);
    assert.deepEqual(SLOW.filter((file) => !files.includes(file)), [], source);
  }
});

test('a file in no group runs the quick suite and names the slow files left out', () => {
  const shared = pick('src/session-registry.js');
  assert.equal(shared.files.length, quickCount);
  assert.ok(shared.skippedSlow.includes('tests/superagent-runner.test.mjs'));
  assert.equal(pick('package.json').skippedSlow.length, SLOW.length);
  assert.equal(pick('src/brand-new.js').files.length, quickCount);
});

test('a changed test runs itself, a helper runs the tests that use it, a doc runs nothing', () => {
  assert.deepEqual(pick('tests/usage.test.mjs').files, ['tests/usage.test.mjs']);
  assert.deepEqual(pick('tests/gone.test.mjs').files, []);
  assert.ok(pick('tests/superagent-helpers.mjs').files.includes('tests/superagent-merge.test.mjs'));
  assert.deepEqual(pick('README.md', 'CLAUDE.md').files, []);
});
