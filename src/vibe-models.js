// Dynamic model discovery for Mistral Vibe via a short-lived `vibe-acp`
// process. Vibe has no CLI model-list command, so the catalog is read from
// `session/new` configOptions (id 'model') in a throwaway temp cwd; each
// option carries its own `_meta.thinking_levels`, which becomes that model's
// `supportedEfforts`. The process is closed (session/close) and killed after
// the read, and the result is cached briefly (default 60s, per cwd) so the
// launcher does not spawn a process per call. Mirrors the catalog row shape
// of listCodexModels/listAntigravityModels: {value, displayName, description,
// resolvedModel, supportedEfforts} - no synthetic 'Default model' entry
// (dynamic listModels providers let the agent's own default show through).
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnVibeAgent, killVibeProcess } from './vibe-acp.js';

const PACKAGE_VERSION = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version;

const CLIENT_INFO = { name: 'prompt-cockpit', version: PACKAGE_VERSION };
const ACP_MODELS_TIMEOUT_MS = 15_000;
const DEFAULT_CACHE_MS = 60_000;

// Pure mapper: session/new (or session/load) configOptions -> cockpit catalog
// rows. Exported for tests and for reuse by session handles.
export function vibeConfigOptionsToModels(configOptions) {
  if (!Array.isArray(configOptions)) return [];
  const modelOpt = configOptions.find((o) => o && o.id === 'model');
  if (!Array.isArray(modelOpt?.options)) return [];
  return modelOpt.options
    .filter((o) => o && typeof o.value === 'string' && o.value)
    .map((o) => ({
      value: o.value,
      displayName: (typeof o.name === 'string' && o.name) ? o.name : o.value,
      description: typeof o.description === 'string' ? o.description : '',
      resolvedModel: o.value,
      supportedEfforts: Array.isArray(o?._meta?.thinking_levels)
        ? o._meta.thinking_levels.filter((l) => typeof l === 'string' && l)
        : null,
    }));
}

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

async function fetchVibeModels({ connectImpl, killImpl, cwd, timeoutMs }) {
  const connection = connectImpl({ cwd });
  wireProcessFailure(connection, 'listVibeModels');
  try {
    await connection.client.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: CLIENT_INFO,
    }, { timeoutMs });
    const created = await connection.client.request('session/new', {
      cwd,
      mcpServers: [],
    }, { timeoutMs });
    const models = vibeConfigOptionsToModels(created?.configOptions);
    const newSessionId = created?.sessionId;
    if (newSessionId) {
      await connection.client.request('session/close', { sessionId: newSessionId }, { timeoutMs: 3000 })
        .catch(() => {});
    }
    return models;
  } finally {
    connection.client.rejectAll(new Error('listVibeModels closed'));
    try { killImpl(connection.proc); } catch { /* already gone */ }
  }
}

// Per-cwd cache: project-local .vibe/config.toml can override the model list,
// so entries are keyed by the cwd the session/new ran in.
const cacheByCwd = new Map();

export function clearVibeModelsCache() {
  cacheByCwd.clear();
}

export async function listVibeModels({
  connectImpl = spawnVibeAgent,
  killImpl = killVibeProcess,
  cwd = tmpdir(),
  timeoutMs = ACP_MODELS_TIMEOUT_MS,
  cacheMs = DEFAULT_CACHE_MS,
  nowImpl = Date.now,
} = {}) {
  const cacheKey = cwd || '';
  const cached = cacheByCwd.get(cacheKey);
  if (cacheMs > 0 && cached && nowImpl() - cached.atMs < cacheMs) {
    return cached.models.map((m) => ({ ...m, supportedEfforts: m.supportedEfforts ? [...m.supportedEfforts] : m.supportedEfforts }));
  }
  let models;
  try {
    models = await fetchVibeModels({ connectImpl, killImpl, cwd, timeoutMs });
  } catch {
    return [];
  }
  if (cacheMs > 0 && models.length > 0) {
    cacheByCwd.set(cacheKey, { atMs: nowImpl(), models });
  }
  return models;
}
