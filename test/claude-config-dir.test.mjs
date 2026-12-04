import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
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
