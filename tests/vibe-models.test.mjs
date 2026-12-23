import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  vibeConfigOptionsToModels,
  listVibeModels,
  clearVibeModelsCache,
} from '../src/vibe-models.js';

function createMockAcpConnection({ onRequest } = {}) {
  const proc = new EventEmitter();
  const requests = [];
  const rejectedErrors = [];
  let notificationHandler = null;

  const client = {
    async request(method, params, opts) {
      requests.push({ method, params, opts });
      if (onRequest) return onRequest(method, params, { emitNotification, proc, client });
      return {};
    },
    onNotification(fn) {
      notificationHandler = fn;
    },
    rejectAll(err) {
      rejectedErrors.push(err);
    },
  };

  function emitNotification(method, params) {
    notificationHandler?.(method, params);
  }

  return { proc, client, requests, rejectedErrors, emitNotification };
}

const MODEL_CONFIG_OPTIONS = [
  { id: 'mode', category: 'mode', currentValue: 'accept-edits', options: [] },
  {
    id: 'model',
    category: 'model',
    currentValue: 'mistral-large-latest',
    options: [
      {
        value: 'mistral-large-latest',
        name: 'Mistral Large',
        description: 'Flagship model',
        _meta: { thinking_levels: ['low', 'medium', 'high'] },
      },
      {
        value: 'devstral-latest',
        name: 'Devstral',
        description: '',
        _meta: { thinking_levels: ['off', 'low', 'high', 'max'] },
      },
      { value: 'ministral-8b', name: '', description: null },
      { value: '', name: 'Empty value - filtered' },
      null,
    ],
  },
  { id: 'thinking', category: 'thought_level', currentValue: 'high', options: [] },
];

test('vibeConfigOptionsToModels maps configOptions model options to catalog rows', () => {
  assert.deepEqual(vibeConfigOptionsToModels(MODEL_CONFIG_OPTIONS), [
    {
      value: 'mistral-large-latest',
      displayName: 'Mistral Large',
      description: 'Flagship model',
      resolvedModel: 'mistral-large-latest',
      supportedEfforts: ['low', 'medium', 'high'],
    },
    {
      value: 'devstral-latest',
      displayName: 'Devstral',
      description: '',
      resolvedModel: 'devstral-latest',
      supportedEfforts: ['off', 'low', 'high', 'max'],
    },
    {
      value: 'ministral-8b',
      displayName: 'ministral-8b',
      description: '',
      resolvedModel: 'ministral-8b',
      supportedEfforts: null,
    },
  ]);

  // Defensive: missing/odd shapes yield [].
  assert.deepEqual(vibeConfigOptionsToModels(null), []);
  assert.deepEqual(vibeConfigOptionsToModels([]), []);
  assert.deepEqual(vibeConfigOptionsToModels([{ id: 'mode', options: [] }]), []);
  assert.deepEqual(vibeConfigOptionsToModels([{ id: 'model', options: 'nope' }]), []);
  // Non-string thinking levels are filtered out.
  assert.deepEqual(
    vibeConfigOptionsToModels([{
      id: 'model',
      options: [{ value: 'm', _meta: { thinking_levels: ['high', 5, null, 'low'] } }],
    }]),
    [{
      value: 'm',
      displayName: 'm',
      description: '',
      resolvedModel: 'm',
      supportedEfforts: ['high', 'low'],
    }],
  );
});

test('listVibeModels spawns a short-lived ACP, reads session/new configOptions, closes and kills', async () => {
  clearVibeModelsCache();
  const killed = [];
  const conn = createMockAcpConnection({
    onRequest: async (method, params) => {
      if (method === 'initialize') {
        assert.equal(params.clientInfo.name, 'prompt-cockpit');
        return { protocolVersion: 1 };
      }
      if (method === 'session/new') {
        assert.deepEqual(params.mcpServers, []);
        assert.equal(typeof params.cwd, 'string');
        return { sessionId: 'tmp-session', configOptions: MODEL_CONFIG_OPTIONS };
      }
      if (method === 'session/close') {
        assert.deepEqual(params, { sessionId: 'tmp-session' });
        return {};
      }
      return {};
    },
  });

  const models = await listVibeModels({
    connectImpl: () => conn,
    killImpl: (proc) => killed.push(proc),
    cwd: '/tmp/vibe-models-cwd',
    cacheMs: 0,
  });

  assert.equal(models.length, 3);
  assert.equal(models[0].value, 'mistral-large-latest');
  assert.deepEqual(models[0].supportedEfforts, ['low', 'medium', 'high']);
  assert.deepEqual(conn.requests.map((r) => r.method), ['initialize', 'session/new', 'session/close']);
  assert.deepEqual(killed, [conn.proc]);
  assert.equal(conn.rejectedErrors.length, 1);
});

test('listVibeModels returns [] on failure and still kills the process', async () => {
  clearVibeModelsCache();
  const killed = [];
  const conn = createMockAcpConnection({
    onRequest: async (method) => {
      if (method === 'session/new') throw new Error('boom');
      return {};
    },
  });
  const models = await listVibeModels({
    connectImpl: () => conn,
    killImpl: (proc) => killed.push(proc),
    cwd: '/tmp/vibe-models-fail',
    cacheMs: 0,
  });
  assert.deepEqual(models, []);
  assert.deepEqual(killed, [conn.proc]);
});

test('listVibeModels caches per cwd for cacheMs and cacheMs: 0 bypasses the cache', async () => {
  clearVibeModelsCache();
  let connects = 0;
  const makeConn = () => {
    connects += 1;
    return createMockAcpConnection({
      onRequest: async (method) => {
        if (method === 'session/new') {
          return { sessionId: 'tmp', configOptions: MODEL_CONFIG_OPTIONS };
        }
        return {};
      },
    });
  };

  // First call populates the cache; second call within cacheMs does not respawn.
  const first = await listVibeModels({ connectImpl: makeConn, killImpl: () => {}, cwd: '/tmp/cache-a', cacheMs: 60_000 });
  assert.equal(first.length, 3);
  assert.equal(connects, 1);
  const second = await listVibeModels({ connectImpl: makeConn, killImpl: () => {}, cwd: '/tmp/cache-a', cacheMs: 60_000 });
  assert.equal(connects, 1);
  assert.deepEqual(second, first);
  // Cached rows are copies: mutating them does not poison the cache.
  second[0].value = 'mutated';
  const third = await listVibeModels({ connectImpl: makeConn, killImpl: () => {}, cwd: '/tmp/cache-a', cacheMs: 60_000 });
  assert.equal(third[0].value, 'mistral-large-latest');

  // A different cwd has its own cache entry.
  await listVibeModels({ connectImpl: makeConn, killImpl: () => {}, cwd: '/tmp/cache-b', cacheMs: 60_000 });
  assert.equal(connects, 2);

  // Expired entries respawn.
  let now = 1_000_000;
  const nowImpl = () => now;
  await listVibeModels({ connectImpl: makeConn, killImpl: () => {}, cwd: '/tmp/cache-c', cacheMs: 60_000, nowImpl });
  assert.equal(connects, 3);
  now += 61_000;
  await listVibeModels({ connectImpl: makeConn, killImpl: () => {}, cwd: '/tmp/cache-c', cacheMs: 60_000, nowImpl });
  assert.equal(connects, 4);

  // cacheMs: 0 always respawns.
  await listVibeModels({ connectImpl: makeConn, killImpl: () => {}, cwd: '/tmp/cache-c', cacheMs: 0, nowImpl });
  assert.equal(connects, 5);

  // Failures are not cached.
  const failConn = () => createMockAcpConnection({
    onRequest: async (method) => {
      if (method === 'session/new') throw new Error('boom');
      return {};
    },
  });
  assert.deepEqual(await listVibeModels({ connectImpl: failConn, killImpl: () => {}, cwd: '/tmp/cache-d', cacheMs: 60_000 }), []);
  assert.deepEqual(await listVibeModels({ connectImpl: failConn, killImpl: () => {}, cwd: '/tmp/cache-d', cacheMs: 60_000 }), []);

  clearVibeModelsCache();
  await listVibeModels({ connectImpl: makeConn, killImpl: () => {}, cwd: '/tmp/cache-a', cacheMs: 60_000 });
  assert.equal(connects, 6);
});
