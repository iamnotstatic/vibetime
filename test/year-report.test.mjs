import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const load = (file, replace = (s) => s) => {
  const source = replace(readFileSync(new URL(`../server/src/${file}`, import.meta.url), 'utf-8'));
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
  return 'data:text/javascript;base64,' + Buffer.from(outputText).toString('base64');
};
const { REPORT_2026: r } = await import(load('report-2026.ts'));
const { reportLive } = await import(load('report.ts', (s) => s.replace(/from '\.\/report-2026\.js'/, `from '${load('report-2026.ts')}'`)));

test('the 2026 report is not up before the year is over', () => {
  assert.equal(reportLive(2026, '2026-12-31'), null);
  assert.equal(reportLive(2026, '2027-01-01')?.year, 2026);
  assert.equal(reportLive(2025, '2027-01-01'), null);
});

test('the snapshot adds up', () => {
  assert.equal(r.bands.reduce((n, b) => n + b.devs, 0), r.devs);
  assert.equal(r.months.reduce((n, m) => n + m.days, 0), r.daysShipped);
  for (const m of r.months) assert.ok(m.devs <= r.devs && m.days <= m.devs * 31);
  assert.ok(r.mostDays.days <= 365 && r.mostDays.days >= r.bands[0].min);
  assert.ok(r.multiTool.two <= r.multiTool.devs && r.multiTool.three <= r.multiTool.two);
  assert.ok(r.shippedSessionsPct > 0 && r.shippedSessionsPct < 100);
  assert.ok(r.stillShipping.inDecember <= r.stillShipping.before && r.stillShipping.before <= r.devs);
  assert.ok(!r.steady || (r.steady.halfPlus <= r.steady.eligible && r.steady.eligible <= r.devs));
  assert.ok(r.lateStarters <= r.devs);
});

test('no tool is named for fewer than three people', () => {
  for (const t of r.tools) assert.ok(t.devs >= 3 && t.devs <= r.devs, t.name);
});
