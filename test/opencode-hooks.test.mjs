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

const {
  installOpencodeHooks,
  removeOpencodeHooks,
  hasOpencodeHooks,
  PLUGIN_DIR,
  PLUGIN_PATH,
  opencodeDir,
} = await import('../dist/opencode-hooks.js');

// Each test owns the config directory; the module froze the path at import,
// but the files inside it can change.
function reset(files = {}) {
  rmSync(configDir, { recursive: true, force: true });
  mkdirSync(configDir, { recursive: true });
  for (const [name, contents] of Object.entries(files)) writeFileSync(join(configDir, name), contents);
}

// Vibetime never reads or writes OpenCode's config: an OpenCode older than
// 1.18.16 refuses to start on a top-level `plugins` key it does not know.
const configs = {
  'opencode.json': JSON.stringify({ plugins: ['/somewhere/else/delegate-guard'], mcp: { servers: {} } }, null, 2),
  'opencode.jsonc': `{\n  // mine\n  "plugin": ["v1-plugin"],\n}\n`,
};

test('install writes the plugin and never touches the OpenCode config', () => {
  reset(configs);

  installOpencodeHooks();

  assert.ok(existsSync(PLUGIN_PATH), 'plugin file written');
  assert.ok(hasOpencodeHooks());
  assert.equal(readFileSync(jsonPath, 'utf-8'), configs['opencode.json']);
  assert.equal(readFileSync(jsoncPath, 'utf-8'), configs['opencode.jsonc']);

  const source = readFileSync(PLUGIN_PATH, 'utf-8');
  assert.match(source, /__hook", event, "--tool", "opencode"/);
  assert.match(source, /vibetime:opencode:/);
});

test('install is idempotent', () => {
  const before = readFileSync(PLUGIN_PATH, 'utf-8');

  installOpencodeHooks();
  installOpencodeHooks();

  assert.equal(readFileSync(PLUGIN_PATH, 'utf-8'), before);
  assert.equal(readFileSync(jsonPath, 'utf-8'), configs['opencode.json']);
});

test('install works when OpenCode has no config file, and creates none', () => {
  reset();

  installOpencodeHooks();

  assert.ok(existsSync(PLUGIN_PATH));
  assert.equal(existsSync(jsonPath), false);
  assert.equal(existsSync(jsoncPath), false);
});

test('a malformed config does not block the plugin and is left byte-identical', () => {
  const broken = '{\n  // a missing brace\n  "plugins": ["x"]\n';
  reset({ 'opencode.json': broken });

  installOpencodeHooks();
  assert.ok(existsSync(PLUGIN_PATH));
  removeOpencodeHooks();

  assert.equal(readFileSync(jsonPath, 'utf-8'), broken);
  assert.equal(existsSync(PLUGIN_DIR), false);
});

test('uninstall removes the plugin directory and leaves the config alone', () => {
  reset(configs);
  installOpencodeHooks();

  removeOpencodeHooks();

  assert.equal(existsSync(PLUGIN_DIR), false);
  assert.equal(hasOpencodeHooks(), false);
  assert.equal(readFileSync(jsonPath, 'utf-8'), configs['opencode.json']);
  assert.equal(readFileSync(jsoncPath, 'utf-8'), configs['opencode.jsonc']);
});

test('removal is a no-op when nothing is installed', () => {
  reset(configs);
  removeOpencodeHooks();
  assert.equal(readFileSync(jsonPath, 'utf-8'), configs['opencode.json']);
});

test('a machine without OpenCode is left alone', () => {
  rmSync(configDir, { recursive: true, force: true });

  installOpencodeHooks();

  assert.equal(existsSync(configDir), false, 'no config directory created');
  assert.equal(existsSync(PLUGIN_PATH), false);
});

test('OPENCODE_CONFIG_DIR expands ~ and ignores a relative value', () => {
  const home = process.env.HOME;
  assert.equal(opencodeDir('~/oc', undefined), join(home, 'oc'));
  assert.equal(opencodeDir('/abs/oc', '/xdg'), '/abs/oc');
  assert.equal(opencodeDir('relative/oc', '/xdg'), join('/xdg', 'opencode'));
  assert.equal(opencodeDir('  ', '/xdg'), join('/xdg', 'opencode'));
  assert.equal(opencodeDir(undefined, undefined), join(home, '.config', 'opencode'));
});
