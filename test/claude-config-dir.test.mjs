import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A launcher such as T3 Code's proxy runs Claude with CLAUDE_CONFIG_DIR set.
// Claude reads its settings there, so hooks written only under ~/.claude are
// never loaded and every session in that launcher goes untracked.
const home = mkdtempSync(join(tmpdir(), 'vibe-claude-config-home-'));
const configDir = join(home, 'claude-proxy');
process.env.HOME = home;
process.env.CLAUDE_CONFIG_DIR = configDir;

const { installClaudeHooks, CLAUDE_DIR, SETTINGS_PATH } = await import('../dist/claude-hooks.js');

test('CLAUDE_CONFIG_DIR decides where Claude hooks are installed', () => {
  assert.equal(CLAUDE_DIR, configDir);
  assert.equal(SETTINGS_PATH, join(configDir, 'settings.json'));

  installClaudeHooks();

  const settings = JSON.parse(readFileSync(SETTINGS_PATH, 'utf-8'));
  for (const event of ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop', 'SessionEnd']) {
    const ours = settings.hooks[event].flatMap((g) => g.hooks.map((h) => h.command)).filter((c) => c.includes('__hook'));
    assert.equal(ours.length, 1, event);
  }
  assert.equal(existsSync(join(home, '.claude')), false);
});

// The settings directory is fixed when the module loads, so each value gets a
// fresh process with its own environment.
const dist = new URL('../dist/claude-hooks.js', import.meta.url).href;
function inChild(value, script, cwd) {
  const childHome = mkdtempSync(join(tmpdir(), 'vibe-claude-config-child-'));
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', `const m = await import(${JSON.stringify(dist)}); ${script}`], {
    cwd: cwd ?? childHome,
    env: { ...process.env, HOME: childHome, USERPROFILE: childHome, CLAUDE_CONFIG_DIR: value },
    encoding: 'utf-8',
  });
  return { home: childHome, out: out.trim() };
}

test('a leading ~ in CLAUDE_CONFIG_DIR means the home directory', () => {
  const r = inChild('~/.claude_proxy', 'console.log(m.CLAUDE_DIR)');
  assert.equal(r.out, join(r.home, '.claude_proxy'));
  const bare = inChild('~', 'console.log(m.CLAUDE_DIR)');
  assert.equal(bare.out, bare.home);
});

test('a relative CLAUDE_CONFIG_DIR is ignored rather than resolved against the current directory', () => {
  for (const value of ['claude-proxy', '$HOME/.claude_proxy', '~user/.claude']) {
    const r = inChild(value, 'console.log(m.CLAUDE_DIR)');
    assert.equal(r.out, join(r.home, '.claude'), value);
  }
});

test('installing from a project with an unexpanded ~ writes nothing into the project', () => {
  const project = mkdtempSync(join(tmpdir(), 'vibe-claude-config-project-'));
  const r = inChild('~/.claude_proxy', 'm.installClaudeHooks()', project);
  assert.deepEqual(readdirSync(project), []);
  assert.equal(existsSync(join(r.home, '.claude_proxy', 'settings.json')), true);
});
