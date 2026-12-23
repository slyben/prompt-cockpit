import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  isSafeVibeArg,
  assertSafeVibeArgs,
  resolveVibeAcpBin,
  resolveVibeBin,
  unwrapWindowsShim,
  resolveVibeAcpSpawn,
  resolveVibeSpawn,
  spawnVibeAgent,
  killVibeProcess,
} from '../src/vibe-acp.js';
import { killProcessTree } from '../src/acp-client.js';
import {
  vibeDataDir,
  parseJsonOutput,
  isVibeAvailable,
  runVibeCommand,
} from '../src/vibe-cli.js';
import {
  cockpitToVibeMode,
  vibeToCockpitMode,
  normalizeVibeToolName,
  contextUsageFromVibeUpdate,
  usageFromVibeResult,
  vibeUpdateToMessages,
  flattenToolOutput,
  turnResultMessage,
  pickPermissionOption,
  vibePermissionAction,
} from '../src/vibe-messages.js';
import { createVibeTerminalOutput } from '../src/vibe-terminal-output.js';

test('mode mapping translates cockpit modes to vibe modes and back', () => {
  assert.equal(cockpitToVibeMode('acceptEdits'), 'accept-edits');
  assert.equal(cockpitToVibeMode('accept-edits'), 'accept-edits');
  // Never auto-approve: the command guards only see calls Vibe asks about.
  assert.equal(cockpitToVibeMode('dontAsk'), 'ask');
  assert.equal(cockpitToVibeMode('bypassPermissions'), 'ask');
  assert.equal(cockpitToVibeMode('auto'), 'ask');
  assert.equal(cockpitToVibeMode('default'), 'ask');
  assert.equal(cockpitToVibeMode('plan'), 'ask'); // vibe has no plan mode
  assert.equal(cockpitToVibeMode('smart-approve'), 'ask');
  assert.equal(cockpitToVibeMode('nonsense'), 'ask');

  assert.equal(vibeToCockpitMode('accept-edits'), 'acceptEdits');
  assert.equal(vibeToCockpitMode('auto-approve'), 'bypassPermissions');
  assert.equal(vibeToCockpitMode('smart-approve'), 'default');
  assert.equal(vibeToCockpitMode('ask'), 'default');
  assert.equal(vibeToCockpitMode('xxx'), 'default');
  assert.equal(vibeToCockpitMode(undefined), 'default');
});

test('vibePermissionAction fails closed per mode and pickPermissionOption prefers kinds', () => {
  assert.equal(vibePermissionAction('auto-approve', { kind: 'execute' }), 'allow');
  assert.equal(vibePermissionAction('bypassPermissions', { kind: 'execute' }), 'allow');
  assert.equal(vibePermissionAction('accept-edits', { kind: 'edit' }), 'allow');
  assert.equal(vibePermissionAction('acceptEdits', { kind: 'execute' }), 'ask');
  assert.equal(vibePermissionAction('smart-approve', { kind: 'read' }), 'ask');
  assert.equal(vibePermissionAction('smart-approve', { kind: 'execute' }), 'ask');
  assert.equal(vibePermissionAction('plan', { kind: 'edit' }), 'deny');
  assert.equal(vibePermissionAction('plan', { kind: 'read' }), 'allow');
  assert.equal(vibePermissionAction('ask', { kind: 'execute' }), 'ask');
  assert.equal(vibePermissionAction('default', { kind: 'execute' }), 'ask');

  const options = [
    { optionId: 'once', kind: 'allow_once', name: 'Allow once' },
    { optionId: 'always', kind: 'allow_always', name: 'Allow always' },
    { optionId: 'reject', kind: 'reject_once', name: 'Reject' },
  ];
  assert.equal(pickPermissionOption(options, true), 'once');
  assert.equal(pickPermissionOption(options, false), 'reject');
  assert.equal(pickPermissionOption([{ optionId: 'x', name: 'Approve' }], true), 'x');
  assert.equal(pickPermissionOption([], true), null);
  assert.equal(pickPermissionOption(null, true), null);
  // No kind/name match: allow picks first, deny picks last.
  assert.equal(pickPermissionOption([{ optionId: 'a' }, { optionId: 'b' }], true), 'a');
  assert.equal(pickPermissionOption([{ optionId: 'a' }, { optionId: 'b' }], false), 'b');
});

test('normalizeVibeToolName prefers _meta.tool_name, maps known names, falls back to title', () => {
  assert.equal(normalizeVibeToolName({ _meta: { tool_name: 'bash' }, title: 'Run' }), 'Bash');
  assert.equal(normalizeVibeToolName({ _meta: { tool_name: 'read' } }), 'Read');
  assert.equal(normalizeVibeToolName({ name: 'grep' }), 'Grep');
  assert.equal(normalizeVibeToolName({ _meta: { tool_name: 'custom_tool' } }), 'custom_tool');
  assert.equal(normalizeVibeToolName({ title: 'Search the web' }), 'Search the web');
  assert.equal(normalizeVibeToolName({}), 'tool');
  assert.equal(normalizeVibeToolName(null), 'tool');
});

test('vibeUpdateToMessages maps chunks, live tool calls, and completed replays', () => {
  const msg = vibeUpdateToMessages({
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'Hello ' },
  }, 's1', { model: 'mistral-large' });
  assert.equal(msg.length, 1);
  assert.equal(msg[0].type, 'assistant');
  assert.equal(msg[0].session_id, 's1');
  assert.equal(msg[0].message.model, 'mistral-large');
  assert.deepEqual(msg[0].message.content, [{ type: 'text', text: 'Hello ' }]);

  const thought = vibeUpdateToMessages({
    sessionUpdate: 'agent_thought_chunk',
    content: { type: 'text', text: 'Thinking...' },
  }, 's1');
  assert.deepEqual(thought[0].message.content, [{ type: 'thinking', thinking: 'Thinking...' }]);

  const user = vibeUpdateToMessages({
    sessionUpdate: 'user_message_chunk',
    content: { type: 'text', text: 'Hi there' },
  }, 's1');
  assert.equal(user[0].type, 'user');
  assert.equal(user[0].message.content, 'Hi there');

  // Empty chunks and unknown updates produce nothing.
  assert.deepEqual(vibeUpdateToMessages({ sessionUpdate: 'agent_message_chunk', content: { text: '' } }, 's1'), []);
  assert.deepEqual(vibeUpdateToMessages({ sessionUpdate: 'plan', entries: [] }, 's1'), []);
  assert.deepEqual(vibeUpdateToMessages(null, 's1'), []);
  assert.deepEqual(vibeUpdateToMessages({}, 's1'), []);

  // Live tool call: name from _meta.tool_name, no result yet.
  const live = vibeUpdateToMessages({
    sessionUpdate: 'tool_call',
    toolCallId: 'c1',
    kind: 'execute',
    status: 'in_progress',
    title: 'Run command',
    rawInput: { command: 'echo hi' },
    _meta: { tool_name: 'bash' },
  }, 's1', { model: 'mistral-large' });
  assert.equal(live.length, 1);
  assert.deepEqual(live[0].message.content, [{
    type: 'tool_use',
    id: 'c1',
    name: 'Bash',
    input: { command: 'echo hi' },
  }]);

  // session/load replay: completed tool_call carries rawOutput already attached.
  const replayed = vibeUpdateToMessages({
    sessionUpdate: 'tool_call',
    toolCallId: 'c1',
    status: 'completed',
    title: 'Read file',
    rawInput: { path: 'a.js' },
    rawOutput: 'file contents\n',
    _meta: { tool_name: 'read' },
  }, 's1');
  assert.equal(replayed.length, 2);
  assert.equal(replayed[0].message.content[0].name, 'Read');
  assert.equal(replayed[1].type, 'user');
  assert.deepEqual(replayed[1].message.content, [{
    type: 'tool_result',
    tool_use_id: 'c1',
    content: 'file contents\n',
    is_error: false,
  }]);

  // tool_call_update only yields a message on completion/failure.
  assert.deepEqual(vibeUpdateToMessages({
    sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'in_progress',
  }, 's1'), []);
  const updated = vibeUpdateToMessages({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'c1',
    status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: 'out' } }],
  }, 's1');
  assert.equal(updated.length, 1);
  assert.deepEqual(updated[0].message.content, [{
    type: 'tool_result', tool_use_id: 'c1', content: 'out', is_error: false,
  }]);
  const failed = vibeUpdateToMessages({
    sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'failed', rawOutput: 'boom',
  }, 's1');
  assert.equal(failed[0].message.content[0].is_error, true);
  assert.equal(failed[0].message.content[0].content, 'boom');
});

test('flattenToolOutput handles rawOutput strings, objects, and content arrays', () => {
  assert.equal(flattenToolOutput({ rawOutput: 'plain' }), 'plain');
  assert.equal(flattenToolOutput({ rawOutput: { a: 1 } }), JSON.stringify({ a: 1 }, null, 2));
  assert.equal(flattenToolOutput({}), '');
  assert.equal(flattenToolOutput({
    content: [
      { type: 'content', content: { type: 'text', text: 'line1' } },
      { type: 'diff', path: 'a.js', oldText: 'x', newText: 'y' },
      { type: 'text', text: 'line2' },
    ],
  }), 'line1\na.js\n---\nx\n+++\ny\nline2');
});

test('usageFromVibeResult maps prompt usage and sanitizes bad fields', () => {
  assert.deepEqual(
    usageFromVibeResult({ usage: { inputTokens: 100, outputTokens: 20, cachedReadTokens: 50, totalTokens: 170 } }),
    {
      input_tokens: 50, // inputTokens includes the 50 cached
      output_tokens: 20,
      cache_read_input_tokens: 50,
      cache_creation_input_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: 170,
    },
  );
  // Missing total falls back to the sum; snake_case is accepted too.
  assert.deepEqual(usageFromVibeResult({ usage: { input_tokens: 7, output_tokens: 3 } }), {
    input_tokens: 7,
    output_tokens: 3,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: 10,
  });

  assert.equal(usageFromVibeResult(null), null);
  assert.equal(usageFromVibeResult({ usage: {} }), null);
  assert.equal(usageFromVibeResult({ usage: { cachedReadTokens: 10 } }), null);
  assert.equal(usageFromVibeResult({ usage: { inputTokens: 'bad', outputTokens: 20 } }), null);
  assert.equal(usageFromVibeResult({ usage: { inputTokens: 10, outputTokens: Number.POSITIVE_INFINITY } }), null);

  assert.deepEqual(
    usageFromVibeResult({
      usage: { inputTokens: 100, cachedReadTokens: 'oops', totalTokens: 'bad' },
    }),
    {
      input_tokens: 100,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      reasoning_output_tokens: 0,
      total_tokens: 100,
    },
  );
});

test('contextUsageFromVibeUpdate maps used/size and clamps the percentage', () => {
  assert.deepEqual(contextUsageFromVibeUpdate({ used: 50000, size: 1000000 }), {
    totalTokens: 50000,
    maxTokens: 1000000,
    percentage: 5,
    isAutoCompactEnabled: false,
    autoCompactThreshold: null,
  });
  assert.equal(contextUsageFromVibeUpdate({ used: 2000000, size: 1000000 }).percentage, 100);
  assert.equal(contextUsageFromVibeUpdate({ used: -5, size: 1000 }).totalTokens, 0);
  assert.equal(contextUsageFromVibeUpdate({ used: 'x', size: 100 }), null);
  assert.equal(contextUsageFromVibeUpdate({ used: 10, size: 0 }), null);
  assert.equal(contextUsageFromVibeUpdate(null), null);
});

test('turnResultMessage marks non-end_turn stop reasons as errors', () => {
  const ok = turnResultMessage('s', 'end_turn');
  assert.equal(ok.subtype, 'success');
  assert.equal(ok.is_error, false);
  const cancelled = turnResultMessage('s', 'cancelled');
  assert.equal(cancelled.is_error, false);
  const bad = turnResultMessage('s', 'refusal');
  assert.equal(bad.subtype, 'error');
  assert.equal(bad.is_error, true);
  assert.equal(bad.error, 'refusal');
  assert.equal(turnResultMessage('s').stop_reason, 'end_turn');
});

test('isSafeVibeArg and assertSafeVibeArgs accept scoped args and reject unsafe ones', () => {
  assert.equal(isSafeVibeArg('vibe-acp'), true);
  // Strict single-arg regex rejects leading dashes; the CLI-arg regex allows them.
  assert.equal(isSafeVibeArg('--version'), false);
  assert.equal(isSafeVibeArg(''), false);
  assert.equal(isSafeVibeArg('a b'), false);
  assert.equal(isSafeVibeArg('bad;cmd'), false);
  assert.equal(isSafeVibeArg(123), false);
  assert.equal(isSafeVibeArg('x'.repeat(200)), false);

  assert.doesNotThrow(() => assertSafeVibeArgs(['--version']));
  assert.doesNotThrow(() => assertSafeVibeArgs(['-p', 'prompt', '@scope/pkg']));
  assert.throws(() => assertSafeVibeArgs(['bad;cmd']), /invalid vibe argument/);
  assert.throws(() => assertSafeVibeArgs(['']), /invalid vibe argument/);
  assert.throws(() => assertSafeVibeArgs(['a b']), /invalid vibe argument/);
  assert.throws(() => assertSafeVibeArgs([123]), /invalid vibe argument/);
  assert.throws(() => assertSafeVibeArgs(['x'.repeat(201)]), /invalid vibe argument/);
});

test('resolveVibeAcpBin and resolveVibeBin honor env override, PATH, ~/.local/bin, then defaults', () => {
  // Env override wins without touching the filesystem.
  let probes = 0;
  const countingExists = () => { probes += 1; return false; };
  assert.equal(resolveVibeAcpBin({ envBin: '/custom/vibe-acp', existsSyncImpl: countingExists }), '/custom/vibe-acp');
  assert.equal(resolveVibeBin({ envBin: '/custom/vibe', existsSyncImpl: countingExists }), '/custom/vibe');
  assert.equal(probes, 0);

  // PATH directories are searched before ~/.local/bin.
  assert.equal(
    resolveVibeAcpBin({
      platform: 'linux',
      pathVar: '/a:/b',
      home: '/home/u',
      envBin: '',
      existsSyncImpl: (p) => p === '/b/vibe-acp',
    }),
    '/b/vibe-acp',
  );
  assert.equal(
    resolveVibeAcpBin({
      platform: 'linux',
      pathVar: '',
      home: '/home/u',
      envBin: '',
      existsSyncImpl: (p) => p === '/home/u/.local/bin/vibe-acp',
    }),
    '/home/u/.local/bin/vibe-acp',
  );

  // Defaults when nothing is found.
  assert.equal(
    resolveVibeAcpBin({ platform: 'linux', pathVar: '/a', home: '/home/u', envBin: '', existsSyncImpl: () => false }),
    'vibe-acp',
  );
  assert.equal(
    resolveVibeAcpBin({ platform: 'win32', pathVar: '', home: 'C:\\Users\\u', envBin: '', existsSyncImpl: () => false }),
    'vibe-acp.exe',
  );
  assert.equal(
    resolveVibeBin({ platform: 'linux', pathVar: '', home: '/home/u', envBin: '', existsSyncImpl: () => false }),
    'vibe',
  );

  // Windows: ';' split, .exe preferred, .cmd/.bat fallbacks.
  assert.equal(
    resolveVibeAcpBin({
      platform: 'win32',
      pathVar: 'C:\\a;C:\\b',
      home: 'C:\\Users\\u',
      envBin: '',
      existsSyncImpl: (p) => p === 'C:\\b\\vibe-acp.cmd',
    }),
    'C:\\b\\vibe-acp.cmd',
  );
  assert.equal(
    resolveVibeBin({
      platform: 'win32',
      pathVar: 'C:\\a',
      home: 'C:\\Users\\u',
      envBin: '',
      existsSyncImpl: (p) => p === 'C:\\a\\vibe.exe',
    }),
    'C:\\a\\vibe.exe',
  );
});

test('unwrapWindowsShim resolves sibling exes and JS shims for vibe binaries', () => {
  // Non-shim commands pass through untouched.
  assert.equal(unwrapWindowsShim('/usr/bin/vibe-acp'), null);
  assert.equal(unwrapWindowsShim(''), null);

  // Sibling exe next to the .cmd shim wins (vibe-acp.exe before vibe.exe).
  assert.deepEqual(
    unwrapWindowsShim('C:\\tools\\vibe-acp.cmd', {
      existsSyncImpl: (p) => p === 'C:\\tools\\vibe-acp.exe',
      readFileSyncImpl: () => { throw new Error('must not read'); },
    }),
    { command: 'C:\\tools\\vibe-acp.exe', prefixArgs: [] },
  );

  // JS shim: %~dp0% is expanded and the .js is run through node.
  assert.deepEqual(
    unwrapWindowsShim('C:\\tools\\vibe-acp.cmd', {
      existsSyncImpl: (p) => p === 'C:\\tools\\node\\vibe-acp.js',
      readFileSyncImpl: () => '@echo off\r\n"%~dp0\\node\\vibe-acp.js" %*\r\n',
      nodeBin: '/node',
    }),
    { command: '/node', prefixArgs: ['C:\\tools\\node\\vibe-acp.js'] },
  );

  // Unresolvable shim returns null.
  assert.equal(
    unwrapWindowsShim('C:\\tools\\vibe-acp.cmd', {
      existsSyncImpl: () => false,
      readFileSyncImpl: () => { throw new Error('gone'); },
    }),
    null,
  );
});

test('resolveVibeAcpSpawn and resolveVibeSpawn unwrap shims and flag .cmd shell usage', () => {
  assert.deepEqual(
    resolveVibeAcpSpawn(() => '/usr/bin/vibe-acp', { platform: 'linux', unwrapShim: () => null }),
    { command: '/usr/bin/vibe-acp', prefixArgs: [], shell: false },
  );
  assert.deepEqual(
    resolveVibeAcpSpawn(() => 'C:\\vibe\\vibe-acp.cmd', {
      platform: 'win32',
      unwrapShim: () => ({ command: 'C:\\vibe\\vibe-acp.exe', prefixArgs: [] }),
    }),
    { command: 'C:\\vibe\\vibe-acp.exe', prefixArgs: [], shell: false },
  );
  assert.deepEqual(
    resolveVibeAcpSpawn(() => 'C:\\vibe\\vibe-acp.cmd', { platform: 'win32', unwrapShim: () => null }),
    { command: 'C:\\vibe\\vibe-acp.cmd', prefixArgs: [], shell: true },
  );
  assert.deepEqual(
    resolveVibeSpawn(() => '/usr/bin/vibe', { platform: 'linux', unwrapShim: () => null }),
    { command: '/usr/bin/vibe', prefixArgs: [], shell: false },
  );
});

test('spawnVibeAgent spawns vibe-acp with no subcommand through spawnAcpProcess', () => {
  const captured = [];
  const proc = new EventEmitter();
  proc.stdin = new PassThrough();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.kill = () => {};

  const result = spawnVibeAgent({
    cwd: '/repo',
    platform: 'linux',
    resolveBin: () => '/home/u/.local/bin/vibe-acp',
    spawnImpl: (cmd, args, opts) => {
      captured.push({ cmd, args, opts });
      return proc;
    },
  });

  assert.equal(captured.length, 1);
  assert.equal(captured[0].cmd, '/home/u/.local/bin/vibe-acp');
  assert.deepEqual(captured[0].args, []); // standalone binary: no `acp` subcommand
  assert.equal(captured[0].opts.cwd, '/repo');
  assert.equal(result.proc, proc);
  assert.equal(result.command, '/home/u/.local/bin/vibe-acp');
  assert.ok(result.client);
  assert.equal(typeof result.getStderr, 'function');

  // Windows .cmd resolution falls back to shell: true when no shim unwraps.
  const winCaptured = [];
  const winProc = new EventEmitter();
  winProc.stdin = new PassThrough();
  winProc.stdout = new PassThrough();
  winProc.stderr = new PassThrough();
  winProc.kill = () => {};
  spawnVibeAgent({
    cwd: '/repo',
    platform: 'win32',
    resolveBin: () => 'C:\\vibe\\vibe-acp.cmd',
    spawnImpl: (cmd, args, opts) => {
      winCaptured.push({ cmd, args, opts });
      return winProc;
    },
  });
  assert.equal(winCaptured[0].opts.shell, true);
});

test('killVibeProcess re-exports the shared process-tree killer', () => {
  assert.equal(killVibeProcess, killProcessTree);
});

test('vibeDataDir honors VIBE_HOME and defaults to ~/.vibe', () => {
  const prev = process.env.VIBE_HOME;
  try {
    delete process.env.VIBE_HOME;
    assert.equal(vibeDataDir(), `${process.env.HOME}/.vibe`);
    process.env.VIBE_HOME = '/tmp/vibe-home';
    assert.equal(vibeDataDir(), '/tmp/vibe-home');
  } finally {
    if (prev === undefined) delete process.env.VIBE_HOME;
    else process.env.VIBE_HOME = prev;
  }
});

test('parseJsonOutput handles log prefixes, trailing logs, and invalid payloads', () => {
  assert.deepEqual(parseJsonOutput('{"ok":true}'), { ok: true });
  assert.deepEqual(
    parseJsonOutput('[INFO] starting\n[warn] deprecated flag\n[{"name":"lint"}]'),
    [{ name: 'lint' }],
  );
  assert.deepEqual(
    parseJsonOutput('[INFO] boot\n{"msg":"[not closed"}\n[INFO] done'),
    { msg: '[not closed' },
  );

  assert.throws(() => parseJsonOutput('   '), /no output/);
  assert.throws(() => parseJsonOutput('[INFO] nothing here'), /no JSON/);
  assert.throws(() => parseJsonOutput('[123] starting\n[warn] failed'), /no JSON/);
});

function spawnWith({ stdoutChunks = [], stderrChunks = [], code = 0, error = null }) {
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.killed = false;
  proc.kill = () => { proc.killed = true; };
  queueMicrotask(() => {
    if (error) {
      proc.emit('error', error);
      return;
    }
    for (const c of stdoutChunks) proc.stdout.emit('data', c);
    for (const c of stderrChunks) proc.stderr.emit('data', c);
    proc.emit('close', code);
  });
  return proc;
}

test('runVibeCommand enforces arg safety, maxBuffer, and surfaces exit codes', async () => {
  let capturedArgs = null;
  const okOut = await runVibeCommand(['--version'], {
    resolveBin: () => 'vibe',
    spawnImpl: (_cmd, args) => {
      capturedArgs = args;
      return spawnWith({ stdoutChunks: ['vibe 3.2.9\n'] });
    },
  });
  assert.deepEqual(capturedArgs, ['--version']);
  assert.equal(okOut, 'vibe 3.2.9\n');

  // Unsafe args fail before any spawn happens.
  await assert.rejects(
    runVibeCommand(['bad;cmd'], {
      resolveBin: () => 'vibe',
      spawnImpl: () => { throw new Error('must not spawn'); },
    }),
    /invalid vibe argument/,
  );

  let killedStdout = false;
  await assert.rejects(
    runVibeCommand(['--version'], {
      maxBuffer: 16,
      resolveBin: () => 'vibe',
      spawnImpl: () => {
        const proc = spawnWith({ stdoutChunks: ['1234567890', '1234567890'] });
        const origKill = proc.kill;
        proc.kill = () => { killedStdout = true; origKill(); };
        return proc;
      },
    }),
    /stdout exceeded maxBuffer/,
  );
  assert.equal(killedStdout, true);

  await assert.rejects(
    runVibeCommand(['--version'], {
      resolveBin: () => 'vibe',
      spawnImpl: () => spawnWith({ stderrChunks: ['boom'], code: 1 }),
    }),
    /vibe --version failed: boom/,
  );
});

test('isVibeAvailable is true on exit 0 and false on failure or spawn error', async () => {
  assert.equal(await isVibeAvailable({
    resolveBin: () => 'vibe',
    spawnImpl: () => spawnWith({ stdoutChunks: ['vibe 3.2.9\n'] }),
  }), true);
  assert.equal(await isVibeAvailable({
    resolveBin: () => 'vibe',
    spawnImpl: () => spawnWith({ code: 1 }),
  }), false);
  assert.equal(await isVibeAvailable({
    resolveBin: () => 'vibe',
    spawnImpl: () => spawnWith({ error: new Error('ENOENT') }),
  }), false);
});

test('createVibeTerminalOutput streams byte-offset deltas for _meta.tool_name shell calls', () => {
  const emitted = [];
  const terminal = createVibeTerminalOutput((method, params) => emitted.push({ method, params }));

  // Non-shell tool call or missing command label is ignored.
  terminal.update({ sessionUpdate: 'tool_call', toolCallId: 'r1', kind: 'read', rawInput: { path: 'a.js' } }, 1);
  terminal.update({ sessionUpdate: 'tool_call', toolCallId: 'e1', kind: 'execute', rawInput: {} }, 1);
  assert.equal(emitted.length, 0);

  // Shell call detected via _meta.tool_name even without kind.
  terminal.update({
    sessionUpdate: 'tool_call',
    toolCallId: 'sh-0',
    _meta: { tool_name: 'bash' },
    rawInput: { command: 'ls' },
    status: 'in_progress',
  }, 1);
  assert.equal(emitted[0].method, 'item/started');
  assert.equal(emitted[0].params.item.command, 'ls');
  emitted.length = 0;
  terminal.finishTurn(1, 'interrupted');
  emitted.length = 0;

  terminal.update({
    sessionUpdate: 'tool_call',
    toolCallId: 'sh-1',
    kind: 'execute',
    _meta: { tool_name: 'bash' },
    rawInput: { command: 'echo €' },
    status: 'in_progress',
  }, 1);
  terminal.update({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'sh-1',
    status: 'in_progress',
    rawOutput: { output: 'line1\n' },
  }, 1);
  terminal.update({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'sh-1',
    status: 'in_progress',
    rawOutput: { output: 'line1\n' }, // duplicate snapshot emits no delta
  }, 1);
  terminal.update({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'sh-1',
    status: 'completed',
    content: [{ type: 'content', content: { text: 'line1\nline2 €\n' } }],
    rawOutput: { exit_code: 0 },
  }, 1);

  // Updates after completion are ignored for the same toolCallId.
  terminal.update({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'sh-1',
    status: 'completed',
    rawOutput: 'ignored',
  }, 1);

  assert.deepEqual(emitted, [
    { method: 'item/started', params: { turnId: 1, item: { id: 'sh-1', type: 'commandExecution', command: 'echo €' } } },
    { method: 'item/commandExecution/outputDelta', params: { itemId: 'sh-1', turnId: 1, delta: 'line1\n' } },
    { method: 'item/commandExecution/outputDelta', params: { itemId: 'sh-1', turnId: 1, delta: 'line2 €\n' } },
    { method: 'item/completed', params: { turnId: 1, item: { id: 'sh-1', type: 'commandExecution', command: 'echo €', status: 'completed', exitCode: 0 } } },
  ]);

  // finishTurn flushes any active command for that turnId.
  emitted.length = 0;
  terminal.update({
    sessionUpdate: 'tool_call',
    toolCallId: 'sh-2',
    kind: 'execute',
    _meta: { tool_name: 'bash' },
    rawInput: { command: 'sleep 1' },
    status: 'in_progress',
    rawOutput: 'running...',
  }, 2);
  terminal.finishTurn(2, 'interrupted');
  assert.deepEqual(emitted.map((e) => e.method), ['item/started', 'item/commandExecution/outputDelta', 'item/completed']);
  assert.equal(emitted[2].params.item.status, 'interrupted');
});
