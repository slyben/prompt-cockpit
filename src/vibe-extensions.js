// Mistral Vibe MCP / plugin panel backend backed by the user config file
// `$VIBE_HOME/config.toml` (default `~/.vibe/config.toml`) instead of CLI
// commands - vibe has no headless `mcp`/`plugin` subcommands. Mirrors the
// createAntigravityExtensions contract so session handles and the registry can
// drive it identically:
//   - MCP servers live in `[[mcp_servers]]` tables (keys: name, transport,
//     url/command, optional disabled bool). Toggling flips `disabled`.
//   - Plugins toggle via the top-level `enabled_plugins` / `disabled_plugins`
//     string arrays.
//
// There is no TOML dependency in package.json, so this module carries a small
// targeted parser/editor for exactly those keys. Writes are line-splice edits
// on the original text: everything outside the edited key line(s) is preserved
// byte-for-byte (comments, ordering, formatting, other tables). Only the user
// config is read/edited; project-local `.vibe/config.toml` (trusted folders)
// is intentionally out of scope. `listPlugins` reflects the config arrays
// only - vibe exposes no headless plugin inventory, so plugins that are
// installed but absent from both arrays are not listed.
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { writeTextAtomic, withPathLock } from './json-store.js';
import { vibeDataDir } from './vibe-cli.js';
import { isSafeVibeArg } from './vibe-acp.js';

const MCP_SERVER_NAME_RE = /^(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._/@-]*(?::[A-Za-z0-9._/@-]+)?$/;
const SCOPED_PLUGIN_NAME_RE = /^@[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._:+-]*$/;
const ARRAY_TABLE_RE = /^\s*\[\[\s*([^\]]+?)\s*\]\]/;
const TABLE_RE = /^\s*\[\s*([^\[\]]+?)\s*\]/;
const KEY_VALUE_RE = /^(\s*)([A-Za-z0-9_-]+)\s*=\s*/;

export function pluginNameFromKey(pluginKey) {
  const raw = String(pluginKey || '').trim();
  const at = raw.lastIndexOf('@');
  return (at > 0 ? raw.slice(0, at) : raw).trim();
}

function isSafeMcpServerName(name) {
  return isSafeVibeArg(name)
    || (typeof name === 'string' && name.length < 200 && MCP_SERVER_NAME_RE.test(name));
}

function isSafePluginName(name) {
  return isSafeVibeArg(name)
    || (typeof name === 'string' && name.length < 200 && SCOPED_PLUGIN_NAME_RE.test(name));
}

function stripTerminator(line) {
  return line.replace(/\r?\n$/, '');
}

function lineTerminator(line) {
  const match = line.match(/(\r?\n)$/);
  return match ? match[1] : '';
}

function detectEol(lines) {
  for (const line of lines) {
    const term = lineTerminator(line);
    if (term) return term;
  }
  return '\n';
}

// --- Minimal TOML value parsing (defensive: returns null on anything odd) ---

export function parseTomlString(raw) {
  const s = String(raw ?? '').trim();
  if (s.startsWith('"')) {
    let out = '';
    for (let i = 1; i < s.length; i += 1) {
      const ch = s[i];
      if (ch === '\\') {
        const next = s[i + 1];
        const map = { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\', '0': '\0' };
        out += Object.hasOwn(map, next) ? map[next] : (next ?? '');
        i += 1;
        continue;
      }
      if (ch === '"') return out;
      out += ch;
    }
    return null; // unterminated basic string
  }
  if (s.startsWith("'")) {
    const end = s.indexOf("'", 1);
    if (end < 0) return null;
    return s.slice(1, end);
  }
  return null;
}

export function parseTomlBool(raw) {
  const match = String(raw ?? '').trim().match(/^(true|false)\b/);
  return match ? match[1] === 'true' : null;
}

export function parseTomlStringArray(raw) {
  const s = String(raw ?? '').trim();
  if (!s.startsWith('[')) return null;
  let depth = 0;
  let inString = null;
  let escaped = false;
  let end = -1;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\' && inString === '"') escaped = true;
      else if (ch === inString) inString = null;
      continue;
    }
    if (ch === '"' || ch === "'") { inString = ch; continue; }
    if (ch === '#') {
      const eol = s.indexOf('\n', i);
      i = eol < 0 ? s.length : eol;
      continue;
    }
    if (ch === '[') depth += 1;
    else if (ch === ']') {
      depth -= 1;
      if (depth === 0) { end = i; break; }
    }
  }
  if (end < 0) return null;
  const inner = s.slice(1, end);
  // Multi-line strings are beyond this parser: refuse rather than mangle.
  if (inner.includes('"""') || inner.includes("'''")) return null;
  const items = [];
  let cur = '';
  let inStr = null;
  let esc = false;
  let inComment = false;
  let unreadable = false;
  const flush = () => {
    const raw = cur.trim();
    const value = parseTomlString(raw);
    if (value) items.push(value);
    else if (raw && value === null) unreadable = true;
    cur = '';
  };
  for (const ch of inner) {
    if (inComment) {
      if (ch === '\n') inComment = false;
      continue;
    }
    if (inStr) {
      cur += ch;
      if (esc) esc = false;
      else if (ch === '\\' && inStr === '"') esc = true;
      else if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'") { inStr = ch; cur += ch; continue; }
    if (ch === '#') { inComment = true; continue; }
    if (ch === ',') { flush(); continue; }
    cur += ch;
  }
  flush();
  return unreadable ? null : items;
}

export function serializeTomlStringArray(items) {
  return `[${items.map((item) => JSON.stringify(item)).join(', ')}]`;
}

// --- Targeted config parser -------------------------------------------------

// Finds the last line of an array value that starts on startLine (values may
// span multiple lines). Returns startLine when unbalanced/invalid.
function scanArrayEndLine(lines, startLine, valueOffset) {
  let depth = 0;
  let inString = null;
  let escaped = false;
  let started = false;
  for (let i = startLine; i < lines.length; i += 1) {
    const line = stripTerminator(lines[i]);
    const from = i === startLine ? valueOffset : 0;
    for (let j = from; j < line.length; j += 1) {
      const ch = line[j];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\' && inString === '"') escaped = true;
        else if (ch === inString) inString = null;
        continue;
      }
      if (ch === '"' || ch === "'") { inString = ch; continue; }
      if (ch === '#') break;
      if (ch === '[') { depth += 1; started = true; } else if (ch === ']') {
        depth -= 1;
        if (started && depth === 0) return i;
      }
    }
  }
  return startLine;
}

function joinedValue(lines, startLine, endLine, valueOffset) {
  const parts = [];
  for (let i = startLine; i <= endLine && i < lines.length; i += 1) {
    parts.push(stripTerminator(lines[i]));
  }
  return parts.join('\n').slice(valueOffset);
}

// The comments inside an array value, so a rewrite on one line can keep them.
function commentsIn(lines, startLine, endLine, valueOffset) {
  const out = [];
  let inString = null;
  let escaped = false;
  for (let i = startLine; i <= endLine && i < lines.length; i += 1) {
    const line = stripTerminator(lines[i]);
    for (let j = i === startLine ? valueOffset : 0; j < line.length; j += 1) {
      const ch = line[j];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\' && inString === '"') escaped = true;
        else if (ch === inString) inString = null;
        continue;
      }
      if (ch === '"' || ch === "'") inString = ch;
      else if (ch === '#') { out.push(line.slice(j)); break; }
    }
  }
  return out;
}

function arrayLines(entry, items, eol) {
  return [...entry.comments, `${entry.key} = ${serializeTomlStringArray(items)}`]
    .map((line) => `${entry.indent}${line}`)
    .join(eol);
}

// Parses just the keys vibe-extensions cares about, keeping line indices so
// edits can splice the original text. Everything else is ignored.
export function parseVibeConfigText(text) {
  const lines = String(text ?? '').split(/(?<=\n)/).filter((l) => l.length > 0);
  const parsed = {
    lines,
    eol: detectEol(lines),
    mcpServers: [],
    plugins: { enabled: null, disabled: null },
    firstTableLine: null,
  };
  let context = null; // { kind, name, headerLine, server? }

  const closeContext = (atLine) => {
    if (context?.server && context.server.bodyEnd === null) {
      context.server.bodyEnd = atLine;
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = stripTerminator(lines[i]);
    if (!line.trim()) continue;

    const arrMatch = line.match(ARRAY_TABLE_RE);
    const tblMatch = arrMatch ? null : line.match(TABLE_RE);
    if (arrMatch || tblMatch) {
      closeContext(i);
      if (parsed.firstTableLine === null) parsed.firstTableLine = i;
      const name = (arrMatch || tblMatch)[1].trim();
      context = { kind: arrMatch ? 'array' : 'table', name, headerLine: i, server: null };
      if (arrMatch && name === 'mcp_servers') {
        const server = {
          name: null,
          disabled: undefined,
          headerLine: i,
          nameLine: null,
          disabledLine: null,
          indent: '',
          bodyEnd: null,
        };
        parsed.mcpServers.push(server);
        context.server = server;
      }
      continue;
    }

    const kv = line.match(KEY_VALUE_RE);
    if (!kv) continue;
    const key = kv[2];
    const valueOffset = kv[0].length;
    const valueRaw = line.slice(valueOffset);
    let endLine = i;
    if (valueRaw.trimStart().startsWith('[')) {
      endLine = scanArrayEndLine(lines, i, valueOffset);
    }

    if (context?.server) {
      const server = context.server;
      if (key === 'name' && server.nameLine === null) {
        server.nameLine = i;
        server.name = parseTomlString(valueRaw);
        server.indent = kv[1];
      } else if (key === 'disabled' && server.disabledLine === null) {
        server.disabledLine = i;
        server.disabled = parseTomlBool(valueRaw);
        if (!server.indent) server.indent = kv[1];
      } else if (!server.indent && kv[1]) {
        server.indent = kv[1];
      }
    } else if (!context && (key === 'enabled_plugins' || key === 'disabled_plugins')) {
      const items = parseTomlStringArray(joinedValue(lines, i, endLine, valueOffset));
      parsed.plugins[key === 'enabled_plugins' ? 'enabled' : 'disabled'] = {
        key,
        items: items || [],
        unreadable: items === null,
        comments: commentsIn(lines, i, endLine, valueOffset),
        startLine: i,
        endLine,
        indent: kv[1],
      };
    }
    if (endLine > i) i = endLine; // skip multi-line array bodies
  }
  closeContext(lines.length);
  for (const server of parsed.mcpServers) {
    if (server.bodyEnd === null) server.bodyEnd = lines.length;
  }
  return parsed;
}

// --- Line-splice editors (preserve everything outside the edited span) ------

function replaceLineSpan(parsed, startLine, endLine, content) {
  const lines = [...parsed.lines];
  const term = lineTerminator(lines[endLine] || '');
  lines.splice(startLine, endLine - startLine + 1, content + term);
  return lines.join('');
}

function insertLineAt(parsed, atLine, content) {
  const lines = [...parsed.lines];
  const eol = parsed.eol;
  if (atLine <= 0) {
    lines.unshift(content + eol);
  } else if (atLine >= lines.length) {
    if (lines.length > 0 && !lineTerminator(lines[lines.length - 1])) {
      lines[lines.length - 1] += eol;
      lines.push(content); // keep the no-trailing-newline style
    } else {
      lines.push(content + eol);
    }
  } else {
    lines.splice(atLine, 0, content + eol);
  }
  return lines.join('');
}

// Flips `disabled` inside the [[mcp_servers]] table named `name`.
// Returns { text } (text null when no write is needed) or { notFound: true }.
export function editMcpServerDisabledInText(text, name, disabled) {
  const parsed = parseVibeConfigText(text);
  const server = parsed.mcpServers.find((s) => s.name === name);
  if (!server) return { notFound: true, text: null };
  const value = disabled ? 'true' : 'false';
  if (server.disabledLine !== null) {
    const original = stripTerminator(parsed.lines[server.disabledLine]);
    const next = /(=\s*)(true|false)\b/.test(original)
      ? original.replace(/(=\s*)(true|false)\b/, (m, prefix) => prefix + value)
      : `${server.indent}disabled = ${value}`;
    return { notFound: false, text: replaceLineSpan(parsed, server.disabledLine, server.disabledLine, next) };
  }
  if (!disabled) {
    return { notFound: false, text: null }; // no disabled key means enabled already
  }
  const atLine = (server.nameLine ?? server.headerLine) + 1;
  return { notFound: false, text: insertLineAt(parsed, atLine, `${server.indent}disabled = true`) };
}

// Moves `name` between the top-level enabled_plugins / disabled_plugins
// arrays. Returns the new text, or null when the config already reflects the
// requested state. A missing target array is inserted before the first table
// header (TOML requires top-level keys to precede any [table]).
export function editPluginEnabledInText(text, name, enabled) {
  const parsed = parseVibeConfigText(text);
  const target = enabled ? parsed.plugins.enabled : parsed.plugins.disabled;
  const opposite = enabled ? parsed.plugins.disabled : parsed.plugins.enabled;
  if (target?.unreadable || opposite?.unreadable) {
    throw new Error('could not read the plugin lists in config.toml; edit the file by hand');
  }
  const targetHas = target ? target.items.includes(name) : false;
  const oppositeHas = opposite ? opposite.items.includes(name) : false;
  if (targetHas && !oppositeHas) return null;

  const ops = [];
  if (oppositeHas) {
    const items = opposite.items.filter((item) => item !== name);
    ops.push({
      start: opposite.startLine,
      end: opposite.endLine,
      content: arrayLines(opposite, items, parsed.eol),
    });
  }
  if (!targetHas) {
    const items = target ? [...target.items, name] : [name];
    if (target) {
      ops.push({
        start: target.startLine,
        end: target.endLine,
        content: arrayLines(target, items, parsed.eol),
      });
    } else {
      ops.push({
        insertAt: parsed.firstTableLine ?? parsed.lines.length,
        content: `${enabled ? 'enabled_plugins' : 'disabled_plugins'} = ${serializeTomlStringArray(items)}`,
      });
    }
  }

  // Apply bottom-up so earlier line indices stay valid.
  ops.sort((a, b) => (b.start ?? b.insertAt) - (a.start ?? a.insertAt));
  let out = text;
  for (const op of ops) {
    const current = parseVibeConfigText(out);
    if (op.insertAt !== undefined) {
      out = insertLineAt(current, op.insertAt, op.content);
    } else {
      out = replaceLineSpan(current, op.start, op.end, op.content);
    }
  }
  return out;
}

// --- Panel row shapes (match parseAgyMcpList / pluginsFromAgyJson) ----------

function mcpRowForServer(server) {
  const disabled = server.disabled === true;
  return {
    name: server.name,
    status: disabled ? 'disabled' : 'pending',
    statusLabel: disabled ? 'disabled' : 'configured',
    source: 'vibe',
    canReconnect: false,
    error: null,
  };
}

function unknownMcpRow(name) {
  return {
    name,
    status: 'unknown',
    statusLabel: 'not configured',
    source: 'vibe',
    canReconnect: false,
    error: null,
  };
}

function pluginRowsFromParsed(parsed) {
  const enabled = new Set(parsed.plugins.enabled?.items || []);
  const disabled = new Set(parsed.plugins.disabled?.items || []);
  const names = [...new Set([...enabled, ...disabled])];
  return names.map((name) => ({
    name,
    version: null,
    source: 'vibe',
    // An entry in both arrays is contradictory; fail closed to disabled.
    enabled: enabled.has(name) && !disabled.has(name),
    restartRequired: true,
  }));
}

// Atomic, so a crash cannot truncate the config. Writes through a symlink
// (a dotfiles setup) and keeps the file's permissions.
async function writeConfig(filePath, content) {
  let target = filePath;
  let mode;
  try {
    target = await realpath(filePath);
    mode = (await stat(target)).mode & 0o777;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  await writeTextAtomic(target, content, { mode });
}

// --- Extensions factory ------------------------------------------------------

export function createVibeExtensions({
  cwd,
  dataDir = vibeDataDir(),
  readFileImpl = (filePath) => readFile(filePath, 'utf8'),
  writeFileImpl = writeConfig,
} = {}) {
  // `cwd` is accepted for contract parity with createAntigravityExtensions but
  // only the user config (dataDir/config.toml) is read and edited.
  void cwd;
  const configPath = path.join(dataDir, 'config.toml');
  let liveCommands = [];

  async function readConfigText() {
    try {
      return await readFileImpl(configPath);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return '';
      throw err;
    }
  }

  async function loadParsed() {
    return parseVibeConfigText(await readConfigText());
  }

  async function mcpServerStatusImpl(names) {
    const parsed = await loadParsed();
    const rows = parsed.mcpServers
      .filter((server) => typeof server.name === 'string' && server.name)
      .map(mcpRowForServer);
    if (!Array.isArray(names)) return rows;
    const byName = new Map(rows.map((row) => [row.name, row]));
    return names.map((name) => byName.get(name) || unknownMcpRow(name));
  }

  async function listPluginsImpl() {
    return pluginRowsFromParsed(await loadParsed());
  }

  return {
    setAvailableCommands(commands) {
      if (!Array.isArray(commands)) return;
      liveCommands = commands
        .filter((c) => c && typeof c.name === 'string' && c.name)
        .map((c) => ({ name: c.name, description: c.description || '' }));
    },
    async supportedCommands() {
      return liveCommands;
    },
    async mcpServerStatus(names) {
      return mcpServerStatusImpl(names);
    },
    async toggleMcpServer(serverName, enabled) {
      if (!isSafeMcpServerName(serverName)) {
        throw new Error(`invalid MCP server name: ${serverName}`);
      }
      await withPathLock(configPath, async () => {
        const text = await readConfigText();
        // `enabled` is the desired server state; the config key is `disabled`.
        const result = editMcpServerDisabledInText(text, serverName, !enabled);
        if (result.notFound) {
          throw new Error(`MCP server "${serverName}" not found in ${configPath}`);
        }
        if (result.text !== null) await writeFileImpl(configPath, result.text);
      });
      return {
        mcpServers: await mcpServerStatusImpl(),
        restartRequired: true,
      };
    },
    async listPlugins() {
      return listPluginsImpl();
    },
    async setPluginEnabled(pluginKey, enabled) {
      const name = pluginNameFromKey(pluginKey);
      if (!isSafePluginName(name)) {
        throw new Error(`invalid plugin name: ${pluginKey}`);
      }
      await withPathLock(configPath, async () => {
        const text = await readConfigText();
        const next = editPluginEnabledInText(text, name, Boolean(enabled));
        if (next !== null) await writeFileImpl(configPath, next);
      });
      return {
        plugins: await listPluginsImpl(),
        restartRequired: true,
      };
    },
    async reloadPlugins() {
      let plugins = [];
      let mcpServers = [];
      let errorCount = 0;
      try {
        plugins = await listPluginsImpl();
      } catch {
        errorCount += 1;
      }
      try {
        mcpServers = await mcpServerStatusImpl();
      } catch {
        errorCount += 1;
      }
      return {
        commands: [...liveCommands],
        agents: [],
        plugins,
        mcpServers,
        error_count: errorCount,
        restartRequired: true,
      };
    },
  };
}
