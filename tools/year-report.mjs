#!/usr/bin/env node
// The year report at vibetime.club/<year>, frozen once the year is over.
//
//   node tools/year-report.mjs              last completed year, prints only
//   node tools/year-report.mjs --write      and writes server/src/report-<year>.ts
//
// Every number on the page comes from here, so the page never queries D1 and
// never changes after it is published. The same two checks as the monthly
// stats decide what may be said: a tool is only named when at least
// MIN_TOOL_DEVS people used it, and the weekend share only goes in when it
// holds with the year's top shippers taken out.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { d1, serverDir, xLength } from './lib.mjs';

const MIN_TOOL_DEVS = 3;
const TOP_EXCLUDED = 3;
// Within this many points of the full figure counts as holding.
const HOLDS_WITHIN = 3;
// Wrapped shells and imports, not coding agents.
const NOT_AGENTS = ['bash', 'powershell', 'git', 'backfill'];
const TOOL_NAMES = { claude: 'claude code', codex: 'codex', opencode: 'opencode', cursor: 'cursor', gemini: 'gemini', aster: 'aster', zcode: 'zcode' };
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

const year = new Date().getUTCFullYear() - 1;
const from = `${year}-01-01`;
const to = `${year}-12-31`;
const next = `${year + 1}-01-01`;
const inYear = `day BETWEEN '${from}' AND '${to}'`;
// Only people who shipped in the year: someone who installed and never
// shipped says nothing about shipping.
const shippers = `user_github_id IN (SELECT user_github_id FROM ship_events WHERE ${inYear})`;
const ended = `ended_at >= '${from}' AND ended_at < '${next}' AND ${shippers}`;
const pct = (a, b) => (b ? Math.round((100 * a) / b) : 0);

// ship_events has a row per session per day, so a day shipped is a distinct
// (person, day) pair, never a row count.
const personDays = (where = '') => `(SELECT DISTINCT user_github_id, day FROM ship_events WHERE ${inYear}${where})`;
const [totals] = d1(`SELECT COUNT(DISTINCT user_github_id) AS devs, COALESCE(SUM(ships), 0) AS ships, (SELECT COUNT(*) FROM ${personDays()}) AS days FROM ship_events WHERE ${inYear}`);
if (!totals.devs) {
  console.error(`nothing shipped in ${year}`);
  process.exit(1);
}
const months = d1(`SELECT CAST(substr(day, 6, 2) AS INTEGER) AS m, COUNT(DISTINCT user_github_id) AS devs, COUNT(*) AS days
  FROM ${personDays()} GROUP BY m ORDER BY m`);
const [mix] = d1(`SELECT COUNT(*) AS sessions, SUM(momentum = 'shipped') AS shipped FROM sessions WHERE ${ended}`);
const tools = d1(`SELECT tool, COUNT(DISTINCT user_github_id) AS devs FROM sessions WHERE ${ended} GROUP BY tool ORDER BY devs DESC, tool`);
const [multi] = d1(`SELECT COUNT(*) AS devs, SUM(n > 1) AS two, SUM(n > 2) AS three
  FROM (SELECT COUNT(DISTINCT tool) AS n FROM sessions WHERE ${ended} AND tool NOT IN (${NOT_AGENTS.map((t) => `'${t}'`).join(',')}) GROUP BY user_github_id)`);
const perPerson = d1(`SELECT user_github_id AS id, COUNT(*) AS days FROM ${personDays()} GROUP BY user_github_id ORDER BY days DESC`);
const [most] = d1(`SELECT u.handle, COUNT(*) AS days FROM ${personDays()} e JOIN users u ON u.github_id = e.user_github_id
  GROUP BY e.user_github_id ORDER BY days DESC, u.handle LIMIT 1`);

// Saturday and Sunday in UTC, counted as person-days so a heavy shipper's
// weekend counts once per day, like anyone else's.
const weekend = (exclude) => {
  const [r] = d1(`SELECT COUNT(*) AS days, SUM(strftime('%w', day) IN ('0', '6')) AS weekend
    FROM ${personDays(exclude.length ? ` AND user_github_id NOT IN (${exclude.join(',')})` : '')}`);
  return pct(r.weekend, r.days);
};
const weekendAll = weekend([]);
const weekendRest = weekend(perPerson.slice(0, TOP_EXCLUDED).map((r) => r.id));
const weekendHolds = Math.abs(weekendAll - weekendRest) <= HOLDS_WITHIN;

const bands = [[100, null], [50, 99], [20, 49], [5, 19], [1, 4]].map(([min, max]) => ({
  min, max, devs: perPerson.filter((r) => r.days >= min && (max === null || r.days <= max)).length,
}));

const report = {
  year,
  frozenAt: `${to}T23:59:59Z`,
  devs: totals.devs,
  daysShipped: totals.days,
  ships: totals.ships,
  sessions: mix.sessions,
  shippedSessionsPct: pct(mix.shipped, mix.sessions),
  months: months.map((r) => ({ month: r.m - 1, devs: r.devs, days: r.days })),
  tools: tools.filter((t) => TOOL_NAMES[t.tool] && t.devs >= MIN_TOOL_DEVS).map((t) => ({ name: TOOL_NAMES[t.tool], devs: t.devs })),
  unnamedTools: tools.filter((t) => !NOT_AGENTS.includes(t.tool) && !(TOOL_NAMES[t.tool] && t.devs >= MIN_TOOL_DEVS)).length,
  multiTool: { devs: multi.devs, two: multi.two, three: multi.three },
  weekendPct: weekendHolds ? weekendAll : null,
  bands,
  mostDays: { handle: most.handle, days: most.days },
};

console.log(`\n  ◆ vibe · ${year}\n`);
console.log(`  shipped     ${report.devs} devs, ${report.daysShipped} days, ${report.ships} ships`);
console.log(`  sessions    ${report.sessions}, ${report.shippedSessionsPct}% shipped`);
console.log('  by month    ' + report.months.map((m) => `${MONTHS[m.month]} ${m.devs}/${m.days}`).join(', '));
console.log('  tools       ' + tools.map((t) => `${t.tool} ${t.devs}${TOOL_NAMES[t.tool] && t.devs >= MIN_TOOL_DEVS ? '' : ' (not named)'}`).join(', '));
console.log(`  multi-tool  ${multi.two} of ${multi.devs} used 2+, ${multi.three} used 3+`);
console.log(`  weekend     ${weekendAll}% of ship days, ${weekendRest}% without the top ${TOP_EXCLUDED}${weekendHolds ? '' : ', left out'}`);
console.log('  days        ' + bands.map((b) => `${b.min}${b.max === null ? '+' : `-${b.max}`}: ${b.devs}`).join(', '));
console.log(`  most days   ${most.handle} ${most.days}`);

const top = report.tools[0];
const post = [
  `${year} on vibetime`,
  '',
  `${report.devs} devs shipped with AI on ${report.daysShipped.toLocaleString('en-US')} days`,
  `${multi.two} of ${multi.devs} used more than one agent`,
  ...(top ? [`${top.name} was used by ${top.devs} of them`] : []),
  ...(report.weekendPct !== null ? [`${report.weekendPct}% of ship days were on a weekend`] : []),
  `${report.shippedSessionsPct}% of sessions ended in a ship`,
  '',
  `the full report: vibetime.club/${year}`,
].join('\n');
console.log('\n  ── paste ─────────────────────────────\n');
console.log(post);
console.log(`\n  ── ${xLength(post)}/280${xLength(post) > 280 ? ', too long for X' : ''} ──\n`);

if (process.argv.includes('--write')) {
  const file = join(serverDir, 'src', `report-${year}.ts`);
  writeFileSync(file, `// Written by tools/year-report.mjs from data frozen at the end of ${year}. Do not edit.
import type { YearReport } from './report.js';

export const REPORT_${year}: YearReport = ${JSON.stringify(report, null, 2)};
`);
  console.log(`  wrote ${file}\n`);
}
