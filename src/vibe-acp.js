// Binary resolution and ACP stdio spawn for Mistral Vibe (`vibe-acp`).
// `vibe-acp` is a standalone ACP binary (unlike `agy acp`, no subcommand
// argument is passed). One-shot `vibe <args>` commands resolve through
// resolveVibeBin/resolveVibeSpawn (VIBE_BIN override).
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import {
  unwrapWindowsShim as unwrapShimBase,
  killProcessTree,
  spawnAcpProcess,
} from './acp-client.js';

const SAFE_VIBE_ARG = /^[A-Za-z0-9][A-Za-z0-9._:+-]*$/;
const SAFE_VIBE_CLI_ARG = /^(?:[-A-Za-z0-9]|@[A-Za-z0-9])[-A-Za-z0-9._:+@/]*$/;

export function isSafeVibeArg(value) {
  return typeof value === 'string' && value.length > 0 && value.length < 200 && SAFE_VIBE_ARG.test(value);
}

export function assertSafeVibeArgs(args) {
  for (const arg of args) {
    if (typeof arg !== 'string' || !arg || arg.length > 200 || !SAFE_VIBE_CLI_ARG.test(arg)) {
      throw new Error(`invalid vibe argument: ${arg}`);
    }
  }
}

function resolveBin({ platform, pathVar, envBin, home, existsSyncImpl, baseName }) {
  if (envBin) return envBin;
  const win = platform === 'win32';
  const pathImpl = win ? path.win32 : path.posix;
  const preferred = win ? [`${baseName}.exe`] : [baseName];
  const fallbacks = win ? [`${baseName}.cmd`, `${baseName}.bat`] : [];
  const installDirs = [pathImpl.join(home, '.local', 'bin')];
  const dirs = [...String(pathVar || '').split(win ? ';' : ':'), ...installDirs].filter(Boolean);

  for (const name of [...preferred, ...fallbacks]) {
    for (const dir of dirs) {
      const candidate = pathImpl.join(dir, name);
      if (existsSyncImpl(candidate)) return candidate;
    }
  }
  return win ? `${baseName}.exe` : baseName;
}

// ACP agent binary (`vibe-acp`): VIBE_ACP_BIN override, then PATH, then ~/.local/bin.
export function resolveVibeAcpBin({
  platform = process.platform,
  pathVar = process.env.PATH,
  envBin = process.env.VIBE_ACP_BIN,
  home = homedir(),
  existsSyncImpl = existsSync,
} = {}) {
  return resolveBin({ platform, pathVar, envBin, home, existsSyncImpl, baseName: 'vibe-acp' });
}

// One-shot CLI binary (`vibe`): VIBE_BIN override, then PATH, then ~/.local/bin.
export function resolveVibeBin({
  platform = process.platform,
  pathVar = process.env.PATH,
  envBin = process.env.VIBE_BIN,
  home = homedir(),
  existsSyncImpl = existsSync,
} = {}) {
  return resolveBin({ platform, pathVar, envBin, home, existsSyncImpl, baseName: 'vibe' });
}

export function unwrapWindowsShim(command, options = {}) {
  return unwrapShimBase(command, { ...options, siblingExeNames: ['vibe-acp.exe', 'vibe.exe'] });
}

function resolveSpawn(resolveBinImpl, { platform = process.platform, unwrapShim = unwrapWindowsShim } = {}) {
  const command = resolveBinImpl();
  const unwrapped = unwrapShim(command);
  if (unwrapped) return { ...unwrapped, shell: false };
  const shell = platform === 'win32' && /\.(cmd|bat)$/i.test(command);
  return { command, prefixArgs: [], shell };
}

export function resolveVibeAcpSpawn(resolveBin = resolveVibeAcpBin, opts = {}) {
  return resolveSpawn(resolveBin, opts);
}

export function resolveVibeSpawn(resolveBin = resolveVibeBin, opts = {}) {
  return resolveSpawn(resolveBin, opts);
}

export const killVibeProcess = killProcessTree;

export function spawnVibeAgent({ cwd, spawnImpl = spawn, resolveBin, platform = process.platform } = {}) {
  const { command, prefixArgs, shell } = resolveVibeAcpSpawn(resolveBin, { platform });
  // `vibe-acp` speaks ACP directly - no subcommand argument (unlike `agy acp`).
  return spawnAcpProcess({
    command,
    args: [...prefixArgs],
    cwd,
    spawnImpl,
    shell,
  });
}
