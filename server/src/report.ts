// The shape of a year report. Each year's numbers live in report-<year>.ts,
// written once by tools/year-report.mjs, so the page never reads D1.
import { REPORT_2026 } from './report-2026.js';

export interface YearReport {
  year: number;
  // When the script ran. Sessions still open at midnight can add days later.
  countedAt: string;
  devs: number;
  // Distinct (person, day) pairs with a ship.
  daysShipped: number;
  ships: number;
  sessions: number;
  shippedSessionsPct: number;
  // month is 0-11; only months with a ship appear.
  months: { month: number; devs: number; days: number }[];
  // Only tools at least three people used, most people first.
  tools: { name: string; devs: number }[];
  unnamedTools: number;
  multiTool: { devs: number; two: number; three: number };
  // Null when it did not hold without the top shippers.
  weekendPct: number | null;
  // max null means "or more".
  bands: { min: number; max: number | null; devs: number }[];
  mostDays: { handle: string; days: number };
  // Shipped on at least half the days since their first ship, of everyone
  // with 30+ days since it. Null when it did not hold without the top shippers.
  steady: { eligible: number; halfPlus: number } | null;
  // Of everyone whose first ship was before december, how many shipped in it.
  stillShipping: { before: number; inDecember: number };
  // First ship in august or later.
  lateStarters: number;
}

export const REPORTS: Readonly<Record<number, YearReport>> = { 2026: REPORT_2026 };

export function reportFor(year: number): YearReport | null {
  return REPORTS[year] ?? null;
}

// A report goes up once its year is over, and not a day before.
export function reportLive(year: number, today: string): YearReport | null {
  const report = reportFor(year);
  return report && today > `${year}-12-31` ? report : null;
}
