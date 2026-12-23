import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { accountUsageCache } from '../src/account-usage-cache.js';
import {
  fetchVibeRateLimits,
  readVibeAccountLimits,
  vibeAccountToRateLimits,
} from '../src/vibe-rate-limits.js';

const WEEK_RESET = '2026-12-30T00:00:00Z';

// Wire shape as the agent actually serializes it (camelCase aliases).
const ACCOUNT_VIEW = {
  status: 'ready',
  plan: { kind: 'chat', name: 'INDIVIDUAL', title: 'Pro' },
  budget: {
    usagePercentage: 42.5,
    resetAt: '2027-01-15T00:00:00Z',
    paygEnabled: false,
    windows: [
      { name: 'week', usagePercentage: 13.2, resetsAt: WEEK_RESET },
    ],
  },
};

beforeEach(() => accountUsageCache.clear());

function createMockAcpConnection({ onRequest } = {}) {
  const proc = new EventEmitter();
  const requests = [];
  const rejectedErrors = [];
  const client = {
    async request(method, params, opts) {
      requests.push({ method, params, opts });
      if (onRequest) return onRequest(method, params);
      return {};
    },
    rejectAll(err) {
      rejectedErrors.push(err);
    },
  };
  return { proc, client, requests, rejectedErrors };
}

test('the week budget window becomes the shared 7d window, never a 5h window', () => {
  assert.deepEqual(vibeAccountToRateLimits(ACCOUNT_VIEW), {
    seven_day: { utilization: 13.2, resets_at: Date.parse(WEEK_RESET) },
  });
});

test('missing or unreadable quota reads as no data, not 0% used', () => {
  assert.equal(vibeAccountToRateLimits(null), null);
  assert.equal(vibeAccountToRateLimits({}), null);
  assert.equal(vibeAccountToRateLimits({ status: 'unauthorized', budget: ACCOUNT_VIEW.budget }), null);
  assert.equal(vibeAccountToRateLimits({ status: 'ready' }), null);
  assert.equal(vibeAccountToRateLimits({ status: 'ready', budget: null }), null);
  assert.equal(vibeAccountToRateLimits({ status: 'ready', budget: { usagePercentage: 42 } }), null);
  assert.equal(vibeAccountToRateLimits({
    status: 'ready',
    budget: { windows: [{ name: 'month', usagePercentage: 42 }] },
  }), null);
  assert.equal(vibeAccountToRateLimits({
    status: 'ready',
    budget: { windows: [{ name: 'week', usagePercentage: 'nope' }] },
  }), null);
});

test('snake_case window fields are tolerated for older agents', () => {
  assert.deepEqual(vibeAccountToRateLimits({
    status: 'ready',
    budget: { windows: [{ name: 'week', usage_percentage: 13.2, resets_at: WEEK_RESET }] },
  }), { seven_day: { utilization: 13.2, resets_at: Date.parse(WEEK_RESET) } });
});

test('a week window without a reset reads with a null resets_at', () => {
  const panel = vibeAccountToRateLimits({
    status: 'ready',
    budget: { windows: [{ name: 'week', usagePercentage: 0 }] },
  });
  assert.deepEqual(panel, { seven_day: { utilization: 0, resets_at: null } });
});

test('readVibeAccountLimits spawns a short-lived ACP, reads account/read, closes and kills', async () => {
  const killed = [];
  const conn = createMockAcpConnection({
    onRequest: async (method, params) => {
      if (method === 'initialize') return { protocolVersion: 1 };
      if (method === 'session/new') return { sessionId: 'tmp-session' };
      if (method === '_account/read') {
        assert.deepEqual(params, { sessionId: 'tmp-session' });
        return ACCOUNT_VIEW;
      }
      if (method === 'session/close') {
        assert.deepEqual(params, { sessionId: 'tmp-session' });
        return {};
      }
      return {};
    },
  });

  const panel = await readVibeAccountLimits({
    connectImpl: () => conn,
    killImpl: (proc) => killed.push(proc),
    cwd: '/tmp/vibe-limits-cwd',
  });

  assert.deepEqual(panel, { seven_day: { utilization: 13.2, resets_at: Date.parse(WEEK_RESET) } });
  assert.deepEqual(conn.requests.map((r) => r.method), ['initialize', 'session/new', '_account/read', 'session/close']);
  assert.deepEqual(killed, [conn.proc]);
  assert.equal(conn.rejectedErrors.length, 1);
});

test('a session/new without a sessionId reads as no data and still kills', async () => {
  const killed = [];
  const conn = createMockAcpConnection({
    onRequest: async (method) => (method === 'session/new' ? {} : {}),
  });
  const panel = await readVibeAccountLimits({
    connectImpl: () => conn,
    killImpl: (proc) => killed.push(proc),
  });
  assert.equal(panel, null);
  assert.deepEqual(killed, [conn.proc]);
});

test('fetchVibeRateLimits shares one read through the account usage cache', async () => {
  let reads = 0;
  const conn = createMockAcpConnection({
    onRequest: async (method) => {
      if (method === 'session/new') return { sessionId: 'tmp-session' };
      if (method === '_account/read') {
        reads++;
        return ACCOUNT_VIEW;
      }
      return {};
    },
  });
  const impl = { connectImpl: () => conn, killImpl: () => {} };
  const first = await fetchVibeRateLimits(impl);
  const second = await fetchVibeRateLimits(impl);
  assert.equal(reads, 1);
  assert.deepEqual(second.rateLimits, first.rateLimits);
  assert.equal(first.rateLimits.seven_day.utilization, 13.2);
});
