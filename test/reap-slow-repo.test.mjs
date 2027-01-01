import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

// Every session-start re-measured every open session before reaping any. Where
// one measure outlasts the editor's hook timeout, the hook was killed before
// the reaper ran, so stale sessions stayed open for good and every later hook
// had more of them to measure.

const CLI = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const ago = (ms) => new Date(Date.now() - ms).toISOString();
const HOUR = 3_600_000;

function setup(t) {
  // Resolved, as git reports paths: tmpdir is a symlink on macOS, and creditWork
  // cannot tell who owns a repo recorded through one.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'vibe-reap-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [elsewhere, bin, vibe] = ['elsewhere', 'bin', 'vibe'].map((name) => {
    const dir = join(root, name);
    mkdirSync(dir);
    return dir;
  });

  // In a slow-repo, git takes far longer than a hook is allowed.
  const git = execSync('command -v git', { encoding: 'utf-8' }).trim();
  writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase "$PWD" in *slow-repo*) sleep 8;; esac\nexec "${git}" "$@"\n`);
  chmodSync(join(bin, 'git'), 0o755);

  const env = { ...process.env, VIBE_DIR: vibe, VIBE_API: 'http://127.0.0.1:1', PATH: `${bin}:${process.env.PATH}` };
  delete env.VIBE_SESSION;
  const db = join(vibe, 'sessions.json');

  return {
    vibe,
    env,
    repo(name) {
      const path = join(root, name);
      mkdirSync(path);
      execSync('git init -q && git config user.email v@t && git config user.name v && git commit -q --allow-empty -m init', { cwd: path });
      return path;
    },
    // Idle since `idle` ago, started `started` ago.
    session(repo, { idle = 2 * HOUR, started = idle } = {}) {
      const startSha = execSync('git rev-parse HEAD', { cwd: repo, encoding: 'utf-8' }).trim();
      return {
        id: randomUUID(), tool: 'claude', project: 'p', branch: 'main',
        startedAt: ago(started), endedAt: ago(idle), lastActivityAt: ago(idle), durationSeconds: 60,
        commits: 0, linesAdded: 0, linesRemoved: 0, filesTouched: 0,
        momentum: 'idle', exitCode: -1, repos: [{ path: repo, startSha }],
      };
    },
    write: (sessions) => writeFileSync(db, JSON.stringify({ sessions })),
    read: () => JSON.parse(readFileSync(db, 'utf-8')).sessions,
    // What an editor does: run the hook, and kill it when it takes too long.
    // Resolves to the signal it died by, or null.
    hook: (timeout = 6000) => new Promise((resolve) => {
      const child = spawn(process.execPath, [CLI, '__hook', 'session-start'], {
        cwd: elsewhere, env, stdio: ['pipe', 'ignore', 'ignore'], timeout, killSignal: 'SIGKILL',
      });
      child.on('exit', (_, signal) => resolve(signal));
      child.stdin.end(JSON.stringify({ session_id: randomUUID(), cwd: elsewhere }));
    }),
  };
}

function commit(repo) {
  writeFileSync(join(repo, 'work.txt'), `${randomUUID()}\n`.repeat(80));
  execSync('git add work.txt && git commit -q -m work', { cwd: repo });
}

const open = (sessions) => sessions.filter((s) => s.exitCode === -1).length;

test('a hook killed mid-read leaves the next one able to close every stale session', async (t) => {
  const env = setup(t);
  const slow = env.repo('slow-repo');
  env.write(Array.from({ length: 20 }, (_, i) => env.session(slow, { idle: (i + 2) * HOUR })));

  assert.equal(await env.hook(3000), 'SIGKILL', 'the first hook dies in its read');
  assert.equal(await env.hook(), null, 'the second one does not read at all');
  assert.equal(open(env.read()), 0);
});

test('every stale session gets its last read when git is fast', async (t) => {
  const env = setup(t);
  const repos = [1, 2, 3, 4, 5].map((i) => env.repo(`repo-${i}`));
  env.write(repos.map((repo) => env.session(repo)));
  repos.forEach(commit);

  await env.hook();

  assert.deepEqual(env.read().map((s) => [s.exitCode, s.commits]), repos.map(() => [1, 1]));
});

test('a commit stays with the newest session on a shared repo', async (t) => {
  const env = setup(t);
  const repo = env.repo('shared');
  const owner = env.session(repo, { idle: 5 * HOUR, started: 6 * HOUR });
  const others = [2, 3, 4].map((h) => env.session(repo, { idle: h * HOUR, started: 9 * HOUR }));
  env.write([owner, ...others]);
  commit(repo);

  await env.hook();

  assert.deepEqual(env.read().map((s) => s.commits), [1, 0, 0, 0]);
});

test('uncommitted work is counted once across stale sessions', async (t) => {
  const env = setup(t);
  const repo = env.repo('dirty');
  commit(repo);
  env.write([2, 3, 4].map((h) => env.session(repo, { idle: h * HOUR })));
  writeFileSync(join(repo, 'work.txt'), 'changed\n');

  await env.hook();

  assert.equal(env.read().filter((s) => s.linesAdded > 0).length, 1);
});

test('stale sessions are left alone while another process is reading them', async (t) => {
  const env = setup(t);
  env.write([env.session(env.repo('repo'))]);
  writeFileSync(join(env.vibe, 'final-read.pid'), String(process.pid));

  await env.hook();

  assert.equal(open(env.read()), 1);
});

test('closed sessions are sent even when reading a live one gets the hook killed', async (t) => {
  const env = setup(t);
  const posts = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url !== '/sessions') { res.statusCode = 404; return res.end('{}'); }
      posts.push(JSON.parse(raw).id);
      res.end(JSON.stringify({ ok: true, submittedAt: new Date().toISOString() }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  env.env.VIBE_API = `http://127.0.0.1:${server.address().port}`;
  const b64u = (s) => Buffer.from(s).toString('base64url');
  const jwt = `${b64u('{"alg":"HS256"}')}.${b64u(JSON.stringify({ sub: 1, handle: 't', exp: Math.floor(Date.now() / 1000) + 8_640_000 }))}.stub`;
  writeFileSync(join(env.vibe, 'auth.json'), JSON.stringify({ jwt, handle: 't', avatarUrl: null, issuedAt: new Date().toISOString(), refreshToken: 'r'.repeat(43) }));

  const stale = env.session(env.repo('repo'));
  const live = env.session(env.repo('slow-repo'), { idle: 60_000 });
  commit(stale.repos[0].path);
  env.write([stale, live]);

  assert.equal(await env.hook(), 'SIGKILL');
  assert.deepEqual(posts, [stale.id]);
});
