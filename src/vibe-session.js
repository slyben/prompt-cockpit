// Long-lived Mistral Vibe session via the standalone `vibe-acp` binary
// (newline-delimited JSON-RPC 2.0 over stdio). Mirrors antigravity-session.js
// so session-registry.js can drive it through the same handle contract.
//
// vibe-acp differences from `agy acp` (probed live on vibe 3.2.9, see
// /tmp/vibe-integration-findings.md):
// - Config option ids are 'mode', 'model', 'thinking' (antigravity used
//   'thought_level' for effort). Effort maps to the 'thinking' option, and
//   each 'model' option carries its own _meta.thinking_levels, which becomes
//   that model's supportedEfforts in the supportedModels() catalog.
// - session/request_permission params carry toolCall with ONLY toolCallId;
//   the name/rawInput/title/kind live on the earlier 'tool_call'
//   session/update notification (tool name in _meta.tool_name). This module
//   keeps a toolCallId -> toolCall map, merges it in handlePermission so the
//   git-guard / command-rules checks still see the command, and drops entries
//   when the tool call completes.
// - session/load can fail with JSON-RPC error code -31011 ("This session is
//   open in another Vibe window"); it is re-thrown as a clear Error so the
//   resume UI can explain it.
// - Modes are vibe-native (ask / accept-edits / smart-approve / auto-approve);
//   cockpitToVibeMode/vibeToCockpitMode translate at the boundary. Vibe has no
//   plan mode (cockpit 'plan' maps to vibe 'ask').
// - close() requests 'session/close' before killing the process (releases the
//   session so another Vibe window can load it); interrupt() notifies
//   'session/cancel'.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { spawnVibeAgent, killVibeProcess } from './vibe-acp.js';
import {
  vibeUpdateToMessages,
  turnResultMessage,
  pickPermissionOption,
  vibePermissionAction,
  cockpitToVibeMode,
  vibeToCockpitMode,
  contextUsageFromVibeUpdate,
  usageFromVibeResult,
} from './vibe-messages.js';
import { createVibeTerminalOutput } from './vibe-terminal-output.js';
import { createVibeExtensions } from './vibe-extensions.js';
import { createVibeTranscript, registerVibeTranscript, unregisterVibeTranscript } from './vibe-live-transcripts.js';
import { getChildTracker } from './child-tracker.js';
import { evaluateGitGuardCommand, guardDeniedMessage, shellCommandFromToolInput } from './git-commit-guard.js';
import { createResultEpochTracker } from './result-epoch.js';
import { rootFolderGuard } from './root-folder-guard.js';
import { commandDenial, commandConfirmation } from './command-rules.js';
import { pullGuardDenial, blockedCommandMessage } from './git-pull-guard.js';

const PACKAGE_VERSION = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version;

const CLIENT_INFO = { name: 'prompt-cockpit', version: PACKAGE_VERSION };

// JSON-RPC error code vibe-acp returns from session/load when another vibe
// process holds the session open. acp-client does not preserve the code on
// the rejected Error, so also match the probed message text.
export function isSessionOpenElsewhereError(err) {
  if (!err) return false;
  if (err.code === -31011 || err?.error?.code === -31011) return true;
  return /open in another vibe window/i.test(String(err.message || err));
}

export function cockpitMcpServers(cockpitMcp) {
  if (!cockpitMcp) return [];
  return [
    {
      type: 'http',
      name: 'cockpit',
      url: cockpitMcp.url,
      headers: [{ name: 'Authorization', value: `Bearer ${cockpitMcp.token}` }],
    },
  ];
}

function unsupported(name) {
  return async () => {
    throw new Error(`${name} is not supported on Vibe sessions`);
  };
}

function readConfigValue(configOptions, id) {
  if (!Array.isArray(configOptions)) return null;
  const opt = configOptions.find((o) => o && o.id === id);
  return opt?.currentValue || null;
}

// Vibe keeps thinking levels per model: each 'model' config option carries
// _meta.thinking_levels, which becomes that model's supportedEfforts.
function configModelsToCatalog(configOptions) {
  if (!Array.isArray(configOptions)) return [];
  const modelOpt = configOptions.find((o) => o && o.id === 'model');
  if (!Array.isArray(modelOpt?.options)) return [];
  return modelOpt.options
    .filter((o) => o && typeof o.value === 'string' && o.value)
    .map((o) => ({
      value: o.value,
      displayName: o.name || o.value,
      description: o.description || '',
      resolvedModel: o.value,
      supportedEfforts: Array.isArray(o?._meta?.thinking_levels)
        ? o._meta.thinking_levels.filter((l) => typeof l === 'string' && l)
        : null,
    }));
}

export function startVibeSession({
  cwd,
  resume,
  model,
  effort,
  permissionMode,
  turnIndexOffset = 0,
  onMessage,
  onTerminalOutput,
  onStateChange,
  onError,
  onApprovalRequest,
  onQueueChange,
  connectImpl = spawnVibeAgent,
  extensionsImpl,
  cockpitMcp,
  tracker = getChildTracker(),
}) {
  const extensions = extensionsImpl || createVibeExtensions({ cwd });
  const transcript = createVibeTranscript();
  let trackedPid = null;
  // Called from the child's own exit/error and from close(); idempotent so the
  // second caller cannot drop a ref another holder still needs.
  function releaseTracked() {
    if (trackedPid == null) return;
    const pid = trackedPid;
    trackedPid = null;
    tracker.release({ pid }).catch(() => {});
  }
  let currentMode = permissionMode || 'default';
  let currentModel = model || null;
  let currentEffort = effort || null;
  let configOptions = [];
  let sessionId = resume || null;
  let turnCounter = turnIndexOffset;
  let closed = false;
  let initialized = false;
  let connection = null;
  let suppressingReplay = false;
  let promptInFlight = false;
  let pumping = false;
  let lastContextUsage = null;
  const pending = []; // [{ text, queueId, epoch }]
  const pendingApprovals = new Map();
  let approvalSeq = 0;
  // toolCallId -> { name, rawInput, title, kind } from 'tool_call' updates;
  // session/request_permission only carries toolCallId, so the guards and the
  // approval popup recover the command from here.
  const toolCalls = new Map();
  const resultEpoch = createResultEpochTracker();
  const terminal = onTerminalOutput && createVibeTerminalOutput(onTerminalOutput);

  let resolveReady;
  let rejectReady;
  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  ready.catch(() => {});

  function queueSnapshot() {
    return pending.map(({ queueId, text }) => ({ id: queueId, text }));
  }

  function emitQueueChange() {
    onQueueChange?.(queueSnapshot());
  }

  function applyConfigOptions(next) {
    if (!Array.isArray(next)) return;
    configOptions = next;
    const m = readConfigValue(next, 'model');
    if (m) currentModel = m;
    const e = readConfigValue(next, 'thinking');
    if (e) currentEffort = e;
    const mode = readConfigValue(next, 'mode');
    if (mode && mode !== cockpitToVibeMode(currentMode)) {
      currentMode = vibeToCockpitMode(mode);
    }
  }

  function trackToolCall(update) {
    const id = update?.toolCallId;
    if (!id) return;
    if (update.sessionUpdate === 'tool_call') {
      toolCalls.set(id, {
        name: update?._meta?.tool_name || update?.name || update?.toolName || '',
        rawInput: update?.rawInput ?? update?.args,
        title: update?.title,
        kind: update?.kind,
      });
    } else if (update.sessionUpdate === 'tool_call_update') {
      const prev = toolCalls.get(id);
      if (prev) {
        toolCalls.set(id, {
          name: update?._meta?.tool_name || prev.name,
          rawInput: update.rawInput ?? prev.rawInput,
          title: update?.title || prev.title,
          kind: update?.kind || prev.kind,
        });
      }
    }
    if (update.status === 'completed' || update.status === 'failed' || update.status === 'cancelled') {
      toolCalls.delete(id);
    }
  }

  function cancelPendingApprovals() {
    for (const [id, entry] of pendingApprovals) {
      pendingApprovals.delete(id);
      entry.resolve({ outcome: { outcome: 'cancelled' } });
    }
  }

  onStateChange('starting');

  (async () => {
    try {
      connection = connectImpl({ cwd });
      const { client, proc } = connection;
      // So shutdown() and the next start's orphan reaper can find the agent.
      trackedPid = proc?.pid ?? null;
      if (trackedPid != null) {
        tracker.retain({ pid: trackedPid, provider: 'vibe', command: connection.command }).catch(() => {});
      }

      function fail(err) {
        if (closed) return;
        closed = true;
        rejectReady(err);
        cancelPendingApprovals();
        client.rejectAll(err);
        killVibeProcess(proc);
        unregisterVibeTranscript(sessionId, transcript);
        onStateChange('error');
        onError(err);
      }

      proc?.on('exit', (code) => {
        releaseTracked();
        fail(new Error(`vibe-acp exited ${code}${connection.getStderr?.() ? `: ${connection.getStderr()}` : ''}`));
      });
      proc?.on('error', (err) => {
        releaseTracked();
        fail(err);
      });

      client.onNotification((method, params) => {
        if (method !== 'session/update') return;
        const update = params?.update || (params?.sessionUpdate ? params : null);
        if (!update) return;

        if (update.sessionUpdate === 'available_commands_update') {
          extensions.setAvailableCommands(update.availableCommands || []);
          onMessage({
            type: 'system',
            subtype: 'commands_changed',
            commands: update.availableCommands || [],
          });
          return;
        }

        if (update.sessionUpdate === 'config_option_update') {
          const prevMode = currentMode;
          applyConfigOptions(update.configOptions);
          if (initialized && currentMode !== prevMode) {
            onMessage({
              type: 'system',
              subtype: 'status',
              session_id: sessionId,
              permissionMode: currentMode,
            });
          }
          return;
        }

        if (update.sessionUpdate === 'usage_update') {
          const ctx = contextUsageFromVibeUpdate(update);
          if (ctx) lastContextUsage = ctx;
          return;
        }

        trackToolCall(update);

        if (suppressingReplay) {
          for (const message of vibeUpdateToMessages(update, resume, { model: currentModel })) {
            transcript.add(message);
          }
          return;
        }

        if (promptInFlight) terminal?.update(update, turnCounter);
        if (update.sessionUpdate === 'user_message_chunk') return;

        for (const message of vibeUpdateToMessages(update, sessionId, { model: currentModel })) {
          transcript.add(message);
          resultEpoch.stamp(message);
          onMessage(message);
        }
      });

      client.onRequest('session/request_permission', (params) => handlePermission(params));

      const initResult = await client.request('initialize', {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: CLIENT_INFO,
      });
      if (closed) {
        rejectReady(new Error('session closed'));
        return;
      }

      const supportsHttpMcp = Boolean(
        initResult?.agentCapabilities?.mcpCapabilities?.http
        ?? initResult?.agentCapabilities?.mcp_capabilities?.http,
      );
      const mcpServers = supportsHttpMcp ? cockpitMcpServers(cockpitMcp) : [];

      if (resume) {
        suppressingReplay = true;
        try {
          let loaded;
          try {
            loaded = await client.request('session/load', { sessionId: resume, cwd, mcpServers });
          } catch (err) {
            if (isSessionOpenElsewhereError(err)) {
              throw new Error(
                `Cannot resume Vibe session ${resume}: the session is open in another Vibe window. `
                + 'Close it there first (session/close or the other window\'s exit), then retry.',
              );
            }
            throw err;
          }
          // session/load results carry no sessionId - keep the requested id.
          sessionId = loaded?.sessionId || resume;
          applyConfigOptions(loaded?.configOptions);
        } finally {
          suppressingReplay = false;
        }
      } else {
        const created = await client.request('session/new', { cwd, mcpServers });
        sessionId = created?.sessionId || sessionId;
        applyConfigOptions(created?.configOptions);
      }

      if (model) {
        const res = await client.request('session/set_config_option', {
          sessionId,
          configId: 'model',
          value: model,
        });
        applyConfigOptions(res?.configOptions);
        currentModel = model;
      }

      if (effort) {
        // A saved effort the chosen model does not offer must not stop the
        // session: keep the level Vibe reported.
        try {
          const res = await client.request('session/set_config_option', {
            sessionId,
            configId: 'thinking',
            value: effort,
          });
          applyConfigOptions(res?.configOptions);
          currentEffort = effort;
        } catch (err) {
          console.warn(`vibe: effort "${effort}" not applied: ${err.message || err}`);
          currentEffort = readConfigValue(configOptions, 'thinking');
        }
      }

      // Always sent, 'default' included: Vibe's own default policy comes from
      // the user's config and may run tools without asking Cockpit.
      const startMode = permissionMode || 'default';
      const modeRes = await client.request('session/set_config_option', {
        sessionId,
        configId: 'mode',
        value: cockpitToVibeMode(startMode),
      });
      currentMode = startMode;
      applyConfigOptions(modeRes?.configOptions);

      if (closed) {
        rejectReady(new Error('session closed'));
        return;
      }
      initialized = true;
      registerVibeTranscript(sessionId, transcript);
      onMessage({
        type: 'system',
        subtype: 'init',
        session_id: sessionId,
        model: currentModel,
        cwd,
        permissionMode: currentMode,
        effort: currentEffort,
      });
      if (lastContextUsage) {
        onMessage({
          type: 'assistant',
          session_id: sessionId,
          message: {
            role: 'assistant',
            model: currentModel || undefined,
            content: [],
          },
          _contextUsage: lastContextUsage,
        });
      }
      onStateChange(pending.length > 0 || promptInFlight ? 'running' : 'idle');
      resolveReady();
    } catch (err) {
      rejectReady(err);
      if (closed) return;
      closed = true;
      cancelPendingApprovals();
      connection?.client?.rejectAll(err);
      if (connection?.proc) killVibeProcess(connection.proc);
      onStateChange('error');
      onError(err);
    }
  })();

  function enqueueApproval(requestId, options, payload) {
    if (closed || !onApprovalRequest) return Promise.resolve({ outcome: { outcome: 'cancelled' } });
    const prev = pendingApprovals.get(requestId);
    if (prev) {
      pendingApprovals.delete(requestId);
      prev.resolve({ outcome: { outcome: 'cancelled' } });
    }
    return new Promise((resolve) => {
      pendingApprovals.set(requestId, { resolve, options });
      onApprovalRequest({ requestId, ...payload });
    });
  }

  async function handlePermission(params) {
    // vibe-acp sends only { toolCallId }; merge the details tracked from the
    // 'tool_call' session/update notification so the guards see the command.
    const tracked = toolCalls.get(params?.toolCall?.toolCallId) || {};
    // A sub-agent's request carries the call itself; unset fields must not
    // blank what was tracked.
    const sent = Object.fromEntries(Object.entries(params?.toolCall || {}).filter(([, v]) => v != null));
    const toolCall = { ...tracked, ...sent };
    if (!toolCall.name && sent._meta?.tool_name) toolCall.name = sent._meta.tool_name;
    const options = params.options || [];
    const command = shellCommandFromToolInput(toolCall.rawInput || toolCall.args)
      || shellCommandFromToolInput(toolCall);
    const toolCwd = (typeof toolCall.rawInput?.cwd === 'string' && toolCall.rawInput.cwd)
      || (typeof toolCall.args?.cwd === 'string' && toolCall.args.cwd)
      || cwd;
    const commandTool = toolCall.kind === 'execute'
      || /^(bash|shell|exec|command|terminal|run_command)$/i.test(toolCall.name || toolCall.toolName || '')
      || Boolean(command);

    if (commandTool && command) {
      const rootDenial = await rootFolderGuard(command, toolCwd);
      if (rootDenial) {
        onMessage({ ...guardDeniedMessage(sessionId, rootDenial), decision_reason: rootDenial });
        const optionId = pickPermissionOption(options, false);
        return { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } };
      }
    }
    const blocked = commandTool && command ? await commandDenial(command) : null;
    if (blocked) {
      onMessage({ ...guardDeniedMessage(sessionId, blocked), decision_reason: blocked });
      const optionId = pickPermissionOption(options, false);
      return { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } };
    }
    const pullDenial = commandTool && command ? await pullGuardDenial(command) : null;
    if (pullDenial) {
      onMessage({ ...blockedCommandMessage(command, pullDenial), session_id: sessionId });
      const optionId = pickPermissionOption(options, false);
      return { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } };
    }
    if (commandTool && command) {
      let guardResult;
      try {
        guardResult = await evaluateGitGuardCommand(command, toolCwd);
      } catch (err) {
        guardResult = { blocked: true, reason: `Cockpit could not read its git guard settings: ${err.message || err}` };
      }
      if (guardResult.blocked) {
        onMessage(guardDeniedMessage(sessionId, guardResult.reason));
        const optionId = pickPermissionOption(options, false);
        return { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } };
      }
    }

    const confirmation = commandTool && command ? await commandConfirmation(command, toolCwd) : null;
    if (confirmation) {
      const { denial: _refusal, ...prompt } = confirmation;
      approvalSeq += 1;
      const requestId = toolCall.toolCallId || `git-push-${approvalSeq}`;
      return enqueueApproval(requestId, options, {
        approvalKind: 'git-push',
        ...prompt,
        input: { command, cwd: toolCwd },
      });
    }

    const action = vibePermissionAction(currentMode, toolCall);
    if (action === 'allow' || action === 'deny') {
      const optionId = pickPermissionOption(options, action === 'allow');
      return { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } };
    }

    approvalSeq += 1;
    const requestId = toolCall.toolCallId || `perm-${approvalSeq}`;
    return enqueueApproval(requestId, options, {
      toolName: toolCall.name || toolCall.toolName || toolCall.title || 'tool',
      input: toolCall.rawInput || toolCall.args || toolCall,
      title: toolCall.title,
      displayName: toolCall.name || toolCall.toolName || toolCall.title,
    });
  }

  async function runTurn(entry) {
    await ready;
    let didConsume = false;
    const consume = () => {
      if (didConsume) return { meta: null, stale: false };
      didConsume = true;
      return resultEpoch.consume(entry);
    };
    if (closed || !connection || entry.epoch !== resultEpoch.epoch) {
      consume();
      return;
    }

    turnCounter += 1;
    transcript.add({ type: 'user', session_id: sessionId, message: { role: 'user', content: entry.text } });
    onMessage({
      type: 'user',
      message: { role: 'user', content: entry.text },
      parent_tool_use_id: null,
      turnIndex: turnCounter,
      queueId: entry.queueId,
      _cockpitEpoch: entry.epoch,
      _cockpitQueueId: entry.queueId,
    });

    promptInFlight = true;
    let terminalStatus = 'failed';
    try {
      const result = await connection.client.request('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: entry.text }],
      });
      const usage = usageFromVibeResult(result);
      if (usage || lastContextUsage) {
        const usageMsg = {
          type: 'assistant',
          session_id: sessionId,
          message: {
            role: 'assistant',
            model: currentModel || undefined,
            usage: usage || undefined,
            content: [],
          },
          ...(lastContextUsage ? { _contextUsage: lastContextUsage } : {}),
        };
        resultEpoch.stamp(usageMsg);
        onMessage(usageMsg);
      }

      const consumed = consume();
      const stopReason = result?.stopReason || 'end_turn';
      terminalStatus = stopReason === 'end_turn' ? 'finished' : stopReason;
      const msg = turnResultMessage(sessionId, stopReason);
      resultEpoch.applyResultStamp(msg, consumed);
      onMessage(msg);
    } catch (err) {
      const consumed = consume();
      if (!closed) {
        const errMsg = {
          type: 'result',
          subtype: 'error',
          is_error: true,
          session_id: sessionId,
          num_turns: 1,
          error: (err && err.message) || String(err),
        };
        resultEpoch.applyResultStamp(errMsg, consumed);
        onMessage(errMsg);
      }
    } finally {
      lastContextUsage = null;
      promptInFlight = false;
      terminal?.finishTurn(turnCounter, terminalStatus);
      if (!closed && pending.length === 0) onStateChange('idle');
    }
  }

  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      while (!closed && pending.length > 0) {
        const next = pending.shift();
        emitQueueChange();
        await runTurn(next);
      }
    } finally {
      pumping = false;
    }
  }

  function pushInput(text, { queueId = randomUUID() } = {}) {
    if (closed) throw new Error('session closed');
    const meta = resultEpoch.push(queueId);
    const entry = { text, queueId: meta.queueId, epoch: meta.epoch };
    pending.push(entry);
    emitQueueChange();
    onStateChange('running');
    void pump();
    return queueId;
  }

  function listQueue() { return queueSnapshot(); }

  function removeQueued(id) {
    const idx = pending.findIndex((item) => item.queueId === id);
    if (idx < 0) return false;
    const [removed] = pending.splice(idx, 1);
    resultEpoch.remove(removed.queueId);
    emitQueueChange();
    if (!promptInFlight && pending.length === 0 && !closed) onStateChange('idle');
    return true;
  }

  function reorderQueue(ids) {
    if (!Array.isArray(ids) || ids.length !== pending.length) return false;
    const byId = new Map(pending.map((item) => [item.queueId, item]));
    const reordered = [];
    for (const id of ids) {
      const item = byId.get(id);
      if (!item) return false;
      byId.delete(id);
      reordered.push(item);
    }
    pending.splice(0, pending.length, ...reordered);
    resultEpoch.reorderTail(ids);
    emitQueueChange();
    return true;
  }

  async function sendNow(id) {
    const idx = pending.findIndex((item) => item.queueId === id);
    if (idx < 0) return false;
    const [item] = pending.splice(idx, 1);
    pending.unshift(item);
    resultEpoch.reorderTail(pending.map((item) => item.queueId));
    emitQueueChange();
    return true;
  }

  function resolveApproval(requestId, decision) {
    const entry = pendingApprovals.get(requestId);
    if (!entry) return false;
    pendingApprovals.delete(requestId);
    const allow = Boolean(decision && (decision.behavior === 'allow' || decision.allow === true));
    const optionId = pickPermissionOption(entry.options, allow);
    entry.resolve({
      outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' },
    });
    return true;
  }

  async function setMode(nextMode) {
    await ready;
    if (closed || !connection) throw new Error('session closed');
    const res = await connection.client.request('session/set_config_option', {
      sessionId,
      configId: 'mode',
      value: cockpitToVibeMode(nextMode),
    });
    applyConfigOptions(res?.configOptions);
    currentMode = nextMode;
    return currentMode;
  }

  async function setModel(nextModel) {
    await ready;
    if (closed || !connection) throw new Error('session closed');
    const res = await connection.client.request('session/set_config_option', {
      sessionId,
      configId: 'model',
      value: nextModel,
    });
    applyConfigOptions(res?.configOptions);
    currentModel = nextModel;
    return currentModel;
  }

  async function setEffort(nextEffort) {
    await ready;
    if (closed || !connection) throw new Error('session closed');
    if (!nextEffort) return currentEffort;
    const res = await connection.client.request('session/set_config_option', {
      sessionId,
      configId: 'thinking',
      value: nextEffort,
    });
    applyConfigOptions(res?.configOptions);
    currentEffort = nextEffort;
    return currentEffort;
  }

  async function interrupt() {
    for (const item of pending) resultEpoch.remove(item.queueId);
    resultEpoch.forceIdle();
    if (pending.length > 0) {
      pending.length = 0;
      emitQueueChange();
    }
    cancelPendingApprovals();
    if (connection && sessionId) {
      connection.client.notify('session/cancel', { sessionId });
    }
    if (!closed) onStateChange('idle');
  }

  function close() {
    if (closed) return;
    closed = true;
    rejectReady(new Error('session closed'));
    cancelPendingApprovals();
    if (connection) {
      if (sessionId) {
        connection.client.request('session/close', { sessionId }, { timeoutMs: 1500 }).catch(() => {});
      }
      connection.client.rejectAll(new Error('session closed'));
      killVibeProcess(connection.proc);
    }
    releaseTracked();
    unregisterVibeTranscript(sessionId, transcript);
    onStateChange('closed');
  }

  function forceIdle() {
    interrupt();
  }

  return {
    turns: resultEpoch,
    pushInput,
    listQueue,
    removeQueued,
    reorderQueue,
    sendNow,
    close,
    interrupt,
    forceIdle,
    setMode,
    resolveApproval,
    getMode: () => currentMode,
    query: {
      setPermissionMode: setMode,
      setModel,
      setEffort,
      supportedModels: async () => configModelsToCatalog(configOptions),
      supportedCommands: () => extensions.supportedCommands(),
      supportedAgents: async () => [],
      mcpServerStatus: () => extensions.mcpServerStatus(),
      toggleMcpServer: (name, enabled) => extensions.toggleMcpServer(name, enabled),
      reconnectMcpServer: unsupported('reconnectMcpServer'),
      listPlugins: () => extensions.listPlugins(),
      setPluginEnabled: (key, enabled) => extensions.setPluginEnabled(key, enabled),
      reloadPlugins: () => extensions.reloadPlugins(),
      setMaxThinkingTokens: unsupported('setMaxThinkingTokens'),
    },
  };
}
