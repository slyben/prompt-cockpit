// Spawn `vibe <args>` one-shot commands and collect stdout.
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import path from 'node:path';
import {
  resolveVibeSpawn,
  assertSafeVibeArgs,
  killVibeProcess,
} from './vibe-acp.js';

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BUFFER_BYTES = 1024 * 1024;

export function vibeDataDir() {
  return process.env.VIBE_HOME || path.join(homedir(), '.vibe');
}

function findMatchingJsonEnd(text, start) {
  const open = text[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === open) {
      depth += 1;
    } else if (ch === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// Defensive parser for one-shot commands that emit JSON amid log lines.
export function parseJsonOutput(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) throw new Error('vibe produced no output');
  try {
    return JSON.parse(trimmed);
  } catch {
    // Scan candidate `{`/`[` positions so `[INFO]`/`[warn]` prefixes don't
    // trap parsing on their opening `[`.
    for (let i = 0; i < trimmed.length; i += 1) {
      const ch = trimmed[i];
      if (ch !== '{' && ch !== '[') continue;
      try {
        return JSON.parse(trimmed.slice(i));
      } catch {
        // Keep scanning past log prefixes.
      }
    }
    // Fallback when trailing log lines follow the JSON payload; require only
    // whitespace after the closing delimiter on its line so inline log tags
    // like `[123] starting` aren't parsed as JSON.
    for (let i = 0; i < trimmed.length; i += 1) {
      const ch = trimmed[i];
      if (ch !== '{' && ch !== '[') continue;
      const end = findMatchingJsonEnd(trimmed, i);
      if (end < 0) continue;
      const restOfLine = trimmed.slice(end + 1).split(/\r?\n/, 1)[0];
      if (restOfLine.trim() !== '') continue;
      try {
        return JSON.parse(trimmed.slice(i, end + 1));
      } catch {
        // Not valid JSON; continue scanning.
      }
    }
    throw new Error('vibe produced no JSON');
  }
}

export function isVibeAvailable({ timeoutMs = 3000, spawnImpl, resolveBin } = {}) {
  return runVibeCommand(['--version'], { spawnImpl, timeoutMs, resolveBin })
    .then(() => true)
    .catch(() => false);
}

export function runVibeCommand(args, {
  cwd,
  spawnImpl = spawn,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxBuffer = DEFAULT_MAX_BUFFER_BYTES,
  resolveBin,
} = {}) {
  return new Promise((resolve, reject) => {
    assertSafeVibeArgs(args);
    const { command, prefixArgs } = resolveVibeSpawn(resolveBin);
    const proc = spawnImpl(command, [...prefixArgs, ...args], {
      cwd,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false,
    });
    const streams = {
      stdout: { text: '', bytes: 0 },
      stderr: { text: '', bytes: 0 },
    };
    let settled = false;
    const timer = setTimeout(() => {
      try { killVibeProcess(proc); } catch { /* already gone */ }
      finish(new Error(`vibe ${args.join(' ')} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    function finish(err, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(value);
    }

    function appendChunk(streamName, chunk) {
      if (settled) return;
      const buf = streams[streamName];
      const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      const bytes = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(text);
      buf.bytes += bytes;
      if (buf.bytes > maxBuffer) {
        try { killVibeProcess(proc); } catch { /* already gone */ }
        finish(new Error(`vibe ${args.join(' ')} ${streamName} exceeded maxBuffer (${maxBuffer} bytes)`));
        return;
      }
      buf.text += text;
    }

    proc.on('error', (err) => finish(err));
    proc.stdout?.on('data', (chunk) => appendChunk('stdout', chunk));
    proc.stderr?.on('data', (chunk) => appendChunk('stderr', chunk));
    proc.on('close', (code) => {
      if (code !== 0) {
        const detail = streams.stderr.text.trim() || streams.stdout.text.trim() || `exit ${code}`;
        finish(new Error(`vibe ${args.join(' ')} failed: ${detail}`));
        return;
      }
      finish(null, streams.stdout.text);
    });
  });
}
