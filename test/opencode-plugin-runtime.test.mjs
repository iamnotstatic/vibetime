import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import ts from 'typescript';

// The plugin is a TypeScript string that runs inside OpenCode's server, where
// nothing type-checks or tests it. Transpile it, hand it a fake server and a
// stub CLI, and watch what it actually reports.

const { pluginSource } = await import('../dist/opencode-hooks.js');

// Stands in for vibetime's CLI: records the argv and the payload it read from
// stdin, which is what the real `vibe __hook` starts with.
const STUB_CLI = `
import { appendFileSync } from "node:fs";
let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { raw += chunk; });
process.stdin.on("end", () => {
  appendFileSync(process.env.STUB_LOG, JSON.stringify({
    argv: process.argv.slice(2),
    payload: raw ? JSON.parse(raw) : null,
  }) + "\\n");
});
`;

// Envelopes are the ones OpenCode hands its plugins; the ids only have to be
// unique, and the plugin maps them to a vibetime id itself.
let seq = 0;
function envelope(type, sessionID, directory) {
  return { id: `event-${++seq}`, created: Date.now(), type, location: { directory }, data: { sessionID } };
}

async function harness(t) {
  const dir = mkdtempSync(join(tmpdir(), 'vibe-plugin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // A repo, so a plugin that still reads HEAD has something to report; the
  // no-baseline assertion would pass in an empty directory either way.
  execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', [
    '-c', 'user.email=vibe@users.noreply.github.com', '-c', 'user.name=vibe',
    '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'base',
  ], { cwd: dir, stdio: 'ignore' });

  const stub = join(dir, 'stub-cli.mjs');
  const log = join(dir, 'reports.jsonl');
  writeFileSync(stub, STUB_CLI);
  process.env.STUB_LOG = log;

  const compiled = ts.transpileModule(pluginSource(process.execPath, stub), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const pluginFile = join(dir, 'plugin.mjs');
  writeFileSync(pluginFile, compiled);
  const plugin = (await import(pathToFileURL(pluginFile).href)).default;

  const queue = [];
  const parents = new Map();
  let wake = null;
  let closed = false;

  const nextEvent = () => new Promise((resolve) => { wake = resolve; });
  const close = () => {
    closed = true;
    if (wake) { const resolve = wake; wake = null; resolve(undefined); }
  };
  // Pushes are queued, so the test can script a burst without waiting between
  // events; the plugin consumes them one at a time.
  const push = (event) => {
    if (closed) return;
    if (wake) { const resolve = wake; wake = null; resolve(event); } else queue.push(event);
  };
  async function* subscribe({ signal }) {
    signal?.addEventListener('abort', close);
    try {
      while (!closed) {
        const event = queue.length ? queue.shift() : await nextEvent();
        if (closed || event === undefined) return;
        yield event;
      }
    } finally {
      closed = true;
      signal?.removeEventListener?.('abort', close);
    }
  }

  const ctx = {
    location: { directory: dir },
    // Only the subagent ids have a parent; everything else is a root session.
    session: {
      get: async ({ sessionID }) => (parents.has(sessionID) ? { parentID: parents.get(sessionID) } : {}),
    },
    event: { subscribe },
  };
  const cleanup = await plugin.setup(ctx);

  const reports = () => {
    try {
      return readFileSync(log, 'utf-8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  };
  // Spawns are detached and finish on their own schedule, so wait for a count
  // instead of assuming a sleep is long enough.
  async function waitFor(count) {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && reports().length < count) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return reports();
  }
  // For assertions that nothing arrives: give a detached child time to land.
  async function quiet() {
    await new Promise((resolve) => setTimeout(resolve, 300));
    return reports();
  }

  return {
    dir,
    parents,
    push,
    cleanup,
    waitFor,
    quiet,
    event: (type, sessionID, directory = dir) => envelope(type, sessionID, directory),
  };
}

const hook = (lines, index) => lines[index].argv.join(' ');

test('a root step opens one session and reports its end as activity', async (t) => {
  const h = await harness(t);

  h.push(h.event('session.step.started', 'root-1'));
  let lines = await h.waitFor(1);
  h.quiet();
  assert.equal(lines.length, 1);
  assert.match(hook(lines, 0), /__hook session-start --tool opencode/);
  assert.match(lines[0].payload.session_id, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(lines[0].payload.cwd, h.dir);
  // The ordering fix makes a pinned sha unnecessary: the session opens before
  // the slow part of the hook can start.
  assert.equal('baseline_sha' in lines[0].payload, false, 'no baseline shape crosses the plugin boundary');

  h.push(h.event('session.step.ended', 'root-1'));
  lines = await h.waitFor(2);
  lines = await h.quiet();
  assert.equal(lines.length, 2, 'the start is not repeated for the step end');
  assert.match(hook(lines, 1), /__hook activity --tool opencode/);
  assert.equal(lines[1].payload.session_id, lines[0].payload.session_id);
});

test('an event for another directory is ignored', async (t) => {
  const h = await harness(t);

  h.push(h.event('session.step.started', 'root-2', join(h.dir, 'elsewhere')));

  assert.deepEqual(await h.quiet(), []);
});

test('a repeated event id is reported once', async (t) => {
  const h = await harness(t);

  const event = h.event('session.step.started', 'root-3');
  h.push(event);
  await h.waitFor(1);
  h.push({ ...event, type: 'session.step.ended' });

  assert.equal((await h.quiet()).length, 1);
});

test('a subagent never opens a session and keeps its parent alive', async (t) => {
  const h = await harness(t);
  h.parents.set('child-1', 'root-4');

  h.push(h.event('session.step.started', 'child-1'));
  assert.deepEqual(await h.quiet(), [], 'a child start must not open a session');

  h.push(h.event('session.step.started', 'root-4'));
  let lines = await h.waitFor(1);
  assert.match(hook(lines, 0), /__hook session-start --tool opencode/);
  const parentId = lines[0].payload.session_id;

  h.push(h.event('session.step.ended', 'child-1'));
  lines = await h.waitFor(2);
  lines = await h.quiet();
  assert.equal(lines.length, 2, 'no second session was opened');
  assert.match(hook(lines, 1), /__hook activity --tool opencode/);
  assert.equal(lines[1].payload.session_id, parentId, 'the activity carries the parent session');
});

test('a location shutdown ends every session it opened, and only its own', async (t) => {
  const h = await harness(t);

  h.push(h.event('session.step.started', 'root-5'));
  h.push(h.event('session.step.started', 'root-6'));
  let lines = await h.waitFor(2);
  assert.equal(lines.length, 2);
  const opened = lines.map((line) => line.payload.session_id).sort();

  h.push(h.event('location.shutdown', 'root-5', join(h.dir, 'elsewhere')));
  assert.equal((await h.quiet()).length, 2, 'another location\'s shutdown changes nothing');

  h.push(h.event('location.shutdown', 'root-5'));
  lines = await h.waitFor(4);
  lines = await h.quiet();
  assert.equal(lines.length, 4);
  const ends = lines.slice(2);
  assert.deepEqual(ends.map((line) => line.argv.join(' ')), [
    '__hook session-end --tool opencode',
    '__hook session-end --tool opencode',
  ]);
  assert.deepEqual(ends.map((line) => line.payload.session_id).sort(), opened);
});

test('nothing is reported once setup is cleaned up', async (t) => {
  const h = await harness(t);

  h.push(h.event('session.step.started', 'root-7'));
  await h.waitFor(1);

  h.cleanup();
  h.push(h.event('session.step.started', 'root-8'));

  assert.equal((await h.quiet()).length, 1);
});
