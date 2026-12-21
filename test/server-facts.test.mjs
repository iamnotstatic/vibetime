import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const source = readFileSync(new URL('../server/src/facts.ts', import.meta.url), 'utf-8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
const { parseCommitFacts, sendsFacts, MAX_COMMIT_FACTS } = await import('data:text/javascript;base64,' + Buffer.from(outputText).toString('base64'));

const hex = (c) => c.repeat(32);
const fact = (over = {}) => ({ id: hex('a'), authorId: hex('b'), treeId: hex('c'), committedAt: 1765000000, linesAdded: 10, linesRemoved: 2, files: 3, ...over });

test('a well-formed list is kept whole', () => {
  const r = parseCommitFacts({ commitKeyVersion: 1, commitFacts: [fact(), fact({ id: hex('d') })] }, 1);
  assert.equal(r.why, null);
  assert.equal(r.facts.length, 2);
  assert.deepEqual(r.facts[1], fact({ id: hex('d') }));
});

test('extra fields on a fact are not carried through', () => {
  const r = parseCommitFacts({ commitKeyVersion: 1, commitFacts: [fact({ sha: 'secret' })] }, 1);
  assert.equal('sha' in r.facts[0], false);
});

test('each way a list is dropped names its reason', () => {
  const cases = [
    [{}, 'none sent'],
    [{ commitKeyVersion: 1 }, 'key version without facts'],
    [{ commitFacts: [fact()] }, 'key version missing'],
    [{ commitKeyVersion: 2, commitFacts: [fact()] }, 'key version 2'],
    [{ commitKeyVersion: 1, commitFacts: 'x' }, 'not a list'],
    [{ commitKeyVersion: 1, commitFacts: [] }, 'empty list'],
    [{ commitKeyVersion: 1, commitFacts: Array(MAX_COMMIT_FACTS + 1).fill(fact()) }, `${MAX_COMMIT_FACTS + 1} facts, over ${MAX_COMMIT_FACTS}`],
    [{ commitKeyVersion: 1, commitFacts: [fact(), null] }, 'fact 1: not an object'],
    [{ commitKeyVersion: 1, commitFacts: [fact({ treeId: 'ABC' })] }, 'fact 0: treeId'],
    [{ commitKeyVersion: 1, commitFacts: [fact(), fact({ committedAt: -1 })] }, 'fact 1: committedAt'],
    [{ commitKeyVersion: 1, commitFacts: [fact({ files: 1.5 })] }, 'fact 0: files'],
  ];
  for (const [body, why] of cases) {
    const r = parseCommitFacts(body, 1);
    assert.equal(r.facts, null, why);
    assert.equal(r.why, why);
  }
});

test('only 0.14.0 and later are expected to send facts', () => {
  for (const v of ['0.14.0', '0.14.1', '0.16.0', '0.20.3-beta.1', '1.0.0']) assert.equal(sendsFacts(v), true, v);
  for (const v of ['0.13.1', '0.4.2', '0.9.10', null, 'garbage']) assert.equal(sendsFacts(v), false, String(v));
});
