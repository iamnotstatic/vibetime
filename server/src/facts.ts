// Commit facts as a submit carries them. No imports, so the test suite can
// transpile and load this on its own.

export const MAX_COMMIT_FACTS = 500;
const HEX32_RE = /^[0-9a-f]{32}$/;

export interface CommitFact {
  id: string;
  authorId: string;
  treeId: string;
  committedAt: number;
  linesAdded: number;
  linesRemoved: number;
  files: number;
}

// Either the facts, or why the submit is scored on its totals instead. A
// dropped list leaves nothing in the database, so the reason is the only trace.
export type ParsedFacts = { facts: CommitFact[]; why: null } | { facts: null; why: string };

const count = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

// All or nothing, and never a 400: a malformed list is dropped and the session
// is scored on its totals, exactly as if the client had sent none.
export function parseCommitFacts(s: Record<string, unknown>, keyVersion: number): ParsedFacts {
  const drop = (why: string): ParsedFacts => ({ facts: null, why });
  if (s.commitFacts === undefined) return drop(s.commitKeyVersion === undefined ? 'none sent' : 'key version without facts');
  if (s.commitKeyVersion !== keyVersion) return drop(`key version ${JSON.stringify(s.commitKeyVersion) ?? 'missing'}`);
  if (!Array.isArray(s.commitFacts)) return drop('not a list');
  if (s.commitFacts.length === 0) return drop('empty list');
  if (s.commitFacts.length > MAX_COMMIT_FACTS) return drop(`${s.commitFacts.length} facts, over ${MAX_COMMIT_FACTS}`);
  const facts: CommitFact[] = [];
  for (const [i, raw] of s.commitFacts.entries()) {
    if (typeof raw !== 'object' || raw === null) return drop(`fact ${i}: not an object`);
    const f = raw as Record<string, unknown>;
    for (const field of ['id', 'authorId', 'treeId'] as const) {
      if (typeof f[field] !== 'string' || !HEX32_RE.test(f[field] as string)) return drop(`fact ${i}: ${field}`);
    }
    for (const field of ['committedAt', 'linesAdded', 'linesRemoved', 'files'] as const) {
      if (!count(f[field])) return drop(`fact ${i}: ${field}`);
    }
    facts.push({
      id: f.id as string, authorId: f.authorId as string, treeId: f.treeId as string, committedAt: f.committedAt as number,
      linesAdded: f.linesAdded as number, linesRemoved: f.linesRemoved as number, files: f.files as number,
    });
  }
  return { facts, why: null };
}

// CLIs from 0.14.0 send facts once they hold a commit key, so one of those
// arriving without them is worth a log line; an older one never sends any.
export function sendsFacts(cliVersion: string | null): boolean {
  const m = cliVersion ? /^(\d+)\.(\d+)\.(\d+)/.exec(cliVersion) : null;
  if (!m) return false;
  const [major, minor] = [Number(m[1]), Number(m[2])];
  return major > 0 || minor >= 14;
}
