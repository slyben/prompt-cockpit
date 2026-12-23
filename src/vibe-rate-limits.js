// Mistral Vibe plan quota via the ACP agent's `account/read` extension
// method - the same account read the interactive /usage view and the VS Code
// webview use. The returned AccountView carries the monthly Vibe Code
// allowance and its budget windows; the "week" window maps to the cockpit's
// shared `seven_day` slot (the launcher and stats strip render `seven_day`
// and skip a missing `five_hour`, which Vibe does not have). Read through a
// throwaway `vibe-acp` process, the same pattern as listVibeModels: Vibe has
// no headless CLI quota command, but the ACP agent answers account/read once
// a session exists.
import path from 'node:path';
import { tmpdir } from 'node:os';
import { spawnVibeAgent, killVibeProcess } from './vibe-acp.js';
import { vibeDataDir } from './vibe-cli.js';
import { accountUsageCache } from './account-usage-cache.js';

const CLIENT_INFO = { name: 'prompt-cockpit', version: '0' };

export function vibeAccountUsageKey() {
  return `vibe:${path.resolve(vibeDataDir())}`;
}

// Pure mapper: ACP `_account/read` AccountView -> cockpit rateLimits panel
// shape ({ seven_day: { utilization, resets_at } }). Exported for tests.
// The wire format is camelCase (the agent serializes the pydantic models by
// alias); snake_case is tolerated for older agents. A null budget (no Vibe
// Code allowance on the plan, a self-hosted platform without billing, or a
// member without the usage permission) reads as no data, not as 0% used.
export function vibeAccountToRateLimits(account) {
  if (!account || typeof account !== 'object') return null;
  if (account.status !== 'ready') return null;
  const budget = account.budget;
  if (!budget || typeof budget !== 'object') return null;
  const windows = Array.isArray(budget.windows) ? budget.windows : [];
  const week = windows.find((window) => window?.name === 'week');
  const utilization = week?.usagePercentage ?? week?.usage_percentage;
  if (!week || !Number.isFinite(utilization)) return null;
  const resetsAt = Date.parse(week.resetsAt ?? week.resets_at ?? '');
  return {
    seven_day: {
      utilization,
      resets_at: Number.isFinite(resetsAt) ? resetsAt : null,
    },
  };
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

export async function readVibeAccountLimits({
  connectImpl = spawnVibeAgent,
  killImpl = killVibeProcess,
  cwd = tmpdir(),
  timeoutMs = 20_000,
} = {}) {
  const connection = connectImpl({ cwd });
  wireProcessFailure(connection, 'readVibeAccountLimits');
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
    const sessionId = created?.sessionId;
    if (!sessionId) return null;
    try {
      // ACP extension methods are underscore-prefixed on the wire (the router
      // strips the prefix before dispatch, same convention as Grok's
      // _x.ai/billing), so the agent's account/read handler answers to
      // _account/read.
      const account = await connection.client.request('_account/read', { sessionId }, { timeoutMs });
      return vibeAccountToRateLimits(account);
    } finally {
      await connection.client.request('session/close', { sessionId }, { timeoutMs: 3000 })
        .catch(() => {});
    }
  } finally {
    connection.client.rejectAll(new Error('readVibeAccountLimits closed'));
    try { killImpl(connection.proc); } catch { /* already gone */ }
  }
}

export async function fetchVibeRateLimits({ refresh = false, connectImpl, killImpl } = {}) {
  return accountUsageCache.fetch(vibeAccountUsageKey(), () => readVibeAccountLimits({ connectImpl, killImpl }), { refresh });
}
