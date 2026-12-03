// Live stats strip. Fed by the server's `cockpit:usage` message, sent on
// every assistant message (cost/tokens) and after every finished turn
// (context percentage, its own round trip to the CLI).
import { escapeHtml } from '/escape-html.js';

export function initStatsPanel({ el, dialog, details, chartButton, showChart }) {
  el.addEventListener('click', () => dialog.showModal());
  chartButton.addEventListener('click', () => {
    dialog.close();
    showChart();
  });
  reset();

  function fmtUSD(v) {
    if (!Number.isFinite(Number(v))) return '—';
    // Round up to the next cent so a running session never reads cheaper than
    // it is. The epsilon keeps 0.07 (stored as 0.07000000000000001 after * 100)
    // from jumping to $0.08.
    const cents = Math.ceil(Number(v) * 100 - 1e-9);
    return '$' + (Math.max(cents, 0) / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function fmtTok(v) {
    if (v >= 1e6) return (v / 1e6).toFixed(1) + 'M';
    if (v >= 1e3) return (v / 1e3).toFixed(1) + 'K';
    return String(v);
  }

  // statusline-command.py's fmt_k: whole-number K/M, no decimal - matched
  // here so the context bar's "38K/200K" reads identically to the
  // statusline's own, not just similarly.
  function fmtTokWhole(v) {
    if (v >= 1e6) return Math.round(v / 1e6) + 'M';
    if (v >= 1e3) return Math.round(v / 1e3) + 'K';
    return String(v);
  }

  function update(usage, context) {
    if (!usage) return;
    const inTok = usage.inputTokens || 0;
    const outTok = usage.outputTokens || 0;
    const cacheRead = usage.cacheReadTokens || 0;
    const cacheWrite = usage.cacheWriteTokens || 0;
    const hitRate = usage.cacheHitRate;

    const summary = [
      `<span class="stat-cost">${fmtUSD(usage.costUsd)} est.</span>`,
    ];
    const rows = [
      ['Estimated cost', fmtUSD(usage.costUsd)],
      ['Input / output', `${fmtTok(inTok)} / ${fmtTok(outTok)} tokens`],
    ];
    if (cacheRead || cacheWrite) rows.push(['Cache read / write', `${fmtTok(cacheRead)} / ${fmtTok(cacheWrite)} tokens`]);
    if (hitRate != null) rows.push(['Cache hit rate', `${Math.round(hitRate * 100)}%`]);
    if (usage.perTool?.length) rows.push(['Tool cost breakdown', perToolChip(usage.perTool)]);
    if (context) {
      const pct = context.percentage || 0;
      const warn = context.autoCompact?.warnPercent ?? 80;
      const color = pct >= warn ? 'ctx-red' : pct >= warn - 30 ? 'ctx-yellow' : 'ctx-green';
      summary.push(`<span class="${color}">${Math.round(pct)}% context</span>`);
      rows.splice(1, 0, ['Context used', `${fmtTokWhole(context.totalTokens || 0)} / ${fmtTokWhole(context.maxTokens || 0)} tokens`]);
    }
    if (usage.unpriced?.length) {
      summary.push('<span class="stat-warn">Unpriced model</span>');
      rows.push(['Pricing unavailable', escapeHtml(usage.unpriced.join(', '))]);
    }
    el.innerHTML = summary.join('<span class="stat-sep" aria-hidden="true">·</span>');
    details.innerHTML = rows.map(([label, value]) => `<dt>${label}</dt><dd>${value}</dd>`).join('');
    el.hidden = false;
  }

  // Turn cost is only reported per assistant message by the API (no
  // per-tool-call usage), so usage.perTool splits each turn's cost evenly
  // across its tool_use blocks - shown as a tooltip since it's supplementary
  // detail, not something read at a glance like cost/tokens.
  function perToolChip(perTool) {
    const lines = perTool
      .slice(0, 8)
      .map((t) => `${t.name}: ${fmtUSD(t.costUsd)} (${t.calls}×)`)
      .join('\n');
    const title = `Cost per tool - turn cost split evenly across tools used in that turn (approximation, not a true per-call figure):\n${lines}`;
    return `<span title="${escapeHtml(title)}">${perTool.length} tool${perTool.length === 1 ? '' : 's'}</span>`;
  }

  function reset() {
    el.innerHTML = '';
    details.replaceChildren();
    if (dialog.open) dialog.close();
    el.hidden = true;
  }

  return { update, reset };
}
