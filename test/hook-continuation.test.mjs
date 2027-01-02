import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

// Both must be set before any dist module loads: config.js bakes VIBE_DIR at
// import time, and handleHook bails outright when VIBE_SESSION marks a
// wrapper-tracked process.
process.env.VIBE_DIR = mkdtempSync(join(tmpdir(), 'vibe-home-'));
delete process.env.VIBE_SESSION;

const { handleHook, continuationId } = await import('../dist/hook.js');
const { getSessions, updateSession, reapOrphanedSessions } = await import('../dist/db.js');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sh(cmd, cwd) {
  return execSync(cmd, { cwd, stdio: 'pipe' }).toString().trim();
}

function initRepo(parent, name) {
  sh(`git init -qb main ${name}`, parent);
  const path = join(parent, name);
  sh('git -c user.email=vibe@test -c user.name=vibe commit -q --allow-empty -m init', path);
  return path;
}

// One commit of `lines` new lines, in a file of its own. Each gets its own
// author second: the credit ledger keys a commit by author and author time, so
// commits made within one second of a fast test would read as rewrites of one
// another, which real work an hour apart never does.
let authored = Math.floor(Date.now() / 1000) - 3600;
function ship(repo, name, lines = 80) {
  writeFileSync(join(repo, `${name}.txt`), 'x\n'.repeat(lines));
  sh(`git add ${name}.txt`, repo);
  sh(`git -c user.email=vibe@test -c user.name=vibe commit -q --date=@${++authored} -m ${name}`, repo);
}

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'vibe-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function freshDb() {
  rmSync(join(process.env.VIBE_DIR, 'sessions.json'), { force: true });
}

function hook(event, sessionId, cwd) {
  return handleHook(event, JSON.stringify({ session_id: sessionId, cwd }));
}

// Every hook event writes endedAt and lastActivityAt together, so a session
// that has gone quiet has both in the past.
function quietFor(ms) {
  const at = new Date(Date.now() - ms).toISOString();
  return { lastActivityAt: at, endedAt: at };
}

function find(id) {
  return getSessions().find((s) => s.id === id);
}

function continuationsOf(id) {
  return getSessions().filter((s) => s.continuationOf === id);
}

test('continuation ids are uuids derived from the conversation and the segment', () => {
  const id = randomUUID();
  assert.match(continuationId(id, 1), UUID_RE);
  assert.equal(continuationId(id, 1), continuationId(id, 1));
  assert.notEqual(continuationId(id, 1), continuationId(id, 2));
  assert.notEqual(continuationId(id, 1), continuationId(randomUUID(), 1));
  assert.notEqual(continuationId(id, 1), id);
});

test('work 31 minutes after a clean end opens a continuation with a fresh baseline', async (t) => {
  freshDb();
  const repo = initRepo(scratch(t), 'repo');
  const id = randomUUID();

  await hook('session-start', id, repo);
  await hook('session-end', id, repo);
  const submittedAt = new Date().toISOString();
  await updateSession(id, { ...quietFor(31 * 60_000), submittedAt });

  ship(repo, 'meanwhile'); // landed while the conversation sat closed
  const head = sh('git rev-parse HEAD', repo);

  await hook('activity', id, repo); // the next prompt in the same Desktop conversation

  const original = find(id);
  assert.equal(original.exitCode, 0, 'the original stays final');
  assert.equal(original.commits, 0, 'its stale baseline is not re-diffed');
  assert.equal(original.submittedAt, submittedAt, 'and it is not resubmitted');

  const [cont] = continuationsOf(id);
  assert.ok(cont, 'a continuation opened');
  assert.equal(cont.id, continuationId(id, 1));
  assert.equal(cont.exitCode, -1);
  assert.equal(cont.tool, 'claude');
  assert.equal(cont.repos[0].startSha, head, 'baseline is HEAD at the moment work resumed');
  assert.equal(cont.commits, 0);
  assert.equal(cont.hadCleanEnd, undefined);
});

test('a continuation is credited only with work after it opened', async (t) => {
  freshDb();
  const repo = initRepo(scratch(t), 'repo');
  const id = randomUUID();

  await hook('session-start', id, repo);
  await hook('session-end', id, repo);
  await updateSession(id, quietFor(2 * 60 * 60_000));

  ship(repo, 'before', 40);
  await hook('activity', id, repo);
  const contId = continuationId(id, 1);

  ship(repo, 'after', 80);
  await updateSession(contId, quietFor(20_000)); // past the git refresh throttle
  await hook('activity', id, repo);

  let cont = find(contId);
  assert.equal(cont.commits, 1);
  assert.equal(cont.linesAdded, 80);
  assert.equal(cont.momentum, 'shipped');

  await hook('session-end', id, repo); // the end goes to the open continuation
  cont = find(contId);
  assert.equal(cont.exitCode, 0);
  assert.equal(cont.commits, 1);
  assert.equal(find(id).commits, 0, 'the original never picks up either commit');
  assert.equal(continuationsOf(id).length, 1);
});

test('work 29 minutes after a clean end still revives the original (issue #19)', async (t) => {
  freshDb();
  const repo = initRepo(scratch(t), 'repo');
  const id = randomUUID();

  await hook('session-start', id, repo);
  await hook('session-end', id, repo);
  await updateSession(id, quietFor(29 * 60_000));

  ship(repo, 'work');
  await hook('activity', id, repo);

  const s = find(id);
  assert.equal(s.exitCode, -1, 'revived');
  assert.equal(s.commits, 1);
  assert.equal(continuationsOf(id).length, 0);
});

test('a conversation open for days gets one continuation per stretch of work', async (t) => {
  freshDb();
  const repo = initRepo(scratch(t), 'repo');
  const id = randomUUID();

  // Day one, in the session the conversation opened with.
  await hook('session-start', id, repo);
  ship(repo, 'day1');
  await updateSession(id, quietFor(20_000));
  await hook('activity', id, repo);
  await hook('session-end', id, repo);

  const stretches = ['day2', 'day3', 'day4'];
  let last = id;
  for (const [i, name] of stretches.entries()) {
    await updateSession(last, quietFor(5 * 60 * 60_000)); // overnight

    await hook('activity', id, repo); // opens the stretch's continuation
    last = continuationId(id, i + 1);
    ship(repo, name);
    await updateSession(last, quietFor(20_000));
    await hook('activity', id, repo); // more work in the same stretch: no new segment
    await hook('session-end', id, repo);
  }

  const conts = continuationsOf(id);
  assert.equal(conts.length, stretches.length);
  assert.deepEqual(
    conts.map((s) => s.id).sort(),
    stretches.map((_, i) => continuationId(id, i + 1)).sort(),
  );
  for (const s of [find(id), ...conts]) {
    assert.equal(s.exitCode, 0);
    assert.equal(s.commits, 1, 'each commit counted once, by the stretch it was made in');
  }
});

test('a SessionStart alone after a long gap opens nothing', async (t) => {
  freshDb();
  const repo = initRepo(scratch(t), 'repo');
  const id = randomUUID();

  await hook('session-start', id, repo);
  await hook('session-end', id, repo);
  await updateSession(id, quietFor(2 * 60 * 60_000));

  await hook('session-start', id, repo); // resumed just to look at it

  assert.equal(getSessions().length, 1);
  assert.equal(find(id).exitCode, 0);
});

test('racing hook processes open one continuation, not two', async (t) => {
  freshDb();
  const repo = initRepo(scratch(t), 'repo');
  const id = randomUUID();

  await hook('session-start', id, repo);
  await hook('session-end', id, repo);
  await updateSession(id, quietFor(2 * 60 * 60_000));

  await Promise.all([hook('activity', id, repo), hook('activity', id, repo)]);

  assert.equal(continuationsOf(id).length, 1);
});

test('a reaped continuation revives itself rather than opening another', async (t) => {
  freshDb();
  const repo = initRepo(scratch(t), 'repo');
  const id = randomUUID();

  await hook('session-start', id, repo);
  await hook('session-end', id, repo);
  await updateSession(id, quietFor(2 * 60 * 60_000));
  await hook('activity', id, repo);
  const contId = continuationId(id, 1);

  // No SessionEnd this time: the reaper closes it after a long break.
  await updateSession(contId, quietFor(3 * 60 * 60_000));
  await reapOrphanedSessions();
  assert.ok(find(contId).reapedAt);

  await hook('activity', id, repo);
  assert.equal(find(contId).exitCode, -1);
  assert.equal(continuationsOf(id).length, 1);
});
