import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  parseVibeConfigText,
  parseTomlString,
  parseTomlBool,
  parseTomlStringArray,
  serializeTomlStringArray,
  editMcpServerDisabledInText,
  editPluginEnabledInText,
  pluginNameFromKey,
  createVibeExtensions,
} from '../src/vibe-extensions.js';

const CONFIG_FIXTURE = `# vibe user config
enabled_plugins = ["alpha", "beta"]
disabled_plugins = ["gamma"]

[tools.bash]
allowlist_extra = ["ls"]

[[mcp_servers]]
name = "github"
transport = "http"
url = "https://example.com/mcp"

[[mcp_servers]]
name = "local-fs"
command = "npx"
disabled = true # keep this comment

[[models]]
alias = "large"
`;

test('parseTomlString/parseTomlBool/parseTomlStringArray are defensive', () => {
  assert.equal(parseTomlString('"hello"'), 'hello');
  assert.equal(parseTomlString('"a \\"quoted\\" b"'), 'a "quoted" b');
  assert.equal(parseTomlString("'literal'"), 'literal');
  assert.equal(parseTomlString('"unterminated'), null);
  assert.equal(parseTomlString('true'), null);
  assert.equal(parseTomlString(null), null);

  assert.equal(parseTomlBool('true'), true);
  assert.equal(parseTomlBool('false # comment'), false);
  assert.equal(parseTomlBool('yes'), null);
  assert.equal(parseTomlBool(''), null);

  assert.deepEqual(parseTomlStringArray('["a", "b"]'), ['a', 'b']);
  assert.deepEqual(parseTomlStringArray('["a",] # trailing'), ['a']);
  assert.deepEqual(parseTomlStringArray('[ "x,y", \'z\' ]'), ['x,y', 'z']);
  assert.deepEqual(parseTomlStringArray('[]'), []);
  assert.equal(parseTomlStringArray('"not an array"'), null);
  assert.equal(parseTomlStringArray('["unclosed"'), null);

  assert.equal(serializeTomlStringArray(['a', 'b"c']), '["a", "b\\"c"]');
  assert.equal(serializeTomlStringArray([]), '[]');
});

test('plugin arrays with comments keep every entry and every comment', () => {
  const text = 'enabled_plugins = [ # don\'t touch\n  # keep\n  "a",\n  "b", # ] "x"\n]\n[tools.bash]\n';
  assert.deepEqual(parseVibeConfigText(text).plugins.enabled.items, ['a', 'b']);
  assert.equal(
    editPluginEnabledInText(text, 'c', true),
    '# don\'t touch\n# keep\n# ] "x"\nenabled_plugins = ["a", "b", "c"]\n[tools.bash]\n',
  );
});

test('a plugin array the parser cannot read is never rewritten', () => {
  assert.throws(() => editPluginEnabledInText('enabled_plugins = ["a", 3]\n', 'c', true), /edit the file by hand/);
  assert.throws(() => editPluginEnabledInText('enabled_plugins = ["a",\n', 'c', true), /edit the file by hand/);
});

test('parseVibeConfigText finds mcp_servers tables and plugin arrays with line indices', () => {
  const parsed = parseVibeConfigText(CONFIG_FIXTURE);
  assert.equal(parsed.mcpServers.length, 2);

  const [github, localFs] = parsed.mcpServers;
  assert.equal(github.name, 'github');
  assert.equal(github.disabled, undefined);
  assert.equal(github.disabledLine, null);
  assert.ok(github.nameLine > github.headerLine);

  assert.equal(localFs.name, 'local-fs');
  assert.equal(localFs.disabled, true);
  assert.ok(localFs.disabledLine > localFs.nameLine);

  assert.deepEqual(parsed.plugins.enabled.items, ['alpha', 'beta']);
  assert.deepEqual(parsed.plugins.disabled.items, ['gamma']);
  assert.equal(parsed.plugins.enabled.key, 'enabled_plugins');
  assert.ok(parsed.firstTableLine > parsed.plugins.enabled.startLine);

  // Defensive: empty and garbage input.
  const empty = parseVibeConfigText('');
  assert.deepEqual(empty.mcpServers, []);
  assert.equal(empty.plugins.enabled, null);
  assert.equal(empty.firstTableLine, null);
  const garbage = parseVibeConfigText('not toml at all\n[[[[]\nkey without value');
  assert.deepEqual(garbage.mcpServers, []);
});

test('parseVibeConfigText handles multi-line plugin arrays', () => {
  const text = 'enabled_plugins = [\n  "alpha",\n  "beta",\n]\n\n[[mcp_servers]]\nname = "x"\n';
  const parsed = parseVibeConfigText(text);
  assert.deepEqual(parsed.plugins.enabled.items, ['alpha', 'beta']);
  assert.equal(parsed.plugins.enabled.startLine, 0);
  assert.equal(parsed.plugins.enabled.endLine, 3);
  assert.equal(parsed.mcpServers.length, 1);
  assert.equal(parsed.mcpServers[0].name, 'x');
});

test('editMcpServerDisabledInText flips disabled in place and preserves everything else', () => {
  // Disabling a server with no disabled key inserts one after the name line.
  const disabledResult = editMcpServerDisabledInText(CONFIG_FIXTURE, 'github', true);
  assert.equal(disabledResult.notFound, false);
  const expectedInsert = CONFIG_FIXTURE.replace(
    'name = "github"\n',
    'name = "github"\ndisabled = true\n',
  );
  assert.equal(disabledResult.text, expectedInsert);

  // Enabling a disabled server flips the value and keeps the trailing comment.
  const flipped = editMcpServerDisabledInText(CONFIG_FIXTURE, 'local-fs', false);
  assert.equal(flipped.notFound, false);
  assert.equal(
    flipped.text,
    CONFIG_FIXTURE.replace('disabled = true # keep this comment', 'disabled = false # keep this comment'),
  );

  // Re-disabling an already-disabled server is a no-op write (same text).
  const already = editMcpServerDisabledInText(CONFIG_FIXTURE, 'local-fs', true);
  assert.equal(already.text, CONFIG_FIXTURE);

  // Enabling a server with no disabled key is a no-op (absent means enabled).
  const noop = editMcpServerDisabledInText(CONFIG_FIXTURE, 'github', false);
  assert.equal(noop.notFound, false);
  assert.equal(noop.text, null);

  // Unknown server is reported, not written.
  const missing = editMcpServerDisabledInText(CONFIG_FIXTURE, 'nope', true);
  assert.equal(missing.notFound, true);
  assert.equal(missing.text, null);

  // Idempotence: disabling twice yields the same text the second time.
  const twice = editMcpServerDisabledInText(disabledResult.text, 'github', true);
  assert.equal(twice.text, disabledResult.text);
});

test('editPluginEnabledInText moves names between arrays and inserts missing keys before tables', () => {
  // Enable an already-disabled plugin: moves gamma to enabled_plugins.
  const enabled = editPluginEnabledInText(CONFIG_FIXTURE, 'gamma', true);
  assert.equal(
    enabled,
    CONFIG_FIXTURE
      .replace('enabled_plugins = ["alpha", "beta"]', 'enabled_plugins = ["alpha", "beta", "gamma"]')
      .replace('disabled_plugins = ["gamma"]', 'disabled_plugins = []'),
  );

  // Disable an enabled plugin.
  const disabled = editPluginEnabledInText(CONFIG_FIXTURE, 'alpha', false);
  assert.equal(
    disabled,
    CONFIG_FIXTURE
      .replace('enabled_plugins = ["alpha", "beta"]', 'enabled_plugins = ["beta"]')
      .replace('disabled_plugins = ["gamma"]', 'disabled_plugins = ["gamma", "alpha"]'),
  );

  // No-op when the config already reflects the request.
  assert.equal(editPluginEnabledInText(CONFIG_FIXTURE, 'alpha', true), null);
  assert.equal(editPluginEnabledInText(CONFIG_FIXTURE, 'gamma', false), null);

  // Missing target array is inserted before the first table header.
  const noPlugins = '[[mcp_servers]]\nname = "github"\n';
  const inserted = editPluginEnabledInText(noPlugins, 'delta', true);
  assert.equal(inserted, 'enabled_plugins = ["delta"]\n[[mcp_servers]]\nname = "github"\n');

  // Missing target array with no tables at all appends at the end.
  const bare = 'theme = "dark"\n';
  assert.equal(editPluginEnabledInText(bare, 'delta', false), 'theme = "dark"\ndisabled_plugins = ["delta"]\n');

  // Empty file.
  assert.equal(editPluginEnabledInText('', 'delta', true), 'enabled_plugins = ["delta"]\n');

  // Multi-line arrays are collapsed to a single line on edit; the rest is kept.
  const multiLine = 'enabled_plugins = [\n  "alpha",\n]\n\n[[mcp_servers]]\nname = "x"\n';
  assert.equal(
    editPluginEnabledInText(multiLine, 'beta', true),
    'enabled_plugins = ["alpha", "beta"]\n\n[[mcp_servers]]\nname = "x"\n',
  );
});

test('pluginNameFromKey strips source suffixes like the antigravity keys', () => {
  assert.equal(pluginNameFromKey('lint@vibe'), 'lint');
  assert.equal(pluginNameFromKey('lint'), 'lint');
  assert.equal(pluginNameFromKey('@scope/pkg@vibe'), '@scope/pkg');
  assert.equal(pluginNameFromKey('@scope/pkg'), '@scope/pkg');
  assert.equal(pluginNameFromKey('  @scope/pkg@user  '), '@scope/pkg');
});

test('createVibeExtensions reads status, toggles MCP servers and plugins via config.toml', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'cockpit-vibe-ext-'));
  const configPath = path.join(root, 'config.toml');
  try {
    await writeFile(configPath, CONFIG_FIXTURE);
    const ext = createVibeExtensions({ cwd: '/repo', dataDir: root });

    ext.setAvailableCommands([{ name: '/help', description: 'Show help' }, { name: '' }, null]);
    assert.deepEqual(await ext.supportedCommands(), [{ name: '/help', description: 'Show help' }]);

    // MCP status derives from the config entries.
    assert.deepEqual(await ext.mcpServerStatus(), [
      { name: 'github', status: 'pending', statusLabel: 'configured', source: 'vibe', canReconnect: false, error: null },
      { name: 'local-fs', status: 'disabled', statusLabel: 'disabled', source: 'vibe', canReconnect: false, error: null },
    ]);
    // Requested names not in the config get an 'unknown' row.
    assert.deepEqual(await ext.mcpServerStatus(['github', 'ghost']), [
      { name: 'github', status: 'pending', statusLabel: 'configured', source: 'vibe', canReconnect: false, error: null },
      { name: 'ghost', status: 'unknown', statusLabel: 'not configured', source: 'vibe', canReconnect: false, error: null },
    ]);

    // Toggle MCP: flips disabled and preserves the rest of the file.
    const toggled = await ext.toggleMcpServer('local-fs', true);
    assert.equal(toggled.restartRequired, true);
    assert.deepEqual(toggled.mcpServers.map((s) => [s.name, s.status]), [['github', 'pending'], ['local-fs', 'pending']]);
    assert.equal(
      await readFile(configPath, 'utf8'),
      CONFIG_FIXTURE.replace('disabled = true # keep this comment', 'disabled = false # keep this comment'),
    );

    const toggledOff = await ext.toggleMcpServer('github', false);
    assert.deepEqual(toggledOff.mcpServers.map((s) => [s.name, s.status]), [['github', 'disabled'], ['local-fs', 'pending']]);
    const afterOff = await readFile(configPath, 'utf8');
    assert.ok(afterOff.includes('name = "github"\ndisabled = true\n'));
    // Unrelated content is untouched.
    assert.ok(afterOff.includes('[tools.bash]\nallowlist_extra = ["ls"]'));
    assert.ok(afterOff.includes('[[models]]\nalias = "large"\n'));

    // Plugins: list reflects the arrays; toggling moves entries.
    assert.deepEqual(await ext.listPlugins(), [
      { name: 'alpha', version: null, source: 'vibe', enabled: true, restartRequired: true },
      { name: 'beta', version: null, source: 'vibe', enabled: true, restartRequired: true },
      { name: 'gamma', version: null, source: 'vibe', enabled: false, restartRequired: true },
    ]);

    const pluginToggle = await ext.setPluginEnabled('gamma@vibe', true);
    assert.equal(pluginToggle.restartRequired, true);
    assert.deepEqual(pluginToggle.plugins.map((p) => [p.name, p.enabled]), [['alpha', true], ['beta', true], ['gamma', true]]);
    const afterPlugin = await readFile(configPath, 'utf8');
    assert.ok(afterPlugin.includes('enabled_plugins = ["alpha", "beta", "gamma"]'));
    assert.ok(afterPlugin.includes('disabled_plugins = []'));

    // reloadPlugins returns the full panel shape.
    const reloaded = await ext.reloadPlugins();
    assert.deepEqual(reloaded.commands, [{ name: '/help', description: 'Show help' }]);
    assert.deepEqual(reloaded.agents, []);
    assert.equal(reloaded.plugins.length, 3);
    assert.equal(reloaded.mcpServers.length, 2);
    assert.equal(reloaded.error_count, 0);
    assert.equal(reloaded.restartRequired, true);

    // Invalid names fail before any write.
    const before = await readFile(configPath, 'utf8');
    await assert.rejects(() => ext.toggleMcpServer('--bad', true), /invalid MCP server name/);
    await assert.rejects(() => ext.toggleMcpServer('a b', false), /invalid MCP server name/);
    await assert.rejects(() => ext.toggleMcpServer('ghost', true), /not found in/);
    await assert.rejects(() => ext.setPluginEnabled('', true), /invalid plugin name/);
    await assert.rejects(() => ext.setPluginEnabled('-flag@vibe', false), /invalid plugin name/);
    await assert.rejects(() => ext.setPluginEnabled('bad;cmd@vibe', true), /invalid plugin name/);
    await assert.rejects(() => ext.setPluginEnabled('@vibe', true), /invalid plugin name/);
    await assert.rejects(() => ext.setPluginEnabled('@scope/', true), /invalid plugin name/);
    assert.equal(await readFile(configPath, 'utf8'), before);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('createVibeExtensions tolerates a missing config file and counts read errors on reload', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'cockpit-vibe-ext-missing-'));
  try {
    const ext = createVibeExtensions({ dataDir: root });
    assert.deepEqual(await ext.mcpServerStatus(), []);
    assert.deepEqual(await ext.listPlugins(), []);
    const reloaded = await ext.reloadPlugins();
    assert.deepEqual(reloaded.plugins, []);
    assert.deepEqual(reloaded.mcpServers, []);
    assert.equal(reloaded.error_count, 0);

    // Toggling against a missing file throws a clear not-found error.
    await assert.rejects(() => ext.toggleMcpServer('github', true), /not found in/);

    // Plugin toggle on a missing file creates the config with the new key.
    const created = await ext.setPluginEnabled('delta', true);
    assert.deepEqual(created.plugins, [
      { name: 'delta', version: null, source: 'vibe', enabled: true, restartRequired: true },
    ]);
    assert.equal(await readFile(path.join(root, 'config.toml'), 'utf8'), 'enabled_plugins = ["delta"]\n');
  } finally {
    await rm(root, { recursive: true, force: true });
  }

  // Read errors (non-ENOENT) surface on direct calls and are counted on reload.
  const failingExt = createVibeExtensions({
    dataDir: '/nonexistent',
    readFileImpl: async () => { throw new Error('EACCES: denied'); },
    writeFileImpl: async () => {},
  });
  await assert.rejects(() => failingExt.mcpServerStatus(), /EACCES/);
  await assert.rejects(() => failingExt.listPlugins(), /EACCES/);
  const reloaded = await failingExt.reloadPlugins();
  assert.equal(reloaded.error_count, 2);
  assert.deepEqual(reloaded.plugins, []);
  assert.deepEqual(reloaded.mcpServers, []);
});
