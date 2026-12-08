// Resumable session discovery and transcript loading for Antigravity via `agy acp`.
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnAntigravityAgent, killAntigravityProcess } from './antigravity-acp.js';
import { agyUpdateToMessages } from './antigravity-messages.js';

const PACKAGE_VERSION = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version;

const CLIENT_INFO = { name: 'prompt-cockpit', version: PACKAGE_VERSION };
const ACP_HISTORY_TIMEOUT_MS = 15_000;

// agy acp returns `/D:/Dev/AI/prompt-cockpit` on Windows; normalize to `D:\Dev\AI\prompt-cockpit`.
export function normalizeAgyCwd(rawCwd, platform = process.platform) {
  if (typeof rawCwd !== 'string' || !rawCwd) return '';
  if (platform === 'win32' && /^\/[A-Za-z]:\//.test(rawCwd)) {
    return rawCwd.slice(1).replace(/\//g, '\\');
  }
  return rawCwd;
}

export async function listAntigravitySessions({
  connectImpl = spawnAntigravityAgent,
  killImpl = killAntigravityProcess,
  cwd = tmpdir(),
  timeoutMs = ACP_HISTORY_TIMEOUT_MS,
} = {}) {
  const connection = connectImpl({ cwd });
  try {
    await connection.client.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: CLIENT_INFO,
    }, { timeoutMs });
    const res = await connection.client.request('session/list', {}, { timeoutMs });
    const sessions = Array.isArray(res?.sessions) ? res.sessions : [];
    return sessions
      .filter((s) => s && typeof s.sessionId === 'string' && s.sessionId)
      .map((s) => ({
        sessionId: s.sessionId,
        cwd: normalizeAgyCwd(s.cwd),
        label: (typeof s.title === 'string' && s.title.trim()) ? s.title.trim() : s.sessionId,
        mtime: s.updatedAt ? Date.parse(s.updatedAt) || 0 : 0,
      }))
      .sort((a, b) => b.mtime - a.mtime);
  } catch {
    return [];
  } finally {
    connection.client.rejectAll(new Error('listAntigravitySessions closed'));
    try { killImpl(connection.proc); } catch { /* already gone */ }
  }
}

export async function fetchAntigravitySessionHistory(sessionId, cwd, {
  connectImpl = spawnAntigravityAgent,
  killImpl = killAntigravityProcess,
  timeoutMs = ACP_HISTORY_TIMEOUT_MS,
} = {}) {
  if (!sessionId) return [];
  const connection = connectImpl({ cwd: cwd || tmpdir() });
  const replayedUpdates = [];
  let loadedModel = null;

  connection.client.onNotification((method, params) => {
    if (method !== 'session/update') return;
    const update = params?.update || (params?.sessionUpdate ? params : null);
    if (update) replayedUpdates.push(update);
  });

  try {
    await connection.client.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: CLIENT_INFO,
    }, { timeoutMs });
    const loaded = await connection.client.request('session/load', {
      sessionId,
      cwd: cwd || tmpdir(),
      mcpServers: [],
    }, { timeoutMs });
    loadedModel = loaded?.models?.currentModelId || null;
    await connection.client.request('session/close', { sessionId }, { timeoutMs: 3000 }).catch(() => {});
  } catch {
    return [];
  } finally {
    connection.client.rejectAll(new Error('fetchAntigravitySessionHistory closed'));
    try { killImpl(connection.proc); } catch { /* already gone */ }
  }

  const messages = [];
  for (const update of replayedUpdates) {
    messages.push(...agyUpdateToMessages(update, sessionId, { model: loadedModel }));
  }
  return messages;
}
