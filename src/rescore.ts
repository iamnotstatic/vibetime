import { readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getSessions, updateSession, reapOrphanedSessions, isStale, processExists, creditWork, INACTIVITY_TIMEOUT_MS, type Session } from './db.js';
import { measureRepos } from './git.js';
import { readConfig, VIBE_DIR, ensureVibeDir } from './config.js';
import { commitIdentities } from './auth.js';
import { scoreSession, scoreReaped, trackShipEvents } from './score.js';

// How long after a session ends its work can still land. You close the tab and
// commit from the terminal a minute later; you step away mid-task and come back
// to finish. The window matches the inactivity timeout used everywhere else.
const GRACE_MS = INACTIVITY_TIMEOUT_MS;

// How long a call goes on starting last reads of idle sessions. Whatever is
// left when it runs out is closed with the stats it already has.
const FINAL_READ_BUDGET_MS = 30_000;
// Holds the pid of the process doing those reads.
const READING_PATH = join(VIBE_DIR, 'final-read.pid');
// Past this a live pid is one the OS has since handed to another process.
const READING_MAX_MS = 10 * 60_000;

function statsChanged(session: Session, stats: { commits: number; linesAdded: number; linesRemoved: number; filesTouched: number }): boolean {
  return (
    session.commits !== stats.commits ||
    session.linesAdded !== stats.linesAdded ||
    session.linesRemoved !== stats.linesRemoved ||
    session.filesTouched !== stats.filesTouched
  );
}

// Whether another session already owns anything that lands in this repo from
// here on, so refreshing this one would double-credit it. Two cases:
//
//  - a session watching the same repo is open right now. It will pick up
//    whatever lands next on its own; it doesn't matter whether it started
//    before or after this one closed — sessions on a shared repo can overlap
//    for their whole open lifetime, not just across the grace window.
//  - a session watching the same repo started after this one closed. Its
//    baseline was taken later, so anything committed from then on is its to
//    claim even once it, too, eventually closes.
function ownedByAnotherSession(session: Session, all: Session[]): boolean {
  const endedMs = Date.parse(session.endedAt);
  const paths = new Set((session.repos ?? []).map((r) => r.path));
  return all.some((other) => {
    if (other.id === session.id) return false;
    if (!(other.repos ?? []).some((r) => paths.has(r.path))) return false;
    return other.exitCode === -1 || Date.parse(other.startedAt) >= endedMs;
  });
}

// Re-read one session's repos and store what moved. True when something did.
async function refreshSession(session: Session): Promise<boolean> {
  const config = readConfig();
  const stats = creditWork(session, measureRepos(session.repos ?? [], commitIdentities()));
  if (!statsChanged(session, stats)) return false;

  await updateSession(session.id, {
    ...stats,
    ...(trackShipEvents(session, stats, config, Date.now()) ?? {}),
    momentum: session.reapedAt
      ? scoreReaped(stats, config)
      : scoreSession({ ...stats, exitCode: session.exitCode }, config),
    // The corrected state has to reach the server; it upserts on id, so
    // resubmitting is safe.
    submittedAt: undefined,
  });
  return true;
}

// 'mine': do the reads. 'busy': another process is on them. 'died': the last
// one was killed part way, so trying again would most likely end the same way.
function claimFinalReads(): 'mine' | 'busy' | 'died' {
  ensureVibeDir();
  try {
    writeFileSync(READING_PATH, String(process.pid), { flag: 'wx' });
    return 'mine';
  } catch {}
  try {
    const pid = Number(readFileSync(READING_PATH, 'utf-8'));
    const age = Date.now() - statSync(READING_PATH).mtimeMs;
    // No pid yet: its owner has only just created the file.
    if (age < READING_MAX_MS && (!(pid > 0) || processExists(pid))) return 'busy';
    return 'died';
  } catch {
    return 'busy'; // released between the two calls
  }
}

// Close the sessions that went idle, after a last git read of each.
//
// That read is what keeps an abandoned session honest: the reaper only writes a
// duration, so without it a commit made just before shutting the laptop is never
// seen. Every one of them stays open until all the reads are done, because
// creditWork gives a commit to the newest open session on the repo: closing as
// we went would hand one session's work to its neighbour.
//
// One read of a large repo can outlast a hook's timeout. A call that was killed
// mid-read leaves its claim behind, and the next one closes them all unread, so
// stale sessions cannot pile up.
async function closeStaleSessions(stale: Session[], budgetMs: number): Promise<number> {
  if (stale.length === 0) return 0;
  const claim = claimFinalReads();
  if (claim === 'busy') return 0;

  const ids = new Set(stale.map((s) => s.id));
  try {
    if (claim === 'mine') {
      const deadline = Date.now() + budgetMs;
      const newestFirst = stale
        .filter((s) => s.repos?.length)
        .sort((a, b) => (b.lastActivityAt || b.startedAt).localeCompare(a.lastActivityAt || a.startedAt));
      for (const session of newestFirst) {
        if (Date.now() >= deadline) break;
        await refreshSession(session);
      }
    }
    return await reapOrphanedSessions(ids);
  } finally {
    rmSync(READING_PATH, { force: true });
  }
}

// Re-read git for sessions whose stats can still move: the ones still live, and
// the ones that closed recently enough that work is still landing in them.
//
// Returns how many closed sessions it changed: those are back in the submit
// queue, while an open one waits for its own end.
export async function refreshRecentSessions(skip: ReadonlySet<string> = new Set()): Promise<number> {
  const now = Date.now();
  const all = getSessions();
  let reopened = 0;

  for (const session of all) {
    // Sessions from an older CLI have no repo baselines to measure against.
    if (!session.repos?.length || skip.has(session.id)) continue;

    const open = session.exitCode === -1;
    if (!open) {
      if (now - Date.parse(session.endedAt) > GRACE_MS) continue;
      if (ownedByAnotherSession(session, all)) continue;
    }

    if (await refreshSession(session) && !open) reopened++;
  }
  return reopened;
}

// Stale sessions first, so slow reads of live ones cannot keep them open.
// `onClosed` runs between the two, for work that must not wait on those reads.
// Returns how many sessions it closed or corrected after close, all of them now
// waiting to be submitted.
export async function refreshAndReap(
  { budgetMs = FINAL_READ_BUDGET_MS, onClosed }: { budgetMs?: number; onClosed?: () => Promise<unknown> } = {},
): Promise<number> {
  const stale = getSessions().filter((s) => isStale(s));
  const closed = await closeStaleSessions(stale, budgetMs);
  if (closed) await onClosed?.();
  return closed + (await refreshRecentSessions(new Set(stale.map((s) => s.id))));
}
