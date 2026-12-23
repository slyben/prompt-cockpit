import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MODEL_POWER_RANKING, sortModelsByPower } from '../public/model-power-ranking.js';

const vibeModels = [
  { value: 'mistral-large-4', label: 'Mistral Large 4' },
  { value: 'mistral-5-nano', label: 'Mistral 5 Nano (Preview)' },
  { value: 'glm-5.3', label: 'GLM 5.3' },
  { value: 'mistral-5-flash', label: 'Mistral 5 Flash (Preview)' },
  { value: 'deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash' },
];

test('vibe: most powerful model first, per the curated benchmark order', () => {
  const sorted = sortModelsByPower('vibe', vibeModels);
  assert.deepEqual(sorted.map((m) => m.value), [
    'deepseek-v4.1-flash',
    'mistral-5-flash',
    'glm-5.3',
    'mistral-5-nano',
    'mistral-large-4',
  ]);
});

test('empty-value entries stay pinned at the top in original order', () => {
  const sorted = sortModelsByPower('grok', [
    { value: '', label: 'Default model' },
    { value: 'grok-4.5', label: 'Grok 4.5' },
    { value: 'grok-4.7', label: 'Grok 4.7' },
    { value: 'grok-build', label: 'Grok Build' },
    { value: 'grok-4.6', label: 'Grok 4.6' },
  ]);
  assert.deepEqual(sorted.map((m) => m.value), [
    '',
    'grok-4.7',
    'grok-4.6',
    'grok-4.5',
    'grok-build',
  ]);
});

test('longest matching pattern wins: variants rank by their full version', () => {
  const sorted = sortModelsByPower('codex', [
    { value: 'gpt-6', label: 'GPT 6' },
    { value: 'gpt-6.3-astra', label: 'GPT 6.3 Astra' },
    { value: 'gpt-5.4-mini', label: 'GPT 5.4 Mini' },
    { value: 'gpt-5.4', label: 'GPT 5.4' },
    { value: 'codex-mini-latest', label: 'Codex Mini' },
  ]);
  assert.deepEqual(sorted.map((m) => m.value), [
    'gpt-6.3-astra',
    'gpt-6',
    'gpt-5.4-mini',
    'gpt-5.4',
    'codex-mini-latest',
  ]);
});

test('unmatched models keep their original relative order at the end', () => {
  const sorted = sortModelsByPower('vibe', [
    { value: 'brand-new-model', label: 'Brand New' },
    ...vibeModels,
    { value: 'another-unknown', label: 'Another' },
  ]);
  assert.deepEqual(sorted.map((m) => m.value), [
    'deepseek-v4.1-flash',
    'mistral-5-flash',
    'glm-5.3',
    'mistral-5-nano',
    'mistral-large-4',
    'brand-new-model',
    'another-unknown',
  ]);
});

test('models sharing a rank keep their original relative order (stable)', () => {
  const sorted = sortModelsByPower('claude', [
    { value: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
    { value: 'claude-opus-4-6', label: 'Opus 4.6' },
    { value: 'claude-opus-5-5', label: 'Opus 5.5' },
    { value: 'claude-haiku-5-5', label: 'Haiku 5.5' },
  ]);
  assert.deepEqual(sorted.map((m) => m.value), [
    'claude-opus-4-6',
    'claude-opus-5-5',
    'claude-sonnet-5-5',
    'claude-haiku-5-5',
  ]);
});

test('unknown provider or empty list returns an unchanged copy', () => {
  const items = [{ value: 'a', label: 'A' }];
  const sorted = sortModelsByPower('unknown-provider', items);
  assert.deepEqual(sorted, items);
  assert.notEqual(sorted, items);
  assert.deepEqual(sortModelsByPower('vibe', null), []);
  assert.deepEqual(sortModelsByPower('vibe', []), []);
});

test('matching works on displayName when the value is opaque', () => {
  const sorted = sortModelsByPower('vibe', [
    { value: 'm', label: '' },
    { value: 'n', label: 'DeepSeek V4.1 Flash' },
  ]);
  assert.deepEqual(sorted.map((m) => m.value), ['n', 'm']);
});

test('every seeded provider has a non-empty ranking', () => {
  for (const provider of ['vibe', 'claude', 'grok', 'codex', 'antigravity']) {
    assert.ok(MODEL_POWER_RANKING[provider].length > 0, provider);
  }
});
