import test from 'node:test';
import assert from 'node:assert/strict';
import { supports } from '../scripts/v04-support.js';
import type { Evidence } from '../src/research/contracts.js';
import { cohort } from '../scripts/v04-cases.js';
import { scoreV4 } from '../scripts/v04-score.js';
test('paragraph diff support checks the original material and its version, never a title or a swapped value', () => {
  const c = {
    required: ['compare_documents'],
    ordered: true,
    facts: ['33元', '18元'],
    texts: [
      { title: '甲', text: '票价为33元。' },
      { title: '乙', text: '票价为18元。' },
    ],
  };
  const one = { source: '1', title: '甲', id: 'e_1', text: '票价为33元。' };
  const two = { source: '2', title: '乙', id: 'e_2', text: '票价为18元。' };
  const evidence = (versions: unknown[]) =>
    ({
      calculation: { name: 'compare_documents', args: {} },
      text: JSON.stringify({ rows: [{ versions }] }),
    }) as Evidence;
  assert.ok(supports(evidence([one, two]), '33元', c));
  assert.ok(supports(evidence([one, two]), '18元', c));
  assert.ok(!supports(evidence([two, one]), '33元', c));
  assert.ok(!supports(evidence([{ ...one, text: '票价待定', title: '33元' }, two]), '33元', c));
  assert.ok(!supports(evidence([{ ...one, text: '票价为133元。' }, two]), '33元', c));
});
test('evaluation fixes disjoint 20 + 50 + 30 tasks and rejects missing samples or unknown usage', async () => {
  const tasks = await cohort();
  assert.equal(new Set(tasks.map((c) => c.id)).size, 100);
  assert.deepEqual(
    ['regression', 'development', 'holdout'].map((x) => tasks.filter((t) => t.split === x).length),
    [20, 50, 30],
  );
  const full = tasks.map((t) => ({
    id: t.id,
    toolOK: true,
    factsOK: true,
    correct: true,
    claims: 1,
    valid: 1,
    hits: t.targets.length,
    repeats: 0,
    calls: 1,
    unsupported: 0,
    tokens: 1000,
    unknown: 0,
  }));
  assert.ok(scoreV4(tasks, full).pass);
  for (const row of [
    { hits: 100 },
    { unknown: 1 },
    { tokens: 0 },
    { claims: 0 },
    { valid: 0 },
    { unsupported: 2 },
    { calls: 0 },
    { repeats: -1 },
  ]) {
    assert.ok(
      !scoreV4(
        tasks,
        full.map((s, i) => (i ? s : { ...s, ...row })),
      ).pass,
    );
  }
  assert.ok(!scoreV4(tasks, full.slice(1)).pass);
  assert.ok(
    !scoreV4(
      tasks,
      full.map((s) => ({ ...s, tokens: 1900 })),
    ).pass,
  );
  assert.ok(
    !scoreV4(
      tasks,
      full.map((s, i) => (tasks[i]!.split === 'holdout' ? { ...s, factsOK: false } : s)),
    ).pass,
  );
});
