import test from 'node:test';
import assert from 'node:assert/strict';
import { assess } from '../scripts/quality-score.js';

const row = {
  id: 'a',
  toolOK: true,
  factsOK: true,
  calc: true,
  correct: true,
  claims: 1,
  valid: 1,
  targets: 2,
  hits: 2,
  calls: 2,
  repeats: 0,
  tokens: 700,
  unknown: 0,
};
test('quality gates use the full paired cohort, observed usage, and strict thresholds', () => {
  const base = [{ ...row, tokens: 1000 }];
  assert.equal(assess([row], base).pass, true);
  for (const change of [
    { factsOK: false },
    { correct: false },
    { valid: 0 },
    { claims: 0 },
    { targets: 0 },
    { hits: 1 },
    { toolOK: false },
    { repeats: 1 },
    { unknown: 1 },
    { tokens: 701 },
    { tokens: 0 },
    { calc: false },
    { repeats: -1 },
    { hits: 3 },
    { unknown: undefined as any },
  ]) {
    assert.equal(assess([{ ...row, ...change }], base).pass, false, JSON.stringify(change));
  }
  assert.equal(assess([row], [{ ...base[0]!, calc: false }]).pass, false);
  assert.equal(assess([row], []).pass, false);
  assert.equal(assess([row], [{ ...base[0]!, unknown: 1 }]).pass, false);
  assert.equal(assess([row], [...base, ...base]).pass, false);
  assert.equal(assess([row], [{ ...base[0]!, id: 'b' }]).pass, false);
});
