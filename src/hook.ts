import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { addSession, updateSession, getSessions, creditWork, INACTIVITY_TIMEOUT_MS, type Session } from './db.js';
import { isGitRepo, getHeadSha, getDiffStats, measureRepos, baselineRepos, describeRepos, type GitDiffStats, type CommitFact } from './git.js';
import { refreshAndReap } from './rescore.js';
import { readConfig } from './config.js';
import { scoreSession, trackShipEvents } from './score.js';
import { flushPendingSubmissions, submitInProgress, progressSignature } from './submit.js';
import { reconcileInstall } from './reconcile.js';
import { commitIdentities } from './auth.js';
import { TUNABLES, refreshTunables } from './remote-config.js';

// Claude Code, Codex, Cursor, and ZCode deliver a JSON payload on stdin to every hook
// command. We read only the fields below — never the transcript, prompts, or
// model output — so hook-tracked sessions stay within vibetime's "git metadata
// only" privacy model.
interface HookInput {
  session_id?: string; // ZCode: sess_<uuid>, sub-agents sess_subagent_agent_<uuid>
  conversation_id?: string; // Cursor: same as session_id
  cwd?: string;
  workspace_roots?: string[]; // Cursor: workspace folders (cwd is often absent)
  cursor_version?: string; // present on every Cursor hook payload
  hook_event_name?: string;
  source?: string; // SessionStart: startup | resume | clear | compact
  reason?: string; // SessionEnd: clear | logout | prompt_input_exit | other
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Skip a git diff on rapid-fire activity events (e.g. bursts of parallel tool
// calls); duration still accumulates, only the git stats refresh is throttled.
const GIT_REFRESH_MS = 15_000;

const IN_PROGRESS_SUBMIT_INTERVAL_MS = TUNABLES.inProgressSubmitIntervalMs;
// Any network a hook does, it does inside the editor event timeout, so this
// stays well under the 10s the session-start and activity events allow.
const HOOK_NETWORK_BUDGET_MS = 1200;

type HookEvent = 'session-start' | 'activity' | 'session-end';
export type HookTool = 'claude' | 'codex' | 'cursor' | 'zcode' | 'opencode';

export function parseHookTool(value: string): HookTool {
  if (value === 'codex' || value === 'cursor' || value === 'zcode' || value === 'opencode') return value;
  return 'claude';
}

// Cursor can import Claude Code hooks (third-party skills). Those copies run
// without `--tool cursor`, so the payload's cursor_version is what identifies
// them — otherwise a Cursor session would be tagged as Claude.
function resolveTool(tool: HookTool, input: HookInput): HookTool {
  if (tool !== 'claude') return tool;
  if (typeof input.cursor_version === 'string' && input.cursor_version.length > 0) return 'cursor';
  return 'claude';
}

// ZCode prefixes its session ids, so the uuid inside is the id. Its sub-agents
// carry a longer prefix and fail the uuid check, which keeps a sub-agent from
// opening a session of its own alongside the one that spawned it.
const ZCODE_SESSION_RE = /^sess_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

function resolveSessionId(input: HookInput): string | undefined {
  if (input.session_id) return input.session_id.replace(ZCODE_SESSION_RE, '$1');
  if (input.conversation_id) return input.conversation_id;
  return undefined;
}

function resolveCwd(input: HookInput): string {
  if (input.cwd) return input.cwd;
  const roots = input.workspace_roots;
  if (Array.isArray(roots)) {
    const root = roots.find((r) => typeof r === 'string' && r.length > 0);
    if (root) return root;
  }
  return process.env.CURSOR_PROJECT_DIR || process.cwd();
}

const EMPTY_STATS: GitDiffStats = { commits: 0, linesAdded: 0, linesRemoved: 0, filesTouched: 0 };

// Active time since the last activity mark, capped at the inactivity timeout so
// idle gaps beyond the threshold are excluded — mirrors the poller in wrap.ts.
function activeSecondsSince(lastActivityAt: string | undefined, startedAt: string, now: number): number {
  const lastMs = new Date(lastActivityAt || startedAt).getTime();
  const gap = Math.max(now - lastMs, 0);
  return Math.round(Math.min(gap, INACTIVITY_TIMEOUT_MS) / 1000);
}

// What the session's repos show now, or null when they can't be measured — a
// moved or deleted repo reads as an all-zero diff (git failures return empty
// output), and a zero must never overwrite real recorded stats on a revival.
function diffFor(session: Session, cwd: string): (GitDiffStats & { commitFacts?: CommitFact[] }) | null {
  if (session.repos?.length) {
    const alive = session.repos.filter((r) => existsSync(r.path));
    return alive.length ? creditWork(session, measureRepos(alive, commitIdentities())) : null;
  }
  // Fallback for sessions opened by an older CLI, which recorded a single
  // baseline sha against the session cwd.
  if (!session.startSha || !isGitRepo(cwd)) return null;
  return getDiffStats(session.startSha, getHeadSha(cwd), cwd);
}

// A finalized hook session must come back to life when later events arrive for
// its id, or the remaining work is silently dropped. Two kinds of revival:
//
//  - 'reaped': the shared reaper (reapOrphanedSessions) finalized it as
//    `interrupted` after 30 idle minutes. Terminal sessions survive the reaper
//    because their poller rewrites the row every 30s; a hook session only
//    writes on hook events, so a Desktop session idle over a lunch break gets
//    reaped mid-flight. Any later event revives it, however long the break —
//    the reap itself is proof the session never really ended — and the idle
//    gap stays uncounted because the reap already granted the active tail.
//
//  - 'clean': Desktop sometimes fires a spurious clean SessionEnd seconds
//    after SessionStart while the conversation runs on for hours (issue #19).
//    Only events inside the inactivity window of that end revive it, and the
//    gap counts as active time — as if the end never happened. Past the
//    window a clean end is final: reviving a days-old session (`--resume`)
//    would re-diff from its stale baseline and double-credit work that later
//    sessions on the same repos already claimed. Later work in the same
//    conversation goes to a continuation instead (see continuationId).
//
// Sessions that ended cleanly once carry `hadCleanEnd`, so a revived one that
// idles out again re-finalizes clean instead of downgrading to `interrupted`
// (the reaper checks it — see db.ts). SessionStart alone never revives:
// resuming a conversation just to look at it isn't work, and the first prompt
// or tool call revives it within the same second anyway.
function reopenKind(session: Session, now: number): 'reaped' | 'clean' | null {
  if (session.exitCode === -1) return null; // still open — nothing to revive
  // `reapedAt` is the signal; `interrupted` is the same fact as written by a
  // CLI from before the field existed, and those records must keep reviving.
  if (session.reapedAt || session.momentum === 'interrupted') return 'reaped';
  if (now - new Date(session.endedAt).getTime() <= INACTIVITY_TIMEOUT_MS) return 'clean';
  return null;
}

// Claude Desktop keeps one conversation, under one session id, open for days.
// Once its session has ended cleanly past the revival window, later work in
// that conversation goes to a continuation: a new session with a baseline
// taken the moment work resumes, so it can only ever claim work from then on.
// Each continuation links back with `continuationOf`, and the conversation's
// events always go to its newest segment, which revives, reaps and ends
// exactly like any other session.
//
// The id is derived from the conversation's id and the segment number rather
// than random: two hook processes racing on the same event (Cursor runs its
// own and the imported Claude hooks at once) derive the same id, so
// addSession's id guard lets only one of them open it. It stays a uuid
// because the server accepts nothing else.
export function continuationId(sessionId: string, segment: number): string {
  const hex = createHash('sha256').update(`${sessionId}:${segment}`).digest('hex');
  // RFC 9562 version 8 (custom), with the standard variant bits.
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

// The session a conversation's events belong to: its newest continuation, or
// the session it opened with. Continuation ids are derived, so the count of
// continuations also names the next one.
function currentSegment(sessionId: string): { session: Session | undefined; continuations: number } {
  const sessions = getSessions();
  const continuations = sessions.filter((s) => s.continuationOf === sessionId);
  const newest = [...continuations].sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id))[0];
  return { session: newest ?? sessions.find((s) => s.id === sessionId), continuations: continuations.length };
}

export async function handleHook(event: string, raw: string, tool: HookTool = 'claude'): Promise<void> {
  // The shell wrapper (`vibe __wrap`) already tracks its child session end to
  // end and marks it with VIBE_SESSION=1. Desktop hooks may also fire inside
  // that wrapped process, so bail out to avoid double-counting.
  if (process.env.VIBE_SESSION === '1') return;

  let input: HookInput;
  try {
    input = raw ? JSON.parse(raw) : {};
  } catch {
    return;
  }

  const sessionId = resolveSessionId(input);
  if (!sessionId || !UUID_RE.test(sessionId)) return;
  const cwd = resolveCwd(input);
  const resolved = resolveTool(tool, input);

  switch (event as HookEvent) {
    case 'session-start':
      return onSessionStart(sessionId, cwd, resolved);
    case 'activity':
      return onActivity(sessionId, cwd, resolved);
    case 'session-end':
      return onSessionEnd(sessionId, cwd);
  }
}

async function onSessionStart(sessionId: string, cwd: string, tool: HookTool): Promise<void> {
  // SessionStart can also fire when an existing conversation is resumed, or
  // after a compact or clear — key off the provider's session id so a session
  // is only opened once. Housekeeping still runs: a resumed session is exactly
  // when a pinned Node may have moved since the last one.
  if (!getSessions().some((s) => s.id === sessionId)) await openSession(sessionId, cwd, tool);

  // Open before housekeeping, exactly as onActivity does: housekeeping can spend
  // the whole network budget, and a fast first turn that commits meanwhile must
  // land inside the session instead of before its baseline.
  await startHousekeeping();
}

// Desktop-only users never start a wrapped session, so this is their repair
// path, and their only chance to pick up server-tuned timings. Once per session
// opened, never per activity event: those fire on every tool call.
async function startHousekeeping(): Promise<void> {
  reconcileInstall();
  await refreshTunables(HOOK_NETWORK_BUDGET_MS).catch(() => {});
  // A desktop session left open is only ever finalized here, by the reaper, and
  // it would otherwise wait for some other session's clean end to be sent.
  // Only when something settled, so a quiet start spends no time on the network.
  if (await refreshAndReap()) await flushPendingSubmissions(HOOK_NETWORK_BUDGET_MS).catch(() => {});
}

async function openSession(sessionId: string, cwd: string, tool: HookTool, continuationOf?: string): Promise<boolean> {
  // The repo the session started in, or — when it started from a directory that
  // holds repos rather than being one — the repos inside it. Desktop fires
  // SessionStart for every session, including quick questions asked from a
  // directory with no code under it at all; those can never score, so skip them
  // instead of piling up idle rows in `vibe log`.
  const repos = baselineRepos(cwd);
  if (repos.length === 0) return false;

  const startedAt = new Date().toISOString();
  const config = readConfig();

  const session: Session = {
    id: sessionId,
    tool,
    ...describeRepos(repos, cwd),
    startedAt,
    endedAt: startedAt,
    durationSeconds: 0,
    ...EMPTY_STATS,
    momentum: scoreSession({ ...EMPTY_STATS, exitCode: -1 }, config),
    exitCode: -1,
    lastActivityAt: startedAt,
    startSha: repos.length === 1 ? repos[0].startSha : '',
    repos,
    ...(continuationOf ? { continuationOf } : {}),
  };

  try {
    return await addSession(session);
  } catch {
    return false;
  }
}

async function onActivity(sessionId: string, cwd: string, tool: HookTool): Promise<void> {
  const { session, continuations } = currentSegment(sessionId);
  // A conversation we never saw start: open before the hooks were installed,
  // or any Cursor Agent conversation, since Cursor 3.20 sends no sessionStart
  // for those. Its baseline is now, so only work from here on counts. All
  // three apps send a subagent's events under the parent's id, so a subagent
  // never opens a session of its own.
  if (!session) {
    // An activity event can be the first one we manage to run — the start
    // hook's process can lose the race to open the session, and this path
    // opens it the moment the event arrives.
    if (await openSession(sessionId, cwd, tool)) await startHousekeeping();
    return;
  }

  const now = Date.now();
  const reopen = reopenKind(session, now);
  if (session.exitCode !== -1 && !reopen) {
    // Ended cleanly past the revival window, so the session itself stays
    // final. A prompt or tool call is work happening now, though: continue the
    // conversation in a new session whose baseline is this moment. As with an
    // unseen conversation, nothing from before this event is its to claim.
    if (await openSession(continuationId(sessionId, continuations + 1), cwd, tool, sessionId)) await startHousekeeping();
    return;
  }

  const lastMs = new Date(session.lastActivityAt || session.startedAt).getTime();
  const gap = Math.max(now - lastMs, 0);

  const updates: Partial<Session> = {
    // A reap already settled the duration through its active tail, so revival
    // from one adds nothing; otherwise the gap counts as live time, capped.
    durationSeconds: session.durationSeconds + (reopen === 'reaped' ? 0 : activeSecondsSince(session.lastActivityAt, session.startedAt, now)),
    lastActivityAt: new Date(now).toISOString(),
    // As the wrapper's poller does. Left at the start, it dates every submit
    // to day one: the server bounds ship days and staleness by it, so a
    // desktop session open for days could not ship after its second.
    endedAt: new Date(now).toISOString(),
  };

  if (reopen) {
    // Back to live; clear the submission so the corrected final state
    // resubmits — the server upserts on id, so it's safe. The reap mark goes
    // too, or a later clean end would inherit unbounded revival.
    updates.exitCode = -1;
    updates.submittedAt = undefined;
    updates.reapedAt = undefined;
  }

  // Refresh git stats on revival (to recover work shipped while closed) and
  // otherwise only past the throttle window.
  if (reopen || gap >= GIT_REFRESH_MS) {
    const stats = diffFor(session, cwd);
    if (stats) {
      const config = readConfig();
      Object.assign(updates, stats);
      updates.momentum = scoreSession({ ...stats, exitCode: -1 }, config);
      Object.assign(updates, trackShipEvents(session, stats, config, now) ?? {});
    }
  }

  try {
    await updateSession(session.id, updates);
  } catch {}

  await submitProgress({ ...session, ...updates });
}

// Mirrors the wrapper's poller, so a desktop session counts the same as a
// terminal one: the server credits one ship per delta it receives, and
// submitting only at session end caps a whole day at one. The attempt is
// marked before sending so a failure waits for the next window instead of
// looping; the signature only once the server has it, so a failure is resent.
async function submitProgress(session: Session): Promise<void> {
  if (session.exitCode !== -1) return;

  const last = session.lastProgressSubmitAt ? Date.parse(session.lastProgressSubmitAt) : 0;
  if (last && Date.now() - last < IN_PROGRESS_SUBMIT_INTERVAL_MS) return;

  try {
    await updateSession(session.id, { lastProgressSubmitAt: new Date().toISOString() });
  } catch { return; }

  // A settled session normally waits for a clean end, but when every endcard
  // flush of a day fails — one rate-limit window is enough — nothing ever
  // retriggers: desktop sessions can stay open for days. This one is live and
  // already on the network, so it carries the settled queue with it.
  await flushPendingSubmissions(HOOK_NETWORK_BUDGET_MS).catch(() => {});

  if (session.momentum !== 'shipped') return;
  const signature = progressSignature(session);
  if (signature === session.acceptedProgressSignature) return;

  if (await submitInProgress(session, HOOK_NETWORK_BUDGET_MS).catch(() => false)) {
    try { await updateSession(session.id, { acceptedProgressSignature: signature }); } catch {}
  }
}

async function onSessionEnd(sessionId: string, cwd: string): Promise<void> {
  const { session } = currentSegment(sessionId);
  if (!session) return;

  const now = Date.now();
  const reopen = reopenKind(session, now);
  if (session.exitCode !== -1 && !reopen) return; // finalized — stale events can't revive it

  const stats = diffFor(session, cwd);
  const config = readConfig();
  const updates: Partial<Session> = {
    endedAt: new Date(now).toISOString(),
    durationSeconds: session.durationSeconds + (reopen === 'reaped' ? 0 : activeSecondsSince(session.lastActivityAt, session.startedAt, now)),
    // Rescore as a clean end even when the repos can't be measured (moved or
    // deleted): the recorded stats stand, but a reaped `interrupted` must not.
    momentum: scoreSession({ ...(stats ?? session), exitCode: 0 }, config),
    exitCode: 0,
    hadCleanEnd: true,
    reapedAt: undefined,
    lastActivityAt: new Date(now).toISOString(),
    // Clear any earlier submission so the corrected final state resubmits.
    submittedAt: undefined,
  };
  if (stats) Object.assign(updates, stats);
  Object.assign(updates, trackShipEvents(session, stats ?? session, config, now) ?? {});

  try {
    await updateSession(session.id, updates);
  } catch {}

  await flushPendingSubmissions(1500).catch(() => {});
}
