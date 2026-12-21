// The year in review, as pure functions of a person's shipping days. No
// imports, so the test suite can transpile and load it on its own.

export const WRAP_YEARS: readonly number[] = [2026];

// The year the site points people to, and the last day it does.
export const WRAP_PROMO = { year: 2026, until: '2027-01-07' } as const;

export function wrapPromoActive(today: string): boolean {
  return today <= WRAP_PROMO.until;
}

export interface ShipDay {
  day: string;
  n: number;
}

export interface YearSummary {
  daysShipped: number;
  ships: number;
  longestStreak: number;
  firstDay: string | null;
  // 0-11, or null with nothing shipped.
  busiestMonth: number | null;
}

export interface GridDay {
  day: string;
  n: number;
  future: boolean;
}

const DAY_MS = 86400000;

// vibetime's first ship was on 2026-05-11, so every 2026 grid would open on
// four months nobody could have filled.
export function gridStart(year: number): string {
  return year === 2026 ? '2026-05-01' : `${year}-01-01`;
}

export function yearEnd(year: number): string {
  return `${year}-12-31`;
}

// `days` holds the days with ships, in any order. Busiest is by days shipped,
// matching the headline, and the earlier month wins a tie.
export function summarize(days: ShipDay[]): YearSummary {
  const shipped = days.filter((d) => d.n > 0).map((d) => d.day).sort();
  let longest = 0;
  let run = 0;
  let prev: number | null = null;
  const perMonth: number[] = new Array(12).fill(0);
  for (const day of shipped) {
    const t = Date.parse(`${day}T00:00:00Z`);
    run = prev !== null && t - prev === DAY_MS ? run + 1 : 1;
    longest = Math.max(longest, run);
    prev = t;
    perMonth[Number(day.slice(5, 7)) - 1]++;
  }
  const top = Math.max(...perMonth);
  return {
    daysShipped: shipped.length,
    ships: days.reduce((sum, d) => sum + d.n, 0),
    longestStreak: longest,
    firstDay: shipped[0] ?? null,
    busiestMonth: shipped.length ? perMonth.indexOf(top) : null,
  };
}

// Every day from the grid's start to the year's end. Days after `today` are
// marked, so a year still running reads as unfinished rather than idle.
export function yearGrid(year: number, days: ShipDay[], today: string): GridDay[] {
  const byDay = new Map(days.map((d) => [d.day, d.n]));
  const out: GridDay[] = [];
  const end = Date.parse(`${yearEnd(year)}T00:00:00Z`);
  for (let t = Date.parse(`${gridStart(year)}T00:00:00Z`); t <= end; t += DAY_MS) {
    const day = new Date(t).toISOString().slice(0, 10);
    out.push({ day, n: byDay.get(day) ?? 0, future: day > today });
  }
  return out;
}
