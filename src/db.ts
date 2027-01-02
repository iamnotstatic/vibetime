import { join } from 'node:path';
import { readFileSync, writeFileSync, renameSync, copyFileSync, mkdirSync, rmdirSync, unlinkSync, statSync, existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { VIBE_DIR, ensureVibeDir, readConfig } from './config.js';
import { TUNABLES } from './remote-config.js';
import { scoreReaped, type MomentumTier } from './score.js';
import { sumWork, type RepoBaseline, type RepoWork, type GitDiffStats, type CommitFact } from './git.js';

export interface Session {
  id: string;
  tool: string;
  project: string;
  branch: string;
  startedAt: string;
  endedAt: string;
  durationSeconds: number;
  commits: number;
  linesAdded: number;
  linesRemoved: number;
  filesTouched: number;
  momentum: MomentumTier;
  exitCode: number;
  lastActivityAt?: string;
  submittedAt?: string;
  // HEAD sha when the session started. Hook-tracked sessions (Claude Code Desktop)
  // record start and end in separate processes, so the baseline sha is persisted
  // here rather than held in memory like the shell-wrapped flow.
  //
  // Superseded by `repos`, which carries a baseline per repo. Still written, and
  // still read as a fallback, so sessions recorded by an older CLI keep scoring
  // correctly across an upgrade.
  startSha?: string;
  // Every repo the session watches, each with its baseline HEAD: one entry for a
  // session started inside a repo, several for one started from a directory that
  // holds repos side by side.
  repos?: RepoBaseline[];
  // Set when the session has ended cleanly at least once. A hook session can be
  // reopened by later events carrying the same Claude session id (see hook.ts);
  // if it then goes idle, the reaper re-finalizes it as the clean end it already
  // had instead of downgrading it to `interrupted`.
  hadCleanEnd?: boolean;
  // Set on a continuation: the session a hook opens when work resumes in a
  // conversation whose session ended cleanly past the revival window (see
  // hook.ts). Names the conversation's first session. Local only, never
  // submitted: to the server a continuation is a session like any other.
  continuationOf?: string;
  // The reaper ended this, not the editor, so revival stays unbounded. Neither
  // the exit code nor momentum can say so now that a reaped session keeps the
  // tier its work earned. Older records say it with `interrupted` instead.
  reapedAt?: string;
  // UTC days this session shipped on (one leaderboard point each), and the
  // stats snapshot at the last emitted event. Maintained by trackShipEvents in
  // score.ts; a multi-day session earns each day's event with that day's work.
  shipEvents?: string[];
  eventBaseline?: { commits: number; linesAdded: number; linesRemoved: number; filesTouched: number };
  // Throttle for the hook path's in-progress submits, persisted rather than
  // held in memory like the wrapper's: every hook event is its own process.
  lastProgressSubmitAt?: string;
  // Deliberately not `lastProgressSignature`: older CLIs saved that before
  // sending, so it can name a payload the server never received.
  acceptedProgressSignature?: string;
  // Commits this session has been credited with, as `sha key` (see CommitWork).
  // Local only, never submitted: it exists so no other session on this machine
  // can be credited with the same commit.
  credited?: string[];
  // The commits this session is credited with right now, for the server to
  // count each commit once across machines. Rewritten on every measure, so it
  // never names a commit that has since left the session's range.
  commitFacts?: CommitFact[];
}

interface DbSchema {
  sessions: Session[];
}

// Server-tunable via /config (clamped, cached in ~/.vibe/remote-config.json);
// 30 minutes unless the server says otherwise. Re-exported here because every
// consumer of the timeout historically imports it from db.
export const INACTIVITY_TIMEOUT_MS = TUNABLES.inactivityTimeoutMs;

const DB_PATH = join(VIBE_DIR, 'sessions.json');
const LOCK_DIR = join(VIBE_DIR, 'sessions.lock');
const BREAK_DIR = LOCK_DIR + '.break';
const LOCK_STALE_MS = 10_000;
// Every locked section is a short synchronous write, so no real holder keeps
// the lock this long. Past it, a "live" pid is one the OS handed to another
// process after the holder died (common after a reboot).
const LOCK_PID_REUSE_MS = 10 * 60_000;

function acquireLock(retried = false): boolean {
  try {
    mkdirSync(LOCK_DIR);
    writeFileSync(join(LOCK_DIR, 'pid'), String(process.pid));
    return true;
  } catch {
    if (retried) return false;
    if (!lockIsStale()) return false;
    // Only one stale-lock remover may run. Recheck after taking this gate:
    // another process may already have replaced the dead holder with a live one.
    try { mkdirSync(BREAK_DIR); } catch {
      // A remover killed inside the gate leaves it behind; age it out so the
      // stale lock can still be broken.
      clearStaleBreakDir();
      return false;
    }
    try {
      if (lockIsStale()) releaseLock();
      return acquireLock(true);
    } finally {
      try { rmdirSync(BREAK_DIR); } catch {}
    }
  }
}

// A holder killed between mkdir and writing its pid, or between removing its
// pid and the dir, leaves a lock with no pid in it. That one has to age out by
// the dir itself, so later writes can recover after the holder is gone.
function lockIsStale(): boolean {
  const pidFile = join(LOCK_DIR, 'pid');
  try {
    const stat = statSync(pidFile);
    const pid = Number(readFileSync(pidFile, 'utf-8'));
    const age = Date.now() - stat.mtimeMs;
    if (Number.isInteger(pid) && pid > 0) return !processExists(pid) || age > LOCK_PID_REUSE_MS;
    return age > LOCK_STALE_MS;
  } catch {}
  try {
    return Date.now() - statSync(LOCK_DIR).mtimeMs > LOCK_STALE_MS;
  } catch {
    return false;
  }
}

function clearStaleBreakDir(): void {
  try {
    if (Date.now() - statSync(BREAK_DIR).mtimeMs > LOCK_STALE_MS) rmdirSync(BREAK_DIR);
  } catch {}
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: alive, just not ours to signal.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function releaseLock(): void {
  try {
    const pidFile = join(LOCK_DIR, 'pid');
    if (existsSync(pidFile)) unlinkSync(pidFile);
    rmdirSync(LOCK_DIR);
  } catch {}
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Whether this process holds the lock right now. Every locked callback is
// synchronous, so nothing else in the process can run while it is set.
let lockHeld = false;

async function withLock<T>(fn: () => T): Promise<T> {
  const maxRetries = 200;
  const retryMs = 10;

  for (let i = 0; i < maxRetries; i++) {
    if (acquireLock()) {
      lockHeld = true;
      try {
        return fn();
      } finally {
        lockHeld = false;
        releaseLock();
      }
    }
    await delay(retryMs);
  }

  throw new Error('vibe: session database is busy; try again');
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// For callers that measure synchronously, like the wrapper's snapshot. Same
// lock, same timeout.
function withLockSync<T>(fn: () => T): T {
  for (let i = 0; i < 200; i++) {
    if (acquireLock()) {
      lockHeld = true;
      try {
        return fn();
      } finally {
        lockHeld = false;
        releaseLock();
      }
    }
    sleepSync(10);
  }
  throw new Error('vibe: session database is busy; try again');
}

function readDb(): DbSchema {
  ensureVibeDir();
  let raw: string;
  try {
    raw = readFileSync(DB_PATH, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { sessions: [] };
    throw err;
  }
  try {
    const data = JSON.parse(raw);
    if (Array.isArray(data?.sessions)) return data;
  } catch {}

  const recovered = recoverDb(raw);
  if (lockHeld) {
    // Back up before a locked caller can replace damaged data. Readers never
    // rename or repair: that could overwrite an update from a locked writer.
    const corruptPath = `${DB_PATH}.corrupt.${Date.now()}.${randomBytes(4).toString('hex')}`;
    copyFileSync(DB_PATH, corruptPath);
    if (recovered) writeDb(recovered);
    console.error(`  vibe: sessions.json was damaged, recovered ${recovered?.sessions.length ?? 0} sessions, original kept at ${corruptPath}`);
  }
  return recovered ?? { sessions: [] };
}

// Recover complete session objects from a spliced or truncated document.
// Nested metadata is rejected by shape; the later complete copy of an id wins.
// Read-only callers return recovered data without rewriting another writer.
function recoverDb(raw: string): DbSchema | null {
  const found = new Map<string, Session>();
  const starts: number[] = [];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') { inString = true; continue; }
    if (c === '{') { starts.push(i); continue; }
    if (c !== '}') continue;
    const start = starts.pop();
    if (start === undefined) continue;
    try {
      const candidate = JSON.parse(raw.slice(start, i + 1));
      if (isSession(candidate)) found.set(candidate.id, candidate);
    } catch {}
  }
  return found.size ? { sessions: [...found.values()] } : null;
}

function isSession(value: unknown): value is Session {
  if (!value || typeof value !== 'object') return false;
  const s = value as Record<string, unknown>;
  return ['id', 'tool', 'project', 'branch', 'startedAt', 'endedAt', 'momentum']
    .every((key) => typeof s[key] === 'string') &&
    ['durationSeconds', 'commits', 'linesAdded', 'linesRemoved', 'filesTouched', 'exitCode']
    .every((key) => typeof s[key] === 'number' && Number.isFinite(s[key]));
}

function writeDb(data: DbSchema): void {
  ensureVibeDir();
  // A tmp file per write, never shared: writers that fell back to running
  // unlocked once wrote through one sessions.json.tmp, interleaving their
  // bytes into a single file that one of them then renamed into place.
  const tmp = `${DB_PATH}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
    renameSync(tmp, DB_PATH);
  } catch (err) {
    try { unlinkSync(tmp); } catch {}
    throw err;
  }
}

// True only for the process whose insert landed.
export async function addSession(session: Session): Promise<boolean> {
  return withLock(() => {
    const data = readDb();
    // Parallel hook processes (Cursor native + imported Claude hooks) can both
    // pass the in-memory existence check; the lock makes this the real gate.
    if (data.sessions.some((s) => s.id === session.id)) return false;
    data.sessions.push(session);
    writeDb(data);
    return true;
  });
}

// Find-or-insert in one lock, returning whichever session now owns the slot.
// Two terminals launched at the same instant otherwise both read a file with no
// open session in it and each inserts its own, which is the duplicate this
// exists to prevent. Same reasoning as the id guard in addSession: the
// in-memory check is advisory, the lock is the gate.
export async function claimSession(
  session: Session,
  matches: (open: Session) => boolean,
): Promise<Session> {
  return withLock(() => {
    const data = readDb();
    const existing = data.sessions
      .filter((s) => s.exitCode === -1 && matches(s))
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt))[0];
    if (existing) return existing;
    data.sessions.push(session);
    writeDb(data);
    return session;
  });
}

export async function updateSession(id: string, updates: Partial<Session>, expected?: Session[]): Promise<void> {
  await withLock(() => {
    const data = readDb();
    const matches = data.sessions.filter((s) => s.id === id);
    // An upload settles the complete unchanged group, including duplicates
    // from older CLIs. Never let an old response settle a corrected version.
    if (expected && JSON.stringify(matches) !== JSON.stringify(expected)) return;
    const targets = expected ? matches : matches.slice(0, 1);
    if (targets.length) {
      for (const session of targets) Object.assign(session, updates);
      writeDb(data);
    }
  });
}

export function getSessions(): Session[] {
  return readDb().sessions;
}

export async function deleteSession(id: string): Promise<void> {
  await withLock(() => {
    const data = readDb();
    const before = data.sessions.length;
    data.sessions = data.sessions.filter((s) => s.id !== id);
    if (data.sessions.length !== before) writeDb(data);
  });
}

// The wrapper moves endedAt forward on every poll, whether or not anything
// changed, so a recent endedAt means a process is still watching the session.
// Hook sessions move endedAt and lastActivityAt together, so this never keeps
// an idle desktop session alive.
const HEARTBEAT_MS = Math.max(3 * TUNABLES.pollIntervalMs, 2 * 60_000);

// Returns how many sessions it finalized, so a caller can send them on.
export async function reapOrphanedSessions(): Promise<number> {
  return withLock(() => {
    const data = readDb();
    const now = Date.now();
    let reaped = 0;

    for (const s of data.sessions) {
      if (s.exitCode !== -1) continue;

      const lastMs = new Date(s.lastActivityAt || s.startedAt).getTime();
      if (now - lastMs <= INACTIVITY_TIMEOUT_MS) continue;
      // An idle terminal is still open: reaping it only has its wrapper revive
      // it on the next poll, and each round trip resubmits it.
      if (now - Date.parse(s.endedAt) <= HEARTBEAT_MS) continue;

      // durationSeconds is accumulated live with idle gaps excluded (hook
      // events and the wrapper poller both do this), so extend it by the same
      // capped tail the live path grants — never recompute from wall clock,
      // which would re-include every excluded gap. endedAt lands at the cutoff
      // so the rescore grace window still covers work committed just after.
      s.durationSeconds += Math.round(INACTIVITY_TIMEOUT_MS / 1000);
      s.endedAt = new Date(lastMs + INACTIVITY_TIMEOUT_MS).toISOString();
      if (s.hadCleanEnd) {
        // Revived after a clean end (see hook.ts): idling out again is not an
        // interruption — re-finalize as the clean end it already had, keeping
        // the momentum scored against live stats.
        s.exitCode = 0;
      } else {
        s.exitCode = 1;
        s.reapedAt = s.endedAt;
        s.momentum = scoreReaped(s, readConfig());
      }
      reaped++;
    }

    if (reaped) writeDb(data);
    return reaped;
  });
}

// A claim this old can't collide with anything still being measured, and
// sessions are kept forever, so dropping it keeps sessions.json from growing
// by every commit ever made.
const CREDIT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

// The server refuses sessions that ended longer ago than this, so their facts
// can never be sent again.
const FACT_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

// The newest are the ones still earning; the server takes at most this many.
const MAX_COMMIT_FACTS = 500;

type Contender = Pick<Session, 'id' | 'startedAt' | 'repos'>;

const homes = (s: Contender): string[] => (s.repos ?? []).map((r) => r.path);
const knownCheckouts = (s: Contender): string[] =>
  (s.repos ?? []).flatMap((r) => [r.path, ...(r.worktrees ?? []).map((t) => t.path)]);
const newest = (list: Contender[]): Contender | undefined =>
  [...list].sort((a, b) => b.startedAt.localeCompare(a.startedAt) || a.id.localeCompare(b.id))[0];

// Credits this session with the work in its repos that no other session on
// this machine has, and returns the stats of what it was credited.
//
// Every open session watches every checkout of its repos, so without this a
// commit made in one worktree is also counted by the session in the main
// checkout and by every sibling worktree's session, and two editor windows on
// one branch each count the other's commits. One commit, one session, is the
// only unit that credits the effort once however the sessions overlap.
//
// A commit goes to the first session to claim it, and stays there. Only a
// checkout's owner may claim what its tip reaches: the newest open session
// started in it, or failing that the newest open session watching the repo.
// That keeps a worktree's commits with the session working in it rather than
// whichever sibling happened to poll first. Newest, because an editor window
// left open for days is still an open session, and the one just started in
// that checkout is the one doing the work its endcard should show. Uncommitted
// work follows the same ownership, since it too sits in exactly one checkout.
//
// For a commit, only sessions already running when it landed are in the
// running. A session opened afterwards took its baseline past that commit and
// can never claim it, so letting it own the checkout would leave the commit
// credited to nobody.
export function creditWork(session: Contender, work: RepoWork[]): GitDiffStats & { commitFacts: CommitFact[] } {
  return withLockSync(() => {
    const data = readDb();
    const now = Date.now();
    const cutoff = now - CREDIT_RETENTION_MS;
    let changed = false;

    const takenShas = new Set<string>();
    const takenKeys: { sha: string; key: string; checkouts: string[] }[] = [];
    for (const other of data.sessions) {
      if (other.commitFacts && other.exitCode !== -1 && Date.parse(other.endedAt) < now - FACT_RETENTION_MS) {
        delete other.commitFacts;
        changed = true;
      }
      if (!Array.isArray(other.credited)) continue;
      if (other.exitCode !== -1 && Date.parse(other.endedAt) < cutoff) {
        delete other.credited;
        changed = true;
        continue;
      }
      if (other.id === session.id) continue;
      for (const entry of other.credited) {
        const [sha, ...key] = String(entry).split(' ');
        takenShas.add(sha);
        takenKeys.push({ sha, key: key.join(' '), checkouts: knownCheckouts(other) });
      }
    }

    const self = data.sessions.find((s) => s.id === session.id);
    const ownShas = new Set((Array.isArray(self?.credited) ? self.credited : []).map((e) => String(e).split(' ')[0]));
    const contenders = [
      ...data.sessions.filter((s) => s.exitCode === -1 && s.id !== session.id),
      session,
    ];
    const ownsCheckout = (path: string, repoCheckouts: string[], landedAt = Infinity): boolean => {
      const running = contenders.filter((s) => s.id === session.id || Date.parse(s.startedAt) <= landedAt);
      const homed = running.filter((s) => homes(s).includes(path));
      const owner = newest(homed.length ? homed : running.filter((s) => knownCheckouts(s).some((p) => repoCheckouts.includes(p))));
      return !owner || owner.id === session.id;
    };

    const credited = new Set<string>();
    const claimed: string[] = [];
    for (const repo of work) {
      const inRange = new Set(repo.commits.map((c) => c.sha));
      // A key another session holds for a sha no longer in range is a
      // rewritten copy of its commit, but only within one repo: a rebase or an
      // amend stays where it was made, while two repos worked in parallel
      // routinely commit as the same author in the same second. Even in one
      // repo two distinct commits can share an author second, so each held key
      // excuses only as many commits as it was held for.
      const rewrittenLeft = new Map<string, number>();
      for (const held of takenKeys) {
        if (inRange.has(held.sha) || !held.checkouts.some((p) => repo.checkouts.includes(p))) continue;
        rewrittenLeft.set(held.key, (rewrittenLeft.get(held.key) ?? 0) + 1);
      }

      for (const commit of repo.commits) {
        if (ownShas.has(commit.sha)) {
          credited.add(commit.sha);
          continue;
        }
        if (takenShas.has(commit.sha)) continue;
        const left = rewrittenLeft.get(commit.key) ?? 0;
        if (left > 0) {
          rewrittenLeft.set(commit.key, left - 1);
          continue;
        }
        if (!commit.checkouts.some((p) => ownsCheckout(p, repo.checkouts, commit.committedAt))) continue;
        credited.add(commit.sha);
        claimed.push(`${commit.sha} ${commit.key}`);
      }
    }

    if (self && claimed.length) {
      self.credited = [...(Array.isArray(self.credited) ? self.credited : []), ...claimed];
      changed = true;
    }
    // Measuring must never fail on account of the ledger. Claims that could not
    // be written are made again on the next measure, which is all they need.
    if (changed) {
      try { writeDb(data); } catch {}
    }

    const commitFacts = work
      // A commit whose tree could not be read still counts; it just cannot be
      // described to the server, and an empty tree would match every other.
      .flatMap((repo) => repo.commits.filter((c) => credited.has(c.sha) && c.tree))
      .sort((a, b) => b.committedAt - a.committedAt)
      .slice(0, MAX_COMMIT_FACTS)
      .map((c) => ({ sha: c.sha, key: c.key, tree: c.tree, committedAt: c.committedAt, linesAdded: c.linesAdded, linesRemoved: c.linesRemoved, files: c.files.length }));
    return {
      ...sumWork(
        work,
        (c) => credited.has(c.sha),
        (path) => ownsCheckout(path, work.find((r) => r.checkouts.includes(path))?.checkouts ?? []),
      ),
      commitFacts,
    };
  });
}
