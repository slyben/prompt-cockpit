// Resumable session discovery and transcript loading for Mistral Vibe via the
// standalone `vibe-acp` binary (newline-delimited JSON-RPC 2.0 over stdio).
// Mirrors antigravity-history.js: a short-lived vibe-acp process is spawned
// per call, driven through initialize + session/list (or session/load), then
// always killed. `session/load` replays the transcript as session/update
// notifications, which are converted with vibeUpdateToMessages and coalesced
// so streamed chunks render as one card per turn.
//
// Vibe differences from `agy acp` (probed on vibe 3.2.9):
// - session/load results carry no sessionId and no models list; the requested
//   id is kept and the current model is read from configOptions id 'model'.
// - session/load fails with JSON-RPC error -31011 ("This session is open in
//   another Vibe window") when another vibe process holds the session; that
//   is re-thrown as a clear Error so the resume UI can explain it.
// - Sessions also live on disk under <dataDir>/logs/session/unified/<id>/
//   meta.json (snake_case keys); listVibeSessionSummariesFromDisk reads those
//   as an optional fallback when the ACP path is unavailable.
import { readFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnVibeAgent, killVibeProcess } from './vibe-acp.js';
import { vibeDataDir } from './vibe-cli.js';
import { vibeUpdateToMessages } from './vibe-messages.js';
import { isSessionOpenElsewhereError } from './vibe-session.js';
import { coalesceAssistantMessages } from './grok-messages.js';
import { liveVibeTranscript } from './vibe-live-transcripts.js';

const PACKAGE_VERSION = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version;

const CLIENT_INFO = { name: 'prompt-cockpit', version: PACKAGE_VERSION };
const ACP_HISTORY_TIMEOUT_MS = 15_000;

function wireProcessFailure(connection, label) {
  const { client, proc } = connection;
  proc?.on('exit', (code) => {
    const stderr = connection.getStderr?.();
    client.rejectAll(new Error(`${label} exited ${code}${stderr ? `: ${stderr}` : ''}`));
  });
  proc?.on('error', (err) => {
    client.rejectAll(err);
  });
}

function readConfigValue(configOptions, id) {
  if (!Array.isArray(configOptions)) return null;
  const opt = configOptions.find((o) => o && o.id === id);
  return opt?.currentValue || null;
}

export async function listVibeSessions({
  connectImpl = spawnVibeAgent,
  killImpl = killVibeProcess,
  cwd = tmpdir(),
  timeoutMs = ACP_HISTORY_TIMEOUT_MS,
} = {}) {
  const connection = connectImpl({ cwd });
  wireProcessFailure(connection, 'listVibeSessions');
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
        cwd: typeof s.cwd === 'string' ? s.cwd : '',
        label: (typeof s.title === 'string' && s.title.trim()) ? s.title.trim() : s.sessionId,
        mtimeMs: s.updatedAt ? Date.parse(s.updatedAt) || 0 : 0,
        provider: 'vibe',
      }))
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch {
    return [];
  } finally {
    connection.client.rejectAll(new Error('listVibeSessions closed'));
    try { killImpl(connection.proc); } catch { /* already gone */ }
  }
}

export async function fetchVibeSessionHistory(sessionId, cwd, {
  connectImpl = spawnVibeAgent,
  killImpl = killVibeProcess,
  timeoutMs = ACP_HISTORY_TIMEOUT_MS,
} = {}) {
  if (!sessionId) return [];
  const held = liveVibeTranscript(sessionId);
  if (held) return held;
  const connection = connectImpl({ cwd: cwd || tmpdir() });
  wireProcessFailure(connection, 'fetchVibeSessionHistory');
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
    let loaded;
    try {
      loaded = await connection.client.request('session/load', {
        sessionId,
        cwd: cwd || tmpdir(),
        mcpServers: [],
      }, { timeoutMs });
    } catch (err) {
      if (isSessionOpenElsewhereError(err)) {
        throw new Error(
          `Cannot load Vibe session ${sessionId}: the session is open in another Vibe window. `
          + 'Close it there first (or exit the other Vibe process), then retry.',
        );
      }
      throw err;
    }
    // session/load results carry no sessionId and no models list - keep the
    // requested id and read the current model from configOptions.
    loadedModel = readConfigValue(loaded?.configOptions, 'model');
    await connection.client.request('session/close', { sessionId }, { timeoutMs: 3000 }).catch(() => {});
  } finally {
    connection.client.rejectAll(new Error('fetchVibeSessionHistory closed'));
    try { killImpl(connection.proc); } catch { /* already gone */ }
  }

  const messages = [];
  for (const update of replayedUpdates) {
    messages.push(...vibeUpdateToMessages(update, sessionId, { model: loadedModel }));
  }
  return coalesceAssistantMessages(messages);
}

// Optional fallback when the ACP path is unavailable: one meta.json per
// session under <dataDir>/logs/session/unified/<sessionId>/ with snake_case
// keys (session_id, title, origin_directory, bumped_at, parent_session_id).
// Rows match the listVibeSessions shape so callers can swap sources.
export async function listVibeSessionSummariesFromDisk(dataDir = vibeDataDir(), {
  readdirImpl = readdir,
  readFileImpl = readFile,
} = {}) {
  const unifiedDir = path.join(dataDir, 'logs', 'session', 'unified');
  let entries;
  try {
    entries = await readdirImpl(unifiedDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const rows = await Promise.all(entries
    .filter((entry) => entry && entry.isDirectory())
    .map(async (entry) => {
      try {
        const raw = await readFileImpl(path.join(unifiedDir, entry.name, 'meta.json'), 'utf8');
        const meta = JSON.parse(raw);
        if (!meta || typeof meta !== 'object') return null;
        const sessionId = (typeof meta.session_id === 'string' && meta.session_id)
          ? meta.session_id
          : entry.name;
        const bumped = meta.bumped_at;
        const parsed = typeof bumped === 'number' ? bumped : Date.parse(bumped);
        return {
          sessionId,
          cwd: typeof meta.origin_directory === 'string' ? meta.origin_directory : '',
          label: (typeof meta.title === 'string' && meta.title.trim()) ? meta.title.trim() : sessionId,
          mtimeMs: Number.isFinite(parsed) ? parsed : 0,
          provider: 'vibe',
        };
      } catch {
        return null; // unreadable or malformed meta.json - skip this session
      }
    }));
  return rows
    .filter(Boolean)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
}
