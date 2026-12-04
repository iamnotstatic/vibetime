import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'jsonc-parser';

// OpenCode's config directory is read at module load, so point it at a scratch
// before the first dist import. Nothing here may touch the real machine.
const configDir = mkdtempSync(join(tmpdir(), 'vibe-opencode-hooks-'));
process.env.OPENCODE_CONFIG_DIR = configDir;
process.env.HOME = mkdtempSync(join(tmpdir(), 'vibe-opencode-home-'));

mkdirSync(configDir, { recursive: true });
writeFileSync(join(configDir, 'opencode.json'), JSON.stringify({
  plugins: ['/somewhere/else/delegate-guard'],
  mcp: { servers: {} },
}, null, 2));

const {
  installOpencodeHooks,
  removeOpencodeHooks,
  hasOpencodeHooks,
  mergeOpencodePlugin,
  stripOpencodePlugin,
  PLUGIN_DIR,
  PLUGIN_PATH,
  configPath,
} = await import('../dist/opencode-hooks.js');

// OpenCode's own rules: comments and trailing commas are fine.
function readConfig() {
  return parse(readFileSync(configPath(), 'utf-8'), [], { allowTrailingComma: true, disallowComments: false });
}

test('install registers the plugin in opencode.json without touching other plugins', () => {
  installOpencodeHooks();

  assert.ok(existsSync(PLUGIN_PATH), 'plugin file written');
  assert.ok(hasOpencodeHooks());

  const config = readConfig();
  assert.deepEqual(config.plugins, ['/somewhere/else/delegate-guard', PLUGIN_DIR]);
  assert.deepEqual(config.mcp, { servers: {} }, 'unrelated keys survive');

  const source = readFileSync(PLUGIN_PATH, 'utf-8');
  assert.match(source, /__hook", event, "--tool", "opencode"/);
  assert.match(source, /vibetime:opencode:/);
});

test('install is idempotent', () => {
  const before = readFileSync(PLUGIN_PATH, 'utf-8');
  const configBefore = readFileSync(configPath(), 'utf-8');

  installOpencodeHooks();
  installOpencodeHooks();

  assert.equal(readFileSync(PLUGIN_PATH, 'utf-8'), before);
  assert.equal(readFileSync(configPath(), 'utf-8'), configBefore);
  assert.equal(readConfig().plugins.filter((p) => p === PLUGIN_DIR).length, 1);
});

test('a moved checkout is replaced, not duplicated', () => {
  const stale = join('/old/checkout/plugins', 'vibetime');
  const config = { ...readConfig(), plugins: [stale, '/somewhere/else/delegate-guard'] };
  writeFileSync(configPath(), JSON.stringify(config));

  installOpencodeHooks();

  assert.deepEqual(readConfig().plugins, ['/somewhere/else/delegate-guard', PLUGIN_DIR]);
});

test('uninstall removes only our entry and the plugin directory', () => {
  removeOpencodeHooks();

  assert.equal(existsSync(PLUGIN_DIR), false);
  assert.equal(hasOpencodeHooks(), false);
  assert.deepEqual(readConfig().plugins, ['/somewhere/else/delegate-guard']);
});

test('removal is a no-op when nothing is installed', () => {
  const before = readFileSync(configPath(), 'utf-8');
  removeOpencodeHooks();
  assert.equal(readFileSync(configPath(), 'utf-8'), before);
});

test('a machine without OpenCode is left alone', () => {
  rmSync(configDir, { recursive: true, force: true });

  installOpencodeHooks();

  assert.equal(existsSync(configDir), false, 'no config directory created');
  assert.equal(existsSync(PLUGIN_PATH), false);
});

test('an unparseable config is never clobbered', () => {
  mkdirSync(configDir, { recursive: true });
  writeFileSync(configPath(), '{ not json');

  installOpencodeHooks();
  removeOpencodeHooks();

  assert.equal(readFileSync(configPath(), 'utf-8'), '{ not json');
});

test('merge and strip keep foreign entries and tolerate a V1-style config', () => {
  const merged = mergeOpencodePlugin({ plugin: ['v1'], plugins: ['a'] }, PLUGIN_DIR);
  assert.deepEqual(merged.config.plugins, ['a', PLUGIN_DIR]);
  assert.equal(merged.added, true);
  assert.deepEqual(merged.config.plugin, ['v1'], 'the V1 key is untouched');

  const stripped = stripOpencodePlugin(merged.config, PLUGIN_DIR);
  assert.deepEqual(stripped.config.plugins, ['a']);
  assert.equal(stripped.removed, true);
  assert.equal(stripOpencodePlugin({}, PLUGIN_DIR).removed, false);
});

// Each of these owns the config directory for its test; the module froze the
// directory at import, but the file inside it can change.
function reset(contents, file = 'opencode.json') {
  rmSync(configDir, { recursive: true, force: true });
  mkdirSync(configDir, { recursive: true });
  if (contents !== undefined) writeFileSync(join(configDir, file), contents);
}

test('a commented config keeps its comments and other keys, and gains one entry', () => {
  reset(`{
  // providers are mine; this comment has to survive a repair
  "provider": { "openai": { "options": { "reasoningEffort": "high" } } },
  "plugins": [
    "/somewhere/else/delegate-guard",
  ],
}
`);

  installOpencodeHooks();

  const text = readFileSync(configPath(), 'utf-8');
  assert.match(text, /providers are mine; this comment has to survive a repair/);
  assert.deepEqual(readConfig(), {
    provider: { openai: { options: { reasoningEffort: 'high' } } },
    plugins: ['/somewhere/else/delegate-guard', PLUGIN_DIR],
  });
  assert.equal(text.split(PLUGIN_DIR).length - 1, 1, 'exactly one vibetime entry');
});

test('an opencode.jsonc setup is updated in place, never shadowed', () => {
  reset(`{
  // jsonc is the only config on this machine
  "plugins": ["/somewhere/else/delegate-guard"],
}
`, 'opencode.jsonc');

  installOpencodeHooks();

  assert.equal(configPath(), join(configDir, 'opencode.jsonc'));
  assert.equal(existsSync(join(configDir, 'opencode.json')), false, 'no shadowing opencode.json');
  assert.match(readFileSync(configPath(), 'utf-8'), /jsonc is the only config on this machine/);
  assert.deepEqual(readConfig().plugins, ['/somewhere/else/delegate-guard', PLUGIN_DIR]);

  removeOpencodeHooks();

  assert.equal(existsSync(join(configDir, 'opencode.json')), false);
  assert.deepEqual(readConfig().plugins, ['/somewhere/else/delegate-guard']);
});

test('a malformed config is left byte-identical by install and uninstall', () => {
  reset(`{
  // comments are fine, but a missing brace is not
  "plugins": ["/somewhere/else/delegate-guard"]
`);

  installOpencodeHooks();
  removeOpencodeHooks();

  assert.equal(readFileSync(configPath(), 'utf-8'), `{
  // comments are fine, but a missing brace is not
  "plugins": ["/somewhere/else/delegate-guard"]
`);
  assert.equal(existsSync(PLUGIN_DIR), false, 'no half install left behind');
});

test('a config that holds only comments is empty, not unreadable', () => {
  reset('// nothing here yet\n');

  installOpencodeHooks();

  const text = readFileSync(configPath(), 'utf-8');
  assert.match(text, /nothing here yet/, 'the comment survives');
  assert.deepEqual(readConfig().plugins, [PLUGIN_DIR]);
});

test('an entry left in the other config file is cleared on install and uninstall', () => {
  reset(undefined);
  const json = join(configDir, 'opencode.json');
  const jsonc = join(configDir, 'opencode.jsonc');
  // The user moved from opencode.json to opencode.jsonc with our entry in both.
  writeFileSync(json, JSON.stringify({ plugins: ['/somewhere/else/delegate-guard', PLUGIN_DIR] }, null, 2) + '\n');
  writeFileSync(jsonc, '{\n  // the file OpenCode writes to now\n  "plugins": ["/somewhere/else/delegate-guard"],\n}\n');

  installOpencodeHooks();

  assert.equal(configPath(), jsonc);
  assert.deepEqual(JSON.parse(readFileSync(json, 'utf-8')).plugins, ['/somewhere/else/delegate-guard']);
  assert.deepEqual(readConfig().plugins, ['/somewhere/else/delegate-guard', PLUGIN_DIR]);

  removeOpencodeHooks();

  assert.deepEqual(JSON.parse(readFileSync(json, 'utf-8')).plugins, ['/somewhere/else/delegate-guard']);
  assert.deepEqual(readConfig().plugins, ['/somewhere/else/delegate-guard']);
  assert.equal(existsSync(PLUGIN_DIR), false);
});
