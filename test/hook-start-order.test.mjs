import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

process.env.VIBE_DIR = mkdtempSync(join(tmpdir(), 'vibe-start-order-'));
// A closed port: housekeeping still takes the network path, and fails fast.
process.env.VIBE_API = 'http://127.0.0.1:9';
delete process.env.VIBE_SESSION;

const { AUTH_PATH } = await import('../dist/auth.js');
const { handleHook } = await import('../dist/hook.js');
const { getSessions } = await import('../dist/db.js');
const { installClaudeHooks, SETTINGS_PATH } = await import('../dist/claude-hooks.js');

// Signed in, so commits are matched to this git identity, with the same stub
// the other hook tests use.
const b64u = (s) => Buffer.from(s).toString('base64url');
const jwt = `${b64u('{"alg":"HS256","typ":"JWT"}')}.${b64u(JSON.stringify({ sub: 1, handle: 'vibe', exp: Math.floor(Date.now() / 1000) + 100 * 86400 }))}.stub`;
writeFileSync(AUTH_PATH, JSON.stringify({ jwt, handle: 'vibe', avatarUrl: null, issuedAt: new Date().toISOString(), refreshToken: 'r'.repeat(43) }));

function sh(cmd, cwd) {
  return execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
}

// Empty commits made in the same second in two repos share a sha, and the
// commit-claim store is global; a unique file keeps each test's history apart.
function commit(dir, message) {
  const name = `${message}-${randomUUID()}`;
  writeFileSync(join(dir, name), name);
  sh(`git add ${name} && git -c commit.gpgsign=false commit -q -m ${message}`, dir);
  return sh('git rev-parse HEAD', dir);
}

function repo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'vibe-start-order-repo-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  sh('git init -qb main', dir);
  sh('git config user.email vibe@users.noreply.github.com && git config user.name vibe', dir);
  return dir;
}

// The bug this pins: onSessionStart used to run startHousekeeping() first,
// which spends its time on the network, while onActivity opened the session
// immediately. A first turn that committed in that window landed in the
// session's baseline and was never credited. Ordering fixes it, with no sha
// travelling through the plugin.
test('a session start opens the session before housekeeping can yield', async (t) => {
  const dir = repo(t);
  const a = commit(dir, 'a');

  const id = randomUUID();
  const opening = handleHook('session-start', JSON.stringify({ session_id: id, cwd: dir }), 'opencode');
  // The hook is suspended inside housekeeping here; the row must already exist.
  const b = commit(dir, 'b');
  await opening;

  const session = getSessions().find((s) => s.id === id);
  assert.notEqual(a, b, 'the test needs two distinct commits');
  assert.equal(session.repos[0].startSha, a, 'the baseline is the tree the event arrived in');
});

test('an activity-first session also opens with the pre-commit baseline', async (t) => {
  const dir = repo(t);
  const a = commit(dir, 'a');

  // No sessionStart reached us (hooks installed mid-conversation, or a fast
  // first turn): this event opens the session.
  const id = randomUUID();
  const opening = handleHook('activity', JSON.stringify({ session_id: id, cwd: dir }), 'opencode');
  const b = commit(dir, 'b');
  await opening;

  const session = getSessions().find((s) => s.id === id);
  assert.notEqual(a, b);
  assert.equal(session.repos[0].startSha, a, 'activity opens before its own housekeeping');
});

test('a start, a commit and an end still credit the commit', async (t) => {
  const dir = repo(t);
  commit(dir, 'base');

  const id = randomUUID();
  await handleHook('session-start', JSON.stringify({ session_id: id, cwd: dir }), 'opencode');
  commit(dir, 'work');
  await handleHook('session-end', JSON.stringify({ session_id: id, cwd: dir }), 'opencode');

  const session = getSessions().find((s) => s.id === id);
  assert.equal(session.commits, 1, 'the commit made during the session is credited at its end');
});

test('a resumed start still runs housekeeping', async (t) => {
  installClaudeHooks('repair');
  const settings = () => JSON.parse(readFileSync(SETTINGS_PATH, 'utf-8'));
  const dropSessionStart = () => {
    const current = settings();
    delete current.hooks.SessionStart;
    writeFileSync(SETTINGS_PATH, JSON.stringify(current));
  };

  const dir = repo(t);
  commit(dir, 'base');
  const id = randomUUID();

  // A new session opens and repairs. Then the same id arrives again, which is
  // what a resume, a compact or a clear sends: no second row, but the repair
  // still has to run or a Node upgrade during the conversation goes unnoticed.
  dropSessionStart();
  await handleHook('session-start', JSON.stringify({ session_id: id, cwd: dir }), 'opencode');
  assert.ok(settings().hooks.SessionStart, 'a new session repairs the hooks');

  dropSessionStart();
  await handleHook('session-start', JSON.stringify({ session_id: id, cwd: dir }), 'opencode');
  assert.ok(settings().hooks.SessionStart, 'a resumed session still repairs the hooks');
  assert.equal(getSessions().filter((s) => s.id === id).length, 1, 'the row is not duplicated');
});
