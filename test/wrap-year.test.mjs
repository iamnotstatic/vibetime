import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const source = readFileSync(new URL('../server/src/year.ts', import.meta.url), 'utf-8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
const { summarize, yearGrid, gridStart } = await import('data:text/javascript;base64,' + Buffer.from(outputText).toString('base64'));

test('a streak runs across month and year boundaries and breaks on a gap', () => {
  const s = summarize([
    { day: '2026-06-29', n: 1 }, { day: '2026-06-30', n: 2 }, { day: '2026-07-01', n: 1 }, { day: '2026-07-02', n: 4 },
    { day: '2026-07-04', n: 1 },
  ]);
  assert.equal(s.longestStreak, 4);
  assert.equal(s.daysShipped, 5);
  assert.equal(s.ships, 9);
});

test('input order does not change the streak or the first day', () => {
  const s = summarize([{ day: '2026-09-03', n: 1 }, { day: '2026-09-01', n: 1 }, { day: '2026-09-02', n: 1 }]);
  assert.equal(s.longestStreak, 3);
  assert.equal(s.firstDay, '2026-09-01');
});

test('busiest month counts days, not ships, and the earlier month wins a tie', () => {
  const s = summarize([
    { day: '2026-08-01', n: 500 },
    { day: '2026-09-01', n: 1 }, { day: '2026-09-05', n: 1 },
    { day: '2026-10-01', n: 1 }, { day: '2026-10-09', n: 1 },
  ]);
  assert.equal(s.busiestMonth, 8);
});

test('nothing shipped is distinguishable from a real zero streak', () => {
  const s = summarize([]);
  assert.deepEqual(s, { daysShipped: 0, ships: 0, longestStreak: 0, firstDay: null, busiestMonth: null });
});

test('the 2026 grid starts in May and marks days after today', () => {
  const grid = yearGrid(2026, [{ day: '2026-12-01', n: 3 }], '2026-12-21');
  assert.equal(gridStart(2026), '2026-05-01');
  assert.equal(grid[0].day, '2026-05-01');
  assert.equal(grid.at(-1).day, '2026-12-31');
  assert.equal(grid.length, 245);
  assert.equal(grid.find((d) => d.day === '2026-12-01').n, 3);
  assert.equal(grid.find((d) => d.day === '2026-12-21').future, false);
  assert.equal(grid.find((d) => d.day === '2026-12-22').future, true);
});
