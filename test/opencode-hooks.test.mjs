import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// OpenCode's config directory is read at module load, so point it at a scratch
// before the first dist import. Nothing here may touch the real machine.
const configDir = mkdtempSync(join(tmpdir(), 'vibe-opencode-hooks-'));
process.env.OPENCODE_CONFIG_DIR = configDir;
process.env.HOME = mkdtempSync(join(tmpdir(), 'vibe-opencode-home-'));

const jsonPath = join(configDir, 'opencode.json');
const jsoncPath = join(configDir, 'opencode.jsonc');
const OTHER = '/somewhere/else/delegate-guard';

// Each test owns the config directory; the module froze the path at import,
// but the files inside it can change.
function reset(files = {}) {
  rmSync(configDir, { recursive: true, force: true });
  mkdirSync(configDir, { recursive: true });
  for (const [name, contents] of Object.entries(files)) writeFileSync(join(configDir, name), contents);
}

const {
  installOpencodeHooks,
  removeOpencodeHooks,
  hasOpencodeHooks,
  stripOpencodePlugin,
  PLUGIN_DIR,
  PLUGIN_PATH,
} = await import('../dist/opencode-hooks.js');

test('install writes the plugin and leaves the OpenCode config byte-identical', () => {
  const config = JSON.stringify({ plugins: [OTHER], mcp: { servers: {} } }, null, 2);
  reset({ 'opencode.json': config });

  installOpencodeHooks();

  assert.ok(existsSync(PLUGIN_PATH), 'plugin file written');
  assert.ok(hasOpencodeHooks());
  assert.equal(readFileSync(jsonPath, 'utf-8'), config, 'no plugins entry added: OpenCode finds plugins/vibetime itself');
  assert.equal(existsSync(jsoncPath), false);

  const source = readFileSync(PLUGIN_PATH, 'utf-8');
  assert.match(source, /__hook", event, "--tool", "opencode"/);
  assert.match(source, /vibetime:opencode:/);
});

test('install is idempotent', () => {
  const before = readFileSync(PLUGIN_PATH, 'utf-8');
  const configBefore = readFileSync(jsonPath, 'utf-8');

  installOpencodeHooks();
  installOpencodeHooks();

  assert.equal(readFileSync(PLUGIN_PATH, 'utf-8'), before);
  assert.equal(readFileSync(jsonPath, 'utf-8'), configBefore);
});

test('install works when OpenCode has no config file yet, and writes none', () => {
  reset();

  installOpencodeHooks();

  assert.ok(existsSync(PLUGIN_PATH));
  assert.equal(existsSync(jsonPath), false);
  assert.equal(existsSync(jsoncPath), false);
});

test('uninstall removes the plugin directory and leaves the config alone', () => {
  const config = JSON.stringify({ plugins: [OTHER] }, null, 2);
  reset({ 'opencode.json': config });
  installOpencodeHooks();

  removeOpencodeHooks();

  assert.equal(existsSync(PLUGIN_DIR), false);
  assert.equal(hasOpencodeHooks(), false);
  assert.equal(readFileSync(jsonPath, 'utf-8'), config);
});

test('removal is a no-op when nothing is installed', () => {
  const config = JSON.stringify({ plugins: [OTHER] });
  reset({ 'opencode.json': config });
  removeOpencodeHooks();
  assert.equal(readFileSync(jsonPath, 'utf-8'), config);
});

test('a machine without OpenCode is left alone', () => {
  rmSync(configDir, { recursive: true, force: true });

  installOpencodeHooks();

  assert.equal(existsSync(configDir), false, 'no config directory created');
  assert.equal(existsSync(PLUGIN_PATH), false);
});

test('a malformed config is left byte-identical, and does not block the plugin', () => {
  const broken = `{
  // comments are fine, but a missing brace is not
  "plugins": ["${OTHER}"]
`;
  reset({ 'opencode.json': broken });

  installOpencodeHooks();
  assert.ok(existsSync(PLUGIN_PATH), 'the plugin does not depend on the config');
  removeOpencodeHooks();

  assert.equal(readFileSync(jsonPath, 'utf-8'), broken);
  assert.equal(existsSync(PLUGIN_DIR), false);
});

test('an entry an earlier build added is removed on install, keeping comments and other keys', () => {
  reset({ 'opencode.jsonc': `{
  // providers are mine; this comment has to survive a repair
  "provider": { "openai": { "options": { "reasoningEffort": "high" } } },
  "plugins": [
    "${OTHER}",
    "${PLUGIN_DIR}",
  ],
}
` });

  installOpencodeHooks();

  const text = readFileSync(jsoncPath, 'utf-8');
  assert.match(text, /providers are mine; this comment has to survive a repair/);
  assert.equal(text.includes(PLUGIN_DIR), false, 'our entry is gone');
  assert.ok(text.includes(OTHER), 'the foreign plugin stays');
  assert.equal(existsSync(jsonPath), false, 'no shadowing opencode.json');
});

test('an entry in either config file is cleared on install and uninstall', () => {
  reset({
    'opencode.json': JSON.stringify({ plugins: [OTHER, PLUGIN_DIR] }, null, 2) + '\n',
    'opencode.jsonc': `{\n  // the file OpenCode writes to now\n  "plugins": ["${PLUGIN_DIR}"],\n}\n`,
  });

  installOpencodeHooks();

  assert.deepEqual(JSON.parse(readFileSync(jsonPath, 'utf-8')).plugins, [OTHER]);
  assert.equal(readFileSync(jsoncPath, 'utf-8').includes(PLUGIN_DIR), false);
  assert.match(readFileSync(jsoncPath, 'utf-8'), /the file OpenCode writes to now/);

  writeFileSync(jsonPath, JSON.stringify({ plugins: [OTHER, PLUGIN_DIR] }));
  removeOpencodeHooks();

  assert.deepEqual(JSON.parse(readFileSync(jsonPath, 'utf-8')).plugins, [OTHER]);
  assert.equal(existsSync(PLUGIN_DIR), false);
});

test('strip keeps foreign entries and tolerates a V1-style config', () => {
  const stripped = stripOpencodePlugin({ plugin: ['v1'], plugins: ['a', PLUGIN_DIR] }, PLUGIN_DIR);
  assert.deepEqual(stripped.config.plugins, ['a']);
  assert.deepEqual(stripped.config.plugin, ['v1'], 'the V1 key is untouched');
  assert.equal(stripped.removed, true);
  assert.equal(stripOpencodePlugin({}, PLUGIN_DIR).removed, false);
});

test('our entry is the only one: the plugins key goes too, since an old OpenCode rejects even an empty one', () => {
  reset({ 'opencode.json': JSON.stringify({ theme: 'x', plugins: [PLUGIN_DIR] }, null, 2) + '\n' });

  installOpencodeHooks();

  assert.deepEqual(JSON.parse(readFileSync(jsonPath, 'utf-8')), { theme: 'x' });
  assert.equal(stripOpencodePlugin({ plugins: [PLUGIN_DIR] }, PLUGIN_DIR).config.plugins, undefined);
});
