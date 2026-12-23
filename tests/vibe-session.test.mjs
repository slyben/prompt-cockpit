import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createAcpClient } from '../src/acp-client.js';
import {
  startVibeSession,
  isSessionOpenElsewhereError,
  cockpitMcpServers,
} from '../src/vibe-session.js';
import { fetchVibeSessionHistory } from '../src/vibe-history.js';

// Fake vibe-acp connection: speaks the probed vibe-acp 3.2.9 protocol
// (initialize / session/new / session/load / session/prompt /
// session/set_config_option / session/request_permission / session/close plus
// session/update notifications) over the shared ACP client, so tests need no
// real vibe binary. Handler-thrown errors keep their JSON-RPC code/data so
// the -31011 "open in another Vibe window" path can be exercised.
function mockVibeConnection(handlers = {}) {
  const proc = new EventEmitter();
  proc.kill = () => {
    proc.killed = true;
    proc.killCalls = (proc.killCalls || 0) + 1;
  };
  let lineHandler = null;
  let serverReqId = 1000;
  const pendingServerRequests = new Map();
  const requests = [];
  const notifications = [];

  const client = createAcpClient({
    writeLine: (line) => {
      const msg = JSON.parse(line);
      if (msg.method && msg.id != null) {
        requests.push(msg);
        Promise.resolve().then(async () => {
          const fn = handlers[msg.method];
          try {
            const result = fn ? await fn(msg.params, { emitNotification }) : {};
            lineHandler(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
          } catch (err) {
            lineHandler(JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              error: {
                code: err?.code ?? -32000,
                message: err?.message || String(err),
                ...(err?.data !== undefined ? { data: err.data } : {}),
              },
            }));
          }
        });
      } else if (msg.method) {
        notifications.push(msg);
      } else if (msg.id != null && pendingServerRequests.has(msg.id)) {
        pendingServerRequests.get(msg.id)(msg);
        pendingServerRequests.delete(msg.id);
      }
    },
    subscribeLine: (h) => { lineHandler = h; },
  });

  function emitNotification(method, params) {
    lineHandler(JSON.stringify({ jsonrpc: '2.0', method, params }));
  }

  function emitRequest(method, params) {
    const id = ++serverReqId;
    return new Promise((resolve) => {
      pendingServerRequests.set(id, resolve);
      lineHandler(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });
  }

  return { proc, client, requests, notifications, emitNotification, emitRequest };
}

const PROBED_PERMISSION_OPTIONS = [
  { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
  { optionId: 'allow_always', kind: 'allow_always', name: 'Allow for remainder of this session' },
  { optionId: 'allow_always_permanent', kind: 'allow_always', name: 'Always allow' },
  { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
];

function vibeConfigOptions() {
  return [
    {
      id: 'mode',
      category: 'mode',
      type: 'select',
      currentValue: 'accept-edits',
      options: [
        { value: 'ask', name: 'Ask' },
        { value: 'accept-edits', name: 'Accept edits' },
        { value: 'smart-approve', name: 'Smart approve' },
        { value: 'auto-approve', name: 'Auto approve' },
      ],
    },
    {
      id: 'model',
      category: 'model',
      type: 'select',
      currentValue: 'mistral-large',
      options: [
        { value: 'mistral-large', name: 'Mistral Large', _meta: { thinking_levels: ['low', 'medium', 'high'] } },
        { value: 'mistral-medium', name: 'Mistral Medium', _meta: { thinking_levels: ['off', 'low', 'high', 'max'] } },
      ],
    },
    {
      id: 'thinking',
      category: 'thought_level',
      type: 'select',
      currentValue: 'high',
      options: [
        { value: 'off', name: 'Off' },
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
        { value: 'max', name: 'Max' },
      ],
    },
  ];
}

test('a later rawInput is what the approval shows and what history keeps; live history needs no second process', async () => {
  let conn;
  const messages = [];
  const approvals = [];
  const handle = startVibeSession({
    cwd: '/tmp/proj',
    onMessage: (m) => messages.push(m),
    onStateChange: () => {},
    onError: (err) => { throw err; },
    onApprovalRequest: (req) => approvals.push(req),
    connectImpl: () => {
      conn = mockVibeConnection({
        'session/new': () => ({ sessionId: 'vibe-live', configOptions: [] }),
        'session/prompt': (_params, { emitNotification }) => {
          const send = (update) => emitNotification('session/update', { sessionId: 'vibe-live', update });
          send({ sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'edit', rawInput: {}, _meta: { tool_name: 'write' } });
          send({ sessionUpdate: 'tool_call_update', toolCallId: 't1', rawInput: { path: 'final.txt' } });
          return { stopReason: 'end_turn' };
        },
      });
      return conn;
    },
  });

  handle.pushInput('go');
  await new Promise((r) => setTimeout(r, 60));

  const history = await fetchVibeSessionHistory('vibe-live', '/tmp/proj', {
    connectImpl: () => { throw new Error('must not spawn'); },
  });
  assert.equal(history[0].message.content, 'go');
  assert.deepEqual(history.flatMap((m) => m.message.content).filter((b) => b.type === 'tool_use').map((b) => b.input), [{ path: 'final.txt' }]);

  void conn.emitRequest('session/request_permission', {
    toolCall: { toolCallId: 't1' },
    options: PROBED_PERMISSION_OPTIONS,
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(approvals[0].input, { path: 'final.txt' });
  handle.close();
});

test('a rejected effort does not stop the launch, and the process is tracked until close', async () => {
  const messages = [];
  const tracked = [];
  const handle = startVibeSession({
    cwd: '/tmp/proj',
    effort: 'max',
    tracker: {
      retain: async ({ pid, provider }) => tracked.push(['retain', pid, provider]),
      release: async ({ pid }) => tracked.push(['release', pid]),
    },
    onMessage: (m) => messages.push(m),
    onStateChange: () => {},
    onError: (err) => { throw err; },
    connectImpl: () => {
      const conn = mockVibeConnection({
        'session/new': () => ({ sessionId: 'vibe-effort', configOptions: vibeConfigOptions() }),
        'session/set_config_option': (params) => {
          if (params.configId === 'thinking') throw new Error('unsupported level');
          return {};
        },
      });
      conn.proc.pid = 4242;
      return conn;
    },
  });

  await new Promise((r) => setTimeout(r, 40));
  assert.equal(messages.find((m) => m.subtype === 'init').effort, 'high');
  handle.close();
  assert.deepEqual(tracked, [['retain', 4242, 'vibe'], ['release', 4242]]);
});

test('cockpitMcpServers builds the http MCP entry and isSessionOpenElsewhereError detects -31011', () => {
  assert.deepEqual(cockpitMcpServers(null), []);
  assert.deepEqual(cockpitMcpServers({ url: 'http://127.0.0.1:9/mcp', token: 'tok' }), [
    {
      type: 'http',
      name: 'cockpit',
      url: 'http://127.0.0.1:9/mcp',
      headers: [{ name: 'Authorization', value: 'Bearer tok' }],
    },
  ]);

  assert.equal(isSessionOpenElsewhereError(null), false);
  assert.equal(isSessionOpenElsewhereError(new Error('boom')), false);
  assert.equal(isSessionOpenElsewhereError(Object.assign(new Error('x'), { code: -31011 })), true);
  assert.equal(
    isSessionOpenElsewhereError(new Error('This session is open in another Vibe window: {"session_id":"s1"}')),
    true,
  );
});

test('startVibeSession initializes, applies model/effort/mode via vibe config ids, runs prompt, and emits usage + contextUsage', async () => {
  let conn;
  const messages = [];
  const states = [];
  const errors = [];
  const configOptions = vibeConfigOptions();

  const handle = startVibeSession({
    cwd: '/tmp/proj',
    model: 'mistral-medium',
    effort: 'low',
    permissionMode: 'acceptEdits',
    cockpitMcp: { url: 'http://127.0.0.1:9999/mcp', token: 'tok' },
    onMessage: (m) => messages.push(m),
    onStateChange: (s) => states.push(s),
    onError: (err) => errors.push(err),
    connectImpl: () => {
      conn = mockVibeConnection({
        initialize: () => ({
          protocolVersion: 1,
          agentCapabilities: { mcpCapabilities: { http: true } },
          agentInfo: { name: '@mistralai/mistral-vibe', version: '3.2.9' },
        }),
        'session/new': () => ({ sessionId: 'vibe-s1', configOptions }),
        'session/set_config_option': (params) => {
          const opt = configOptions.find((o) => o.id === params.configId);
          if (opt) opt.currentValue = params.value;
          return { configOptions };
        },
        'session/prompt': (_params, { emitNotification }) => {
          emitNotification('session/update', {
            sessionId: 'vibe-s1',
            update: { sessionUpdate: 'usage_update', used: 12000, size: 1000000 },
          });
          emitNotification('session/update', {
            sessionId: 'vibe-s1',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello from Vibe' } },
          });
          return {
            stopReason: 'end_turn',
            usage: { totalTokens: 110, inputTokens: 100, outputTokens: 10, cachedReadTokens: 0 },
          };
        },
        'session/close': () => ({}),
      });
      return conn;
    },
  });

  handle.pushInput('hi');
  await new Promise((r) => setTimeout(r, 60));

  assert.deepEqual(errors, []);

  const initReq = conn.requests.find((r) => r.method === 'initialize');
  assert.equal(initReq.params.protocolVersion, 1);
  assert.equal(initReq.params.clientInfo.name, 'prompt-cockpit');

  const newReq = conn.requests.find((r) => r.method === 'session/new');
  assert.equal(newReq.params.cwd, '/tmp/proj');
  assert.deepEqual(newReq.params.mcpServers, [
    {
      type: 'http',
      name: 'cockpit',
      url: 'http://127.0.0.1:9999/mcp',
      headers: [{ name: 'Authorization', value: 'Bearer tok' }],
    },
  ]);

  // Vibe config ids: 'model', 'thinking' (effort), 'mode' - with vibe-mapped values.
  const configCalls = conn.requests
    .filter((r) => r.method === 'session/set_config_option')
    .map((r) => [r.params.configId, r.params.value]);
  assert.deepEqual(configCalls, [
    ['model', 'mistral-medium'],
    ['thinking', 'low'],
    ['mode', 'accept-edits'],
  ]);

  const promptReq = conn.requests.find((r) => r.method === 'session/prompt');
  assert.deepEqual(promptReq.params, { sessionId: 'vibe-s1', prompt: [{ type: 'text', text: 'hi' }] });

  const initMsg = messages.find((m) => m.type === 'system' && m.subtype === 'init');
  assert.equal(initMsg.session_id, 'vibe-s1');
  assert.equal(initMsg.model, 'mistral-medium');
  assert.equal(initMsg.effort, 'low');
  assert.equal(initMsg.permissionMode, 'acceptEdits');

  const textMsg = messages.find((m) => m.type === 'assistant'
    && m.message?.content?.some((b) => b.type === 'text' && b.text === 'Hello from Vibe'));
  assert.ok(textMsg);

  const usageMsg = messages.find((m) => m.type === 'assistant' && m.message?.usage);
  assert.equal(usageMsg.message.usage.input_tokens, 100);
  assert.equal(usageMsg.message.usage.output_tokens, 10);
  assert.equal(usageMsg._contextUsage.totalTokens, 12000);

  const resultMsg = messages.find((m) => m.type === 'result');
  assert.equal(resultMsg.subtype, 'success');
  assert.equal(states.at(-1), 'idle');

  // supportedModels builds the catalog from the 'model' config option, with
  // each option's _meta.thinking_levels as supportedEfforts.
  const catalog = await handle.query.supportedModels();
  assert.deepEqual(catalog, [
    {
      value: 'mistral-large',
      displayName: 'Mistral Large',
      description: '',
      resolvedModel: 'mistral-large',
      supportedEfforts: ['low', 'medium', 'high'],
    },
    {
      value: 'mistral-medium',
      displayName: 'Mistral Medium',
      description: '',
      resolvedModel: 'mistral-medium',
      supportedEfforts: ['off', 'low', 'high', 'max'],
    },
  ]);

  handle.close();
});

test('startVibeSession resume via session/load suppresses replay, keeps the requested id, and preserves initial usage_update', async () => {
  const messages = [];
  const errors = [];
  let promptCall = 0;

  const handle = startVibeSession({
    cwd: '/tmp/proj',
    resume: 'vibe-prev',
    onMessage: (m) => messages.push(m),
    onStateChange: () => {},
    onError: (err) => errors.push(err),
    connectImpl: () => mockVibeConnection({
      initialize: () => ({ protocolVersion: 1, agentCapabilities: {} }),
      'session/load': (_params, { emitNotification }) => {
        emitNotification('session/update', {
          sessionId: 'vibe-prev',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'old replayed text' } },
        });
        emitNotification('session/update', {
          sessionId: 'vibe-prev',
          update: { sessionUpdate: 'usage_update', used: 45000, size: 1000000 },
        });
        // Probed: session/load results carry no sessionId - keep the requested id.
        return { configOptions: [] };
      },
      'session/prompt': () => {
        promptCall += 1;
        return {
          stopReason: 'end_turn',
          usage: { inputTokens: 30 * promptCall, outputTokens: 5, totalTokens: 35 },
        };
      },
      'session/close': () => ({}),
    }),
  });

  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(errors, []);

  const initMsg = messages.find((m) => m.type === 'system' && m.subtype === 'init');
  assert.equal(initMsg.session_id, 'vibe-prev');

  // Replayed text stays suppressed, while the load-time usage_update is preserved.
  assert.equal(messages.some((m) => m.message?.content?.some?.((b) => b.type === 'text')), false);
  const initialCtxMsg = messages.find((m) => m.type === 'assistant' && m._contextUsage);
  assert.ok(initialCtxMsg);
  assert.equal(initialCtxMsg._contextUsage.totalTokens, 45000);

  handle.pushInput('turn 1');
  handle.pushInput('turn 2');
  await new Promise((r) => setTimeout(r, 60));

  const turnUsageMsgs = messages.filter((m) => m.type === 'assistant' && m.message?.usage);
  assert.equal(turnUsageMsgs.length, 2);
  assert.equal(turnUsageMsgs[0]._contextUsage.totalTokens, 45000);
  assert.equal(turnUsageMsgs[1]._contextUsage, undefined);

  handle.close();
});

test('startVibeSession resume surfaces the -31011 "open in another Vibe window" load error clearly', async () => {
  let conn;
  const errors = [];
  const states = [];

  startVibeSession({
    cwd: '/tmp/proj',
    resume: 'vibe-9',
    onMessage: () => {},
    onStateChange: (s) => states.push(s),
    onError: (err) => errors.push(err),
    connectImpl: () => {
      conn = mockVibeConnection({
        initialize: () => ({ protocolVersion: 1, agentCapabilities: {} }),
        'session/load': () => {
          throw Object.assign(new Error('This session is open in another Vibe window'), {
            code: -31011,
            data: { session_id: 'vibe-9' },
          });
        },
      });
      return conn;
    },
  });

  await new Promise((r) => setTimeout(r, 40));

  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /Cannot resume Vibe session vibe-9/);
  assert.match(errors[0].message, /open in another Vibe window/);
  assert.deepEqual(states, ['starting', 'error']);
  assert.equal(conn.proc.killCalls, 1);
});

test('startVibeSession queue ops: reorderQueue, removeQueued, sendNow and resultEpoch tail', async () => {
  const promptResolvers = [];
  const messages = [];

  const handle = startVibeSession({
    cwd: '/tmp/proj',
    onMessage: (m) => messages.push(m),
    onStateChange: () => {},
    onError: (err) => { throw err; },
    connectImpl: () => mockVibeConnection({
      initialize: () => ({ protocolVersion: 1, agentCapabilities: {} }),
      'session/new': () => ({ sessionId: 'vibe-s4', configOptions: [] }),
      'session/prompt': () => new Promise((resolve) => { promptResolvers.push(resolve); }),
      'session/close': () => ({}),
    }),
  });

  handle.pushInput('first', { queueId: 'q1' });
  handle.pushInput('second', { queueId: 'q2' });
  handle.pushInput('third', { queueId: 'q3' });

  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(handle.listQueue().map((q) => q.id), ['q2', 'q3']);
  assert.deepEqual(handle.turns.pendingQueueIds(), ['q1', 'q2', 'q3']);

  assert.equal(handle.reorderQueue(['q3', 'q2']), true);
  assert.deepEqual(handle.listQueue().map((q) => q.id), ['q3', 'q2']);
  assert.deepEqual(handle.turns.pendingQueueIds(), ['q1', 'q3', 'q2']);
  assert.equal(handle.reorderQueue(['q2']), false); // length mismatch
  assert.equal(handle.reorderQueue(['q2', 'nope']), false); // unknown id

  assert.equal(handle.removeQueued('q2'), true);
  assert.deepEqual(handle.listQueue().map((q) => q.id), ['q3']);
  assert.deepEqual(handle.turns.pendingQueueIds(), ['q1', 'q3']);
  assert.equal(handle.removeQueued('nope'), false);

  assert.equal(await handle.sendNow('q3'), true);
  assert.equal(await handle.sendNow('nonexistent'), false);

  while (promptResolvers.length > 0 || handle.listQueue().length > 0) {
    if (promptResolvers.length > 0) promptResolvers.shift()({ stopReason: 'end_turn' });
    await new Promise((r) => setTimeout(r, 20));
  }
  await new Promise((r) => setTimeout(r, 20));

  // q2 was removed before running: only q1 and q3 produce result messages.
  assert.equal(messages.filter((m) => m.type === 'result').length, 2);

  handle.close();
});

test('handlePermission correlates request_permission by toolCallId (git-guard denial, git-push confirmation, cleanup on completion)', async () => {
  const prevSettingsFile = process.env.COCKPIT_SETTINGS_FILE;
  process.env.COCKPIT_SETTINGS_FILE = path.join(
    tmpdir(),
    `cockpit-vibe-session-test-settings-${process.pid}-${Date.now()}.json`,
  );
  let conn;
  const messages = [];
  const approvalRequests = [];

  const handle = startVibeSession({
    cwd: '/tmp/proj',
    permissionMode: 'default',
    onMessage: (m) => messages.push(m),
    onStateChange: () => {},
    onError: (err) => { throw err; },
    onApprovalRequest: (req) => approvalRequests.push(req),
    connectImpl: () => {
      conn = mockVibeConnection({
        initialize: () => ({ protocolVersion: 1, agentCapabilities: {} }),
        'session/new': () => ({ sessionId: 'vibe-s5', configOptions: [] }),
        'session/close': () => ({}),
      });
      return conn;
    },
  });

  try {
    await new Promise((r) => setTimeout(r, 30));

    const toolCallUpdate = (update) => conn.emitNotification('session/update', {
      sessionId: 'vibe-s5',
      update,
    });

    // 1. Git commit guard denial: the permission request carries ONLY
    //    toolCallId; the command comes from the tracked 'tool_call' update.
    toolCallUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-guard',
      title: 'Run command',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { command: 'git commit -m "Co-Authored-By: Mistral <ai@mistral.ai>"' },
      _meta: { tool_name: 'bash' },
    });
    const guardReply = await conn.emitRequest('session/request_permission', {
      sessionId: 'vibe-s5',
      toolCall: { toolCallId: 'tc-guard' },
      options: PROBED_PERMISSION_OPTIONS,
    });
    assert.deepEqual(guardReply.result, { outcome: { outcome: 'selected', optionId: 'reject_once' } });
    const denialMsg = messages.find((m) => m.type === 'system' && m.subtype === 'permission_denied');
    assert.ok(denialMsg);
    assert.match(denialMsg.decision_reason, /git commit guard/);
    assert.equal(approvalRequests.length, 0);

    // 2. Git push confirmation: correlated command reaches the approval popup.
    toolCallUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-push',
      title: 'Run command',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { command: 'git push origin main' },
      _meta: { tool_name: 'bash' },
    });
    const pushPromise = conn.emitRequest('session/request_permission', {
      sessionId: 'vibe-s5',
      toolCall: { toolCallId: 'tc-push' },
      options: PROBED_PERMISSION_OPTIONS,
    });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(approvalRequests.length, 1);
    assert.equal(approvalRequests[0].requestId, 'tc-push');
    assert.equal(approvalRequests[0].approvalKind, 'git-push');
    assert.equal(approvalRequests[0].input.command, 'git push origin main');
    assert.equal(approvalRequests[0].input.cwd, '/tmp/proj');

    assert.equal(handle.resolveApproval('tc-push', { behavior: 'allow' }), true);
    const pushReply = await pushPromise;
    assert.deepEqual(pushReply.result, { outcome: { outcome: 'selected', optionId: 'allow_once' } });

    // 3. Deny path picks reject_once.
    toolCallUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-push-2',
      title: 'Run command',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { command: 'git push origin main' },
      _meta: { tool_name: 'bash' },
    });
    const denyPromise = conn.emitRequest('session/request_permission', {
      sessionId: 'vibe-s5',
      toolCall: { toolCallId: 'tc-push-2' },
      options: PROBED_PERMISSION_OPTIONS,
    });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(approvalRequests.length, 2);
    assert.equal(handle.resolveApproval('tc-push-2', { behavior: 'deny' }), true);
    const denyReply = await denyPromise;
    assert.deepEqual(denyReply.result, { outcome: { outcome: 'selected', optionId: 'reject_once' } });

    // 4. Entries are dropped when the tool call completes: a later request for
    //    the same toolCallId no longer sees the command (generic 'tool' path).
    toolCallUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-push',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'pushed' } }],
      _meta: { tool_name: 'bash' },
    });
    const afterPromise = conn.emitRequest('session/request_permission', {
      sessionId: 'vibe-s5',
      toolCall: { toolCallId: 'tc-push' },
      options: PROBED_PERMISSION_OPTIONS,
    });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(approvalRequests.length, 3);
    assert.equal(approvalRequests[2].toolName, 'tool');
    assert.equal(approvalRequests[2].input?.command, undefined);
    assert.equal(handle.resolveApproval('tc-push', { behavior: 'deny' }), true);
    const afterReply = await afterPromise;
    assert.deepEqual(afterReply.result, { outcome: { outcome: 'selected', optionId: 'reject_once' } });
  } finally {
    handle.close();
    if (prevSettingsFile === undefined) delete process.env.COCKPIT_SETTINGS_FILE;
    else process.env.COCKPIT_SETTINGS_FILE = prevSettingsFile;
  }
});

test('resolveApproval handles behavior allow/deny and legacy allow flag; missing callback cancels', async () => {
  // 1. Without onApprovalRequest, permission requests resolve cancelled immediately.
  {
    let conn;
    const handle = startVibeSession({
      cwd: '/tmp/proj',
      permissionMode: 'default',
      onMessage: () => {},
      onStateChange: () => {},
      onError: (err) => { throw err; },
      connectImpl: () => {
        conn = mockVibeConnection({
          initialize: () => ({ protocolVersion: 1, agentCapabilities: {} }),
          'session/new': () => ({ sessionId: 'vibe-s7', configOptions: [] }),
          'session/close': () => ({}),
        });
        return conn;
      },
    });
    await new Promise((r) => setTimeout(r, 30));

    const reply = await conn.emitRequest('session/request_permission', {
      sessionId: 'vibe-s7',
      toolCall: { toolCallId: 'tc-no-cb', kind: 'edit', name: 'write' },
      options: [{ optionId: 'allow_once', kind: 'allow_once' }],
    });
    assert.deepEqual(reply.result, { outcome: { outcome: 'cancelled' } });
    handle.close();
  }

  // 2. allow/deny/legacy decisions pick the matching probed option kinds.
  {
    let conn;
    const approvalRequests = [];
    const handle = startVibeSession({
      cwd: '/tmp/proj',
      permissionMode: 'default',
      onMessage: () => {},
      onStateChange: () => {},
      onError: (err) => { throw err; },
      onApprovalRequest: (req) => approvalRequests.push(req),
      connectImpl: () => {
        conn = mockVibeConnection({
          initialize: () => ({ protocolVersion: 1, agentCapabilities: {} }),
          'session/new': () => ({ sessionId: 'vibe-s8', configOptions: [] }),
          'session/close': () => ({}),
        });
        return conn;
      },
    });
    await new Promise((r) => setTimeout(r, 30));

    const options = [
      { optionId: 'allow_once', kind: 'allow_once' },
      { optionId: 'reject_once', kind: 'reject_once' },
    ];
    const cases = [
      { toolCallId: 'tc-allow-behavior', decision: { behavior: 'allow' }, expected: 'allow_once' },
      { toolCallId: 'tc-deny-behavior', decision: { behavior: 'deny' }, expected: 'reject_once' },
      { toolCallId: 'tc-allow-legacy', decision: { allow: true }, expected: 'allow_once' },
    ];

    for (const c of cases) {
      const responsePromise = conn.emitRequest('session/request_permission', {
        sessionId: 'vibe-s8',
        toolCall: { toolCallId: c.toolCallId, kind: 'edit', name: 'write' },
        options,
      });
      await new Promise((r) => setTimeout(r, 10));
      const req = approvalRequests.find((r) => r.requestId === c.toolCallId);
      assert.ok(req);
      assert.equal(handle.resolveApproval(req.requestId, c.decision), true);
      const reply = await responsePromise;
      assert.deepEqual(reply.result, { outcome: { outcome: 'selected', optionId: c.expected } });
    }

    assert.equal(handle.resolveApproval('missing-id', { behavior: 'allow' }), false);
    handle.close();
  }
});

test('setMode/setModel/setEffort use vibe config ids and mode syncs from config_option_update without clobbering explicit setMode', async () => {
  let conn;
  const messages = [];
  const approvalRequests = [];
  const configOptions = vibeConfigOptions();

  const handle = startVibeSession({
    cwd: '/tmp/proj',
    resume: 'vibe-mode-sync',
    onMessage: (m) => messages.push(m),
    onStateChange: () => {},
    onError: (err) => { throw err; },
    onApprovalRequest: (req) => approvalRequests.push(req),
    connectImpl: () => {
      conn = mockVibeConnection({
        initialize: () => ({ protocolVersion: 1, agentCapabilities: {} }),
        'session/load': () => ({ configOptions }),
        'session/set_config_option': (params) => {
          const opt = configOptions.find((o) => o.id === params.configId);
          if (opt) opt.currentValue = params.value;
          return { configOptions };
        },
        'session/close': () => ({}),
      });
      return conn;
    },
  });

  await new Promise((r) => setTimeout(r, 40));

  // Cockpit's mode wins over the loaded one: an unset mode is 'default', sent
  // as 'ask'.
  const initMsg = messages.find((m) => m.type === 'system' && m.subtype === 'init');
  assert.equal(initMsg.permissionMode, 'default');
  assert.equal(initMsg.session_id, 'vibe-mode-sync');
  assert.equal(handle.getMode(), 'default');
  assert.equal(configOptions.find((o) => o.id === 'mode').currentValue, 'ask');

  // Explicit setMode maps cockpit -> vibe at the boundary.
  assert.equal(await handle.setMode('bypassPermissions'), 'bypassPermissions');
  // The launch sends 'default' first, so look at the latest mode call.
  const lastModeCall = conn.requests.filter((r) => r.method === 'session/set_config_option' && r.params.configId === 'mode').at(-1);
  assert.equal(lastModeCall.params.value, 'ask');
  assert.equal(handle.getMode(), 'bypassPermissions');

  // Server echoing the equivalent vibe mode does not clobber the cockpit mode.
  conn.emitNotification('session/update', {
    sessionId: 'vibe-mode-sync',
    update: { sessionUpdate: 'config_option_update', configOptions: [{ id: 'mode', currentValue: 'ask', options: [] }] },
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(handle.getMode(), 'bypassPermissions');
  assert.equal(messages.filter((m) => m.type === 'system' && m.subtype === 'status').length, 0);

  // In bypassPermissions the permission policy auto-allows without prompting.
  const allowReply = await conn.emitRequest('session/request_permission', {
    sessionId: 'vibe-mode-sync',
    toolCall: { toolCallId: 'tc-bypass', kind: 'edit', name: 'write' },
    options: PROBED_PERMISSION_OPTIONS,
  });
  assert.deepEqual(allowReply.result, { outcome: { outcome: 'selected', optionId: 'allow_once' } });
  assert.equal(approvalRequests.length, 0);

  // Server switches mode to 'accept-edits' -> 'acceptEdits', one status message.
  configOptions.find((o) => o.id === 'mode').currentValue = 'accept-edits';
  conn.emitNotification('session/update', {
    sessionId: 'vibe-mode-sync',
    update: { sessionUpdate: 'config_option_update', configOptions },
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(handle.getMode(), 'acceptEdits');
  const statusMsgs = messages.filter((m) => m.type === 'system' && m.subtype === 'status');
  assert.equal(statusMsgs.length, 1);
  assert.equal(statusMsgs[0].permissionMode, 'acceptEdits');
  assert.equal(statusMsgs[0].session_id, 'vibe-mode-sync');

  // Redundant update with unchanged mode emits no duplicate status.
  conn.emitNotification('session/update', {
    sessionId: 'vibe-mode-sync',
    update: { sessionUpdate: 'config_option_update', configOptions },
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(messages.filter((m) => m.type === 'system' && m.subtype === 'status').length, 1);

  // setModel/setEffort use the 'model'/'thinking' config ids.
  assert.equal(await handle.query.setModel('mistral-small'), 'mistral-small');
  assert.equal(await handle.query.setEffort('max'), 'max');
  const tailCalls = conn.requests
    .filter((r) => r.method === 'session/set_config_option')
    .map((r) => [r.params.configId, r.params.value]);
  assert.deepEqual(tailCalls.slice(-2), [['model', 'mistral-small'], ['thinking', 'max']]);
  assert.equal(handle.getMode(), 'acceptEdits');

  handle.close();
});

test('startVibeSession interrupt notifies session/cancel, clears the queue, and returns to idle', async () => {
  let conn;
  const messages = [];
  const states = [];
  let resolvePrompt;

  const handle = startVibeSession({
    cwd: '/tmp/proj',
    onMessage: (m) => messages.push(m),
    onStateChange: (s) => states.push(s),
    onError: (err) => { throw err; },
    connectImpl: () => {
      conn = mockVibeConnection({
        initialize: () => ({ protocolVersion: 1, agentCapabilities: {} }),
        'session/new': () => ({ sessionId: 'vibe-s2', configOptions: [] }),
        'session/prompt': () => new Promise((resolve) => { resolvePrompt = resolve; }),
        'session/close': () => ({}),
      });
      return conn;
    },
  });

  handle.pushInput('first');
  handle.pushInput('second');
  assert.equal(handle.listQueue()[0].text, 'second');
  assert.ok(handle.listQueue()[0].id);

  await new Promise((r) => setTimeout(r, 40));
  await handle.interrupt();

  assert.equal(handle.listQueue().length, 0);
  assert.equal(
    conn.notifications.some((n) => n.method === 'session/cancel' && n.params.sessionId === 'vibe-s2'),
    true,
  );
  assert.equal(states.at(-1), 'idle');

  resolvePrompt?.({ stopReason: 'cancelled' });
  await new Promise((r) => setTimeout(r, 20));
  const resultMsg = messages.find((m) => m.type === 'result');
  assert.equal(resultMsg.stop_reason, 'cancelled');
  assert.equal(resultMsg.subtype, 'success');

  handle.close();
});

test('close requests session/close then kills the process; setters and pushInput reject when closed', async () => {
  let conn;
  const states = [];

  const handle = startVibeSession({
    cwd: '/tmp/proj',
    onMessage: () => {},
    onStateChange: (s) => states.push(s),
    onError: (err) => { throw err; },
    connectImpl: () => {
      conn = mockVibeConnection({
        initialize: () => ({ protocolVersion: 1, agentCapabilities: {} }),
        'session/new': () => ({ sessionId: 'vibe-s6', configOptions: [] }),
        'session/close': () => ({}),
      });
      return conn;
    },
  });
  await new Promise((r) => setTimeout(r, 30));

  handle.close();
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(
    conn.requests.some((r) => r.method === 'session/close' && r.params.sessionId === 'vibe-s6'),
    true,
  );
  assert.equal(conn.proc.killCalls, 1);
  assert.equal(states.at(-1), 'closed');

  await assert.rejects(() => handle.setMode('auto'), /session closed/);
  await assert.rejects(() => handle.query.setModel('mistral-small'), /session closed/);
  await assert.rejects(() => handle.query.setEffort('high'), /session closed/);
  assert.throws(() => handle.pushInput('x'), /session closed/);
});

test('startVibeSession kills the process on startup RPC error and never emits onError twice or after close', async () => {
  // 1. JSON-RPC error during startup kills proc and emits onError once even if proc exits after.
  {
    let conn;
    const errors = [];
    const states = [];
    startVibeSession({
      cwd: '/tmp/proj',
      onMessage: () => {},
      onStateChange: (s) => states.push(s),
      onError: (err) => errors.push(err),
      connectImpl: () => {
        conn = mockVibeConnection({
          initialize: () => { throw new Error('init boom'); },
        });
        return conn;
      },
    });
    await new Promise((r) => setTimeout(r, 30));
    conn.proc.emit('exit', 1);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(conn.proc.killCalls, 1);
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /init boom/);
    assert.deepEqual(states, ['starting', 'error']);
  }

  // 2. Process crash during startup emits onError once (not duplicated by catch).
  {
    let conn;
    const errors = [];
    startVibeSession({
      cwd: '/tmp/proj',
      onMessage: () => {},
      onStateChange: () => {},
      onError: (err) => errors.push(err),
      connectImpl: () => {
        conn = mockVibeConnection({
          initialize: () => new Promise(() => {}),
        });
        return conn;
      },
    });
    await new Promise((r) => setImmediate(r));
    conn.proc.emit('exit', 17);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /vibe-acp exited 17/);
  }

  // 3. close() during startup never emits error or onError after closed.
  {
    const errors = [];
    const states = [];
    const handle = startVibeSession({
      cwd: '/tmp/proj',
      onMessage: () => {},
      onStateChange: (s) => states.push(s),
      onError: (err) => errors.push(err),
      connectImpl: () => mockVibeConnection({
        initialize: () => new Promise(() => {}),
      }),
    });
    await new Promise((r) => setImmediate(r));
    handle.close();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(errors.length, 0);
    assert.deepEqual(states, ['starting', 'closed']);
  }
});

test('query exposes supportedAgents and unsupported reconnectMcpServer/setMaxThinkingTokens', async () => {
  const handle = startVibeSession({
    cwd: '/tmp/proj',
    onMessage: () => {},
    onStateChange: () => {},
    onError: (err) => { throw err; },
    connectImpl: () => mockVibeConnection({
      initialize: () => ({ protocolVersion: 1, agentCapabilities: {} }),
      'session/new': () => ({ sessionId: 'vibe-s9', configOptions: [] }),
      'session/close': () => ({}),
    }),
  });

  assert.deepEqual(await handle.query.supportedAgents(), []);
  await assert.rejects(() => handle.query.reconnectMcpServer('srv'), /not supported/);
  await assert.rejects(() => handle.query.setMaxThinkingTokens(1000), /not supported/);
  handle.close();
});
