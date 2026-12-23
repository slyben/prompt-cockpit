import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  listVibeSessions,
  fetchVibeSessionHistory,
  listVibeSessionSummariesFromDisk,
} from '../src/vibe-history.js';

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

test('listVibeSessions initializes ACP, maps/sorts sessions, and always kills the process', async () => {
  const killed = [];
  const conn = createMockAcpConnection({
    onRequest: async (method, params) => {
      if (method === 'initialize') {
        assert.equal(params.clientInfo.name, 'prompt-cockpit');
        assert.equal(typeof params.clientInfo.version, 'string');
        return { protocolVersion: 1 };
      }
      if (method === 'session/list') {
        assert.deepEqual(params, {});
        return {
          sessions: [
            { sessionId: 's-old', cwd: '/repo/old', title: '  Old Session  ', updatedAt: '2026-01-01T10:00:00.000Z' },
            { sessionId: 's-new', cwd: '/repo/new', title: '', updatedAt: '2026-01-02T10:00:00.000Z' },
            { sessionId: 's-bad-date', cwd: '/repo/x', title: 'X', updatedAt: 'not-a-date' },
            { sessionId: '', cwd: '/ignored' },
            null,
          ],
        };
      }
      return {};
    },
  });

  const sessions = await listVibeSessions({
    connectImpl: () => conn,
    killImpl: (proc) => killed.push(proc),
    cwd: '/tmp/vibe-cwd',
  });

  assert.equal(conn.requests[0].method, 'initialize');
  assert.equal(conn.requests[1].method, 'session/list');
  assert.deepEqual(sessions, [
    {
      sessionId: 's-new',
      cwd: '/repo/new',
      label: 's-new',
      mtimeMs: Date.parse('2026-01-02T10:00:00.000Z'),
      provider: 'vibe',
    },
    {
      sessionId: 's-old',
      cwd: '/repo/old',
      label: 'Old Session',
      mtimeMs: Date.parse('2026-01-01T10:00:00.000Z'),
      provider: 'vibe',
    },
    {
      sessionId: 's-bad-date',
      cwd: '/repo/x',
      label: 'X',
      mtimeMs: 0,
      provider: 'vibe',
    },
  ]);
  assert.deepEqual(killed, [conn.proc]);
  assert.equal(conn.rejectedErrors.length, 1);

  // Failure in initialize/session/list degrades cleanly to [] and still kills.
  const failKilled = [];
  const failingConn = createMockAcpConnection({
    onRequest: async (method) => {
      if (method === 'initialize') throw new Error('boom');
      return {};
    },
  });
  const empty = await listVibeSessions({
    connectImpl: () => failingConn,
    killImpl: (proc) => failKilled.push(proc),
  });
  assert.deepEqual(empty, []);
  assert.deepEqual(failKilled, [failingConn.proc]);

  // Non-array sessions payload also degrades to [].
  const weirdConn = createMockAcpConnection({
    onRequest: async (method) => (method === 'session/list' ? { sessions: 'nope' } : {}),
  });
  assert.deepEqual(await listVibeSessions({ connectImpl: () => weirdConn, killImpl: () => {} }), []);
});

test('fetchVibeSessionHistory short-circuits empty id, replays updates, and reads model from configOptions', async () => {
  let connectCalled = false;
  assert.deepEqual(
    await fetchVibeSessionHistory('', '/repo', { connectImpl: () => { connectCalled = true; } }),
    [],
  );
  assert.equal(connectCalled, false);

  const killed = [];
  const conn = createMockAcpConnection({
    onRequest: async (method, params, { emitNotification }) => {
      if (method === 'initialize') return { protocolVersion: 1 };
      if (method === 'session/load') {
        assert.equal(params.sessionId, 'vibe-123');
        assert.equal(params.cwd, '/repo');
        assert.deepEqual(params.mcpServers, []);
        emitNotification('other/event', {});
        emitNotification('session/update', {
          update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Hi there' } },
        });
        emitNotification('session/update', {
          update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking...' } },
        });
        emitNotification('session/update', {
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello ' } },
        });
        emitNotification('session/update', {
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'world!' } },
        });
        // session/load results carry no sessionId and no models list.
        return {
          configOptions: [
            { id: 'mode', currentValue: 'accept-edits' },
            { id: 'model', currentValue: 'mistral-large-latest' },
          ],
        };
      }
      if (method === 'session/close') {
        assert.deepEqual(params, { sessionId: 'vibe-123' });
        throw new Error('ignore close failure');
      }
      return {};
    },
  });

  const history = await fetchVibeSessionHistory('vibe-123', '/repo', {
    connectImpl: () => conn,
    killImpl: (proc) => killed.push(proc),
  });

  assert.equal(history.length, 3);
  assert.equal(history[0].type, 'user');
  assert.equal(history[0].message.content, 'Hi there');
  assert.equal(history[1].type, 'assistant');
  assert.equal(history[1].message.model, 'mistral-large-latest');
  assert.deepEqual(history[1].message.content, [{ type: 'thinking', thinking: 'Thinking...' }]);
  assert.equal(history[2].type, 'assistant');
  assert.equal(history[2].message.model, 'mistral-large-latest');
  // Coalesced: two streamed text chunks become one card.
  assert.deepEqual(history[2].message.content, [{ type: 'text', text: 'Hello world!' }]);
  assert.deepEqual(killed, [conn.proc]);
  // session/close was attempted before the kill.
  assert.deepEqual(conn.requests.map((r) => r.method), ['initialize', 'session/load', 'session/close']);
});

test('fetchVibeSessionHistory throws a clear error when the session is open in another Vibe window', async () => {
  const killed = [];
  const conn = createMockAcpConnection({
    onRequest: async (method) => {
      if (method === 'initialize') return { protocolVersion: 1 };
      if (method === 'session/load') {
        const err = new Error('This session is open in another Vibe window');
        err.code = -31011;
        throw err;
      }
      return {};
    },
  });

  await assert.rejects(
    fetchVibeSessionHistory('vibe-123', '/repo', {
      connectImpl: () => conn,
      killImpl: (proc) => killed.push(proc),
    }),
    /open in another Vibe window/,
  );
  // The process is still killed and no session/close is attempted.
  assert.deepEqual(killed, [conn.proc]);
  assert.deepEqual(conn.requests.map((r) => r.method), ['initialize', 'session/load']);

  // Message-text match also works when the code is not preserved.
  const textConn = createMockAcpConnection({
    onRequest: async (method) => {
      if (method === 'session/load') throw new Error('This session is open in another Vibe window');
      return {};
    },
  });
  await assert.rejects(
    fetchVibeSessionHistory('vibe-123', '/repo', { connectImpl: () => textConn, killImpl: () => {} }),
    /open in another Vibe window/,
  );

  // Other load failures propagate as-is.
  const otherConn = createMockAcpConnection({
    onRequest: async (method) => {
      if (method === 'session/load') throw new Error('session not found');
      return {};
    },
  });
  await assert.rejects(
    fetchVibeSessionHistory('vibe-123', '/repo', { connectImpl: () => otherConn, killImpl: () => {} }),
    /session not found/,
  );
});

test('listVibeSessionSummariesFromDisk reads unified meta.json files as a fallback', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'cockpit-vibe-history-'));
  try {
    const unified = path.join(root, 'logs', 'session', 'unified');
    await mkdir(path.join(unified, 'aaa'), { recursive: true });
    await mkdir(path.join(unified, 'bbb'), { recursive: true });
    await mkdir(path.join(unified, 'ccc'), { recursive: true });
    await writeFile(path.join(unified, 'stray-file.txt'), 'not a dir');

    await writeFile(path.join(unified, 'aaa', 'meta.json'), JSON.stringify({
      session_id: 'aaa',
      title: '  First session  ',
      origin_directory: '/repo/a',
      bumped_at: '2026-01-01T10:00:00.000Z',
      parent_session_id: null,
    }));
    await writeFile(path.join(unified, 'bbb', 'meta.json'), JSON.stringify({
      session_id: 'bbb',
      title: '',
      origin_directory: '/repo/b',
      bumped_at: 1767265200000, // epoch ms also tolerated (2026-01-01T11:00:00Z, newer than aaa)
    }));
    await writeFile(path.join(unified, 'ccc', 'meta.json'), '{broken json');

    const rows = await listVibeSessionSummariesFromDisk(root);
    assert.deepEqual(rows, [
      {
        sessionId: 'bbb',
        cwd: '/repo/b',
        label: 'bbb',
        mtimeMs: 1767265200000,
        provider: 'vibe',
      },
      {
        sessionId: 'aaa',
        cwd: '/repo/a',
        label: 'First session',
        mtimeMs: Date.parse('2026-01-01T10:00:00.000Z'),
        provider: 'vibe',
      },
    ]);

    // Missing directory degrades to [].
    assert.deepEqual(await listVibeSessionSummariesFromDisk(path.join(root, 'missing')), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
