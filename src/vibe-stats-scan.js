// Usage stats scanning for Mistral Vibe sessions on disk, feeding cockpit's
// Settings > Stats tab (src/global-stats.js) as the fifth provider.
//
// On-disk format (probed against real sessions, vibe 3.2.9): each session
// lives in its own directory under <dataDir>/logs/session/unified/<sessionId>/
// (dataDir = VIBE_HOME or ~/.vibe, see vibeDataDir() in vibe-cli.js) with:
//
//   journal/*.jsonl        hash-chained records, files named by zero-padded
//                          sequence so lexicographic order is chronological.
//                          Record shape {sequence, type, payload, ...}.
//                          - type 'core_input' carries the turn timestamp at
//                            payload.input.determinism.time_unix_ms (epoch ms).
//                          - type 'projection_delta' carries entry timestamps
//                            at payload.delta[].entry.createdAt/updatedAt
//                            (epoch ms) and, on some records, the active model
//                            at payload.session_api.agent_config.completion.model.
//                          - type 'action_result' with
//                            payload.result.type === 'completion_succeeded'
//                            carries ONE MODEL REQUEST's token usage at
//                            payload.result.result.usage:
//                            {input_tokens, output_tokens, cached_input_tokens,
//                             cache_write_tokens, reasoning_tokens, total_tokens}.
//   listing-summary.json   fresh per-session cumulative totals:
//                          entry.session.tokenUsage {inputTokens, outputTokens,
//                          cachedInputTokens, totalTokens}, entry.session.
//                          createdAt/updatedAt (epoch ms), entry.metadata.
//                          active_model. Present for child (subagent) sessions
//                          too, which have no meta.json.
//   meta.json              per-generation snapshot (snake_case token_usage,
//                          config.active_model, start_time/bumped_at/end_time
//                          ISO strings). STALE for resumed sessions - the
//                          listing-summary is the fresher source, so meta.json
//                          is only a fallback.
//
// Granularity, honestly: PER-MODEL-REQUEST rows come from the journal's
// completion_succeeded records, so daily bucketing is per request where the
// records survive. Vibe compacts/rotates old journal records away
// aggressively (a live session can retain only its latest few records), so
// the retained rows are reconciled against listing-summary.json's cumulative
// session tokenUsage: any positive per-field remainder is compacted-away
// activity and gets ONE catch-up row stamped at the session's first
// timestamp (it happened before the retained journal window). Fields clamp
// at 0 individually, so a live session whose listing-summary lags its
// journal never goes negative, and all-time totals match vibe's own
// cumulative counters. Probed parent sessions' totals do NOT include their
// child (subagent) sessions - children are scanned separately - but that is
// an assumption about vibe's format, not a guarantee. Two more limitations:
//   1. Journal records carry no timestamp of their own; a request row is
//      stamped with the most recent timestamp seen earlier in the journal
//      stream (core_input time_unix_ms / projection_delta entry createdAt),
//      seeded from the session's createdAt. Day-level attribution is
//      reliable, sub-second accuracy is not.
//   2. Child (subagent) sessions record no model name on disk (no meta.json,
//      listing metadata.active_model null, nothing in the journal), so their
//      rows carry model: null - tokens still count in every total, they just
//      don't appear in the per-model cost table.
//
// Token mapping: vibe's input_tokens INCLUDES cached_input_tokens (verified:
// total_tokens === input_tokens + output_tokens exactly), while cockpit's
// convention (Claude/Antigravity, and costForUsage in src/usage.js) is that
// input_tokens EXCLUDES cache reads. We therefore subtract cached from input
// and report it as cache_read_input_tokens, so input+output+cacheRead+
// cacheWrite reproduces vibe's total_tokens and cache reads price at the
// cache-read rate instead of being billed twice. reasoning_tokens is already
// inside output_tokens (total === input + output), so it is not added again.
import { createReadStream } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { vibeDataDir } from './vibe-cli.js';

// Epoch-ms numbers below this are treat-as-seconds insurance (year 1973 in
// ms); every timestamp vibe writes today is ~1.7e12 ms.
const SECONDS_CEILING = 1e11;

function parseTs(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < SECONDS_CEILING ? value * 1000 : value;
  }
  if (typeof value === 'string' && value) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function finiteNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

async function readJsonFile(filePath) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch {
    return null;
  }
}

// Map vibe's usage object (snake_case from journal/meta.json, camelCase from
// listing-summary.json) onto the cockpit row shape. See the header comment
// for why cached tokens are subtracted from input.
function mapVibeUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const input = finiteNumber(usage.input_tokens ?? usage.inputTokens);
  const output = finiteNumber(usage.output_tokens ?? usage.outputTokens);
  const cached = finiteNumber(usage.cached_input_tokens ?? usage.cachedInputTokens);
  const cacheWrite = finiteNumber(usage.cache_write_tokens ?? usage.cacheWriteTokens);
  if (input === 0 && output === 0 && cached === 0 && cacheWrite === 0) return null;
  return {
    input_tokens: Math.max(0, input - cached),
    output_tokens: output,
    cache_read_input_tokens: cached,
    cache_creation_input_tokens: cacheWrite,
  };
}

// Every timestamp a journal record carries, so the scanner can keep a
// "most recent moment seen so far" cursor while streaming in sequence order.
function recordTimestamps(record) {
  const payload = record?.payload;
  if (!payload || typeof payload !== 'object') return [];
  const stamps = [];
  const inputMs = parseTs(payload.input?.determinism?.time_unix_ms);
  if (inputMs != null) stamps.push(inputMs);
  const delta = Array.isArray(payload.delta) ? payload.delta : [];
  for (const item of delta) {
    const entry = item?.entry;
    if (!entry || typeof entry !== 'object') continue;
    for (const key of ['createdAt', 'updatedAt']) {
      const ts = parseTs(entry[key]);
      if (ts != null) stamps.push(ts);
    }
  }
  return stamps;
}

function recordModel(record) {
  const model = record?.payload?.session_api?.agent_config?.completion?.model;
  return typeof model === 'string' && model ? model : null;
}

// One entry per session directory. `filePath` is the session DIR (not a
// single file) and `mtimeMs` is the newest mtime across its journal files
// and summary files, so any append invalidates global-stats' scan cache.
export async function listAllVibeTranscripts(dataDir = vibeDataDir()) {
  const root = path.join(dataDir, 'logs', 'session', 'unified');
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const sessions = await Promise.all(entries.filter((entry) => entry.isDirectory()).map(async (entry) => {
    const dir = path.join(root, entry.name);
    let mtimeMs = 0;
    const bump = async (filePath) => {
      try {
        mtimeMs = Math.max(mtimeMs, (await stat(filePath)).mtimeMs);
      } catch { /* unreadable file - ignore */ }
    };
    try {
      const journalNames = await readdir(path.join(dir, 'journal'));
      for (const name of journalNames) {
        if (name.endsWith('.jsonl')) await bump(path.join(dir, 'journal', name));
      }
    } catch { /* no journal dir yet */ }
    await bump(path.join(dir, 'meta.json'));
    await bump(path.join(dir, 'listing-summary.json'));
    if (mtimeMs === 0) return null; // nothing readable to scan
    return { filePath: dir, mtimeMs };
  }));
  return sessions.filter(Boolean);
}

// Scan one session directory. Returns the same {rows, firstTs, lastTs}
// shape the other providers' scanners return; global-stats tags the
// provider. Rows are one per retained model request, plus at most one
// catch-up row reconciling against the cumulative session totals (see the
// header comment).
export async function scanVibeUsageFile(sessionDir) {
  const rows = [];
  let firstTs = null;
  let lastTs = null;
  const track = (ts) => {
    if (ts == null) return;
    if (firstTs == null || ts < firstTs) firstTs = ts;
    if (lastTs == null || ts > lastTs) lastTs = ts;
  };

  // Seeds from the summary files (listing-summary is fresher than meta.json
  // for resumed sessions; child sessions have no meta.json at all).
  const listing = await readJsonFile(path.join(sessionDir, 'listing-summary.json'));
  const meta = await readJsonFile(path.join(sessionDir, 'meta.json'));
  const listingSession = listing?.entry?.session;
  const listingMeta = listing?.entry?.metadata;
  let model = (typeof listingMeta?.active_model === 'string' && listingMeta.active_model)
    || (typeof meta?.config?.active_model === 'string' && meta.config.active_model)
    || (typeof meta?.config?.model_name === 'string' && meta.config.model_name)
    || null;
  let cursorTs = parseTs(listingSession?.createdAt) ?? parseTs(meta?.start_time);
  track(cursorTs);
  track(parseTs(listingSession?.updatedAt));
  track(parseTs(meta?.bumped_at));
  track(parseTs(meta?.end_time));

  let journalNames = [];
  try {
    journalNames = (await readdir(path.join(sessionDir, 'journal')))
      .filter((name) => name.endsWith('.jsonl'))
      .sort(); // zero-padded sequence numbers: lexicographic == chronological
  } catch { /* no journal dir - fallback row below may still apply */ }

  for (const name of journalNames) {
    let rl;
    try {
      rl = createInterface({ input: createReadStream(path.join(sessionDir, 'journal', name), { encoding: 'utf8' }) });
    } catch {
      continue;
    }
    try {
      for await (const line of rl) {
        if (!line) continue;
        let record;
        try {
          record = JSON.parse(line);
        } catch {
          continue;
        }
        for (const ts of recordTimestamps(record)) {
          if (cursorTs == null || ts > cursorTs) cursorTs = ts;
          track(ts);
        }
        const seenModel = recordModel(record);
        if (seenModel) model = seenModel;
        const result = record?.payload?.result;
        if (record?.type !== 'action_result' || !result || typeof result !== 'object') continue;
        if (result.type !== 'completion_succeeded') continue;
        const usage = mapVibeUsage(result.result?.usage);
        if (!usage) continue;
        rows.push({ ts: cursorTs, model, usage });
      }
    } catch {
      // Truncated/unreadable mid-stream - keep whatever was parsed so far.
    }
  }

  // Reconcile the retained per-request rows against the session's cumulative
  // totals (see the header comment). listing-summary.json is the fresh
  // source; meta.json is only used when the listing-summary is missing
  // entirely (it is a stale per-generation snapshot on resumed sessions).
  const cumulativeRaw = (listingSession?.tokenUsage && typeof listingSession.tokenUsage === 'object')
    ? listingSession.tokenUsage
    : (meta?.token_usage && typeof meta.token_usage === 'object' ? meta.token_usage : null);
  const cumulative = cumulativeRaw ? mapVibeUsage(cumulativeRaw) : null;
  if (cumulative) {
    let journalInput = 0;
    let journalOutput = 0;
    let journalCacheRead = 0;
    let journalCacheWrite = 0;
    for (const row of rows) {
      journalInput += row.usage.input_tokens;
      journalOutput += row.usage.output_tokens;
      journalCacheRead += row.usage.cache_read_input_tokens;
      journalCacheWrite += row.usage.cache_creation_input_tokens || 0;
    }
    const remainder = {
      input_tokens: Math.max(0, cumulative.input_tokens - journalInput),
      output_tokens: Math.max(0, cumulative.output_tokens - journalOutput),
      cache_read_input_tokens: Math.max(0, cumulative.cache_read_input_tokens - journalCacheRead),
      cache_creation_input_tokens: Math.max(0, cumulative.cache_creation_input_tokens - journalCacheWrite),
    };
    const remainderTotal = remainder.input_tokens + remainder.output_tokens
      + remainder.cache_read_input_tokens + remainder.cache_creation_input_tokens;
    if (remainderTotal > 0) {
      rows.push({ ts: firstTs ?? cursorTs ?? null, model, usage: remainder });
    }
  }

  return { rows, firstTs, lastTs };
}
