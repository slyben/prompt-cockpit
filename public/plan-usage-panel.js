import { fetchSubscriptionLimits } from './subscription-limits.js';

// Quotas are re-read slowly; the countdowns are redrawn from loaded data in between.
const FETCH_MS = 5 * 60_000;
const REDRAW_MS = 60_000;
const WINDOWS = [
  ['five_hour', '5h', '5-hour'],
  ['seven_day', '7d', 'Weekly'],
];

// Loose countdown, always rounded up: days, then hours, then 5-minute steps.
export function formatResetCountdown(ms) {
  if (ms <= 0) return 'due now';
  if (ms >= 86_400_000) {
    const days = Math.ceil(ms / 86_400_000);
    return `in ${days} day${days === 1 ? '' : 's'}`;
  }
  const minutes = Math.ceil(ms / 300_000) * 5;
  if (ms < 3_600_000 && minutes < 60) return `in less than ${minutes} minutes`;
  const hours = Math.ceil(ms / 3_600_000);
  return `in less than ${hours} hour${hours === 1 ? '' : 's'}`;
}

export function initPlanUsagePanel({ dialog, panel, refreshButton, body, report, getAccounts, getCurrentAccount }) {
  const snapshots = new Map();
  let pending = false;
  let lastFetchMs = 0;
  const isVisible = () => dialog.open && !panel.hidden;

  function render(accounts) {
    body.replaceChildren();
    if (!accounts.length) {
      body.textContent = 'No providers available.';
      return;
    }

    for (const { provider, account, key } of accounts) {
      const { data, failed } = snapshots.get(key) || {};
      const row = document.createElement('section');
      row.className = 'plan-usage-row';
      const heading = document.createElement('h3');
      heading.textContent = [provider.label, account.label !== provider.label && account.label].filter(Boolean).join(' · ');
      row.append(heading);
      if (key === getCurrentAccount()) {
        const current = document.createElement('span');
        current.className = 'plan-usage-meta';
        current.textContent = 'This session';
        row.append(current);
      }

      const windows = document.createElement('div');
      windows.className = 'plan-usage-windows';
      for (const [field, label, name] of WINDOWS) {
        const quota = data?.rateLimits?.[field];
        if (!Number.isFinite(quota?.utilization)) continue;
        const card = document.createElement('div');
        const caption = document.createElement('div');
        caption.textContent = `${label} · ${Math.round(quota.utilization)}% used`;
        const meter = document.createElement('progress');
        meter.max = 100;
        meter.value = quota.utilization;
        meter.setAttribute('aria-label', `${name} quota used`);
        const reset = document.createElement('small');
        reset.className = 'plan-usage-meta';
        const resetAt = quota.resets_at && new Date(quota.resets_at);
        reset.textContent = resetAt && Number.isFinite(resetAt.getTime())
          ? `Resets ${resetAt.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} (${formatResetCountdown(resetAt.getTime() - Date.now())})`
          : 'Reset time unavailable';
        card.append(caption, meter, reset);
        windows.append(card);
      }
      const status = document.createElement('div');
      status.className = 'plan-usage-meta';
      if (windows.childElementCount) {
        row.append(windows);
        const checkedAt = Number.isFinite(data.fetchedAtMs) ? new Date(data.fetchedAtMs) : null;
        const stale = Boolean(checkedAt && Date.now() - data.fetchedAtMs > FETCH_MS + REDRAW_MS);
        status.textContent = [
          checkedAt ? `Checked ${checkedAt.toLocaleString()}` : 'Check time unavailable',
          failed ? 'Refresh failed' : stale ? 'Showing last available reading' : '',
        ].filter(Boolean).join(' · ');
      } else {
        status.textContent = pending && !data && !failed && provider.launch?.accountLimits
          ? 'Checking quota…'
          : failed ? 'Could not load quota' : 'Quota unavailable';
      }
      row.append(status);
      body.append(row);
    }
  }

  async function refresh() {
    if (!isVisible() || pending) return;
    pending = true;
    lastFetchMs = Date.now();
    refreshButton.disabled = true;
    const accounts = getAccounts();
    render(accounts);
    try {
      await Promise.all(accounts.map(async ({ provider, account, key }) => {
        if (!provider.launch?.accountLimits) return;
        try {
          snapshots.set(key, { data: await fetchSubscriptionLimits(provider, account) });
        } catch {
          snapshots.set(key, { data: snapshots.get(key)?.data, failed: true });
        }
        if (isVisible()) render(getAccounts());
      }));
    } finally {
      pending = false;
      refreshButton.disabled = false;
      if (isVisible()) render(getAccounts());
    }
  }

  let timer = null;
  function syncVisibility() {
    if (!isVisible()) {
      clearInterval(timer);
      timer = null;
      return;
    }
    if (timer !== null) return;
    const claudeAccounts = getAccounts().filter(({ provider }) => provider.id === 'claude').map(({ account }) => account);
    report.parentElement.hidden = !claudeAccounts.length;
    report.replaceChildren(...(claudeAccounts.length ? [renderClaudeUsageReport(claudeAccounts)] : []));
    timer = setInterval(tick, REDRAW_MS);
    refresh();
  }

  function tick() {
    if (document.hidden) return;
    // Half a tick of slack so timer jitter doesn't push a read to the next tick.
    if (Date.now() - lastFetchMs >= FETCH_MS - REDRAW_MS / 2) refresh();
    else if (isVisible()) render(getAccounts());
  }
  refreshButton.addEventListener('click', refresh);
  dialog.addEventListener('close', syncVisibility);
  return { syncVisibility, refresh };
}

function renderClaudeUsageReport(subscriptions) {
  const wrap = document.createElement('div');
  wrap.className = 'stats-section';

  const header = document.createElement('div');
  header.className = 'settings-section-header';
  const refreshBtn = document.createElement('button');
  refreshBtn.type = 'button';
  refreshBtn.className = 'btn';
  refreshBtn.textContent = 'Load report';
  refreshBtn.title = 'Runs claude -p "/usage" (a few seconds) - reflects your plan quota across every device signed into this account, not just local transcripts';
  // One quota per account: only shown when more than one is configured.
  const accountSelect = document.createElement('select');
  accountSelect.setAttribute('aria-label', 'Claude account');
  for (const account of subscriptions) {
    const option = document.createElement('option');
    option.value = account.id;
    option.textContent = account.label;
    accountSelect.append(option);
  }
  if (subscriptions.length > 1) header.append(accountSelect);
  header.append(refreshBtn);
  wrap.append(header);

  const body = document.createElement('div');
  wrap.append(body);

  async function load() {
    refreshBtn.disabled = true;
    accountSelect.disabled = true;
    body.innerHTML = '';
    const loading = document.createElement('p');
    loading.className = 'stats-note';
    loading.textContent = 'Asking claude -p "/usage"…';
    body.append(loading);
    try {
      const res = await fetch(`/api/account-limits${subscriptions.length > 1 && accountSelect.value ? `?subscription=${encodeURIComponent(accountSelect.value)}` : ''}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      body.innerHTML = '';
      const pre = document.createElement('pre');
      pre.className = 'stats-account-limits';
      pre.textContent = data.text || '(no output)';
      body.append(pre);
    } catch (err) {
      body.innerHTML = '';
      const p = document.createElement('p');
      p.className = 'mcp-error';
      p.textContent = `Could not load account limits: ${err.message || err}`;
      body.append(p);
    } finally {
      refreshBtn.disabled = false;
      accountSelect.disabled = false;
    }
  }

  refreshBtn.addEventListener('click', load);
  accountSelect.addEventListener('change', () => body.replaceChildren());

  return wrap;
}
