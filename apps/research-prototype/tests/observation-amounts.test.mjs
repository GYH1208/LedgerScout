import assert from 'node:assert/strict';
import test from 'node:test';
import { comparisonNotice, quarterlyAmounts, costSteps } from '../src/observation-amounts.mjs';

const amounts = {
  previous: { amount: '80', period: '第 1 季度' },
  current: { amount: '100', period: '第 2 季度' },
  unit: '元',
  delta: '20',
  percent: '25',
};
const pair = { previous: {}, current: {}, direction: 'weakens', amounts };
const breakdown = {
  period: '本季', unit: '万元', received: '84', balance: '-7',
  expenses: [{ name: '推理费用', amount: '53' }, { name: '人工复核费用', amount: '38' }],
};

test('the cash delta is independent of the user’s thesis and visually blocked on conflicts', () => {
  const chart = quarterlyAmounts(pair);
  assert.equal(chart.delta, '+20 元');
  assert.equal(chart.change, '环比 +25%');
  assert.deepEqual(chart.rows.map(r => r.width), [80, 100]);
  assert.equal(comparisonNotice(pair), '');
  for (const reason of [{ conflict: {} }, { conflictPeriod: 'previous' }, { direction: 'not-comparable' }]) {
    assert.equal(quarterlyAmounts({ ...pair, ...reason }), null);
    assert.ok(comparisonNotice({ ...pair, ...reason }));
  }
  assert.equal(quarterlyAmounts({ ...pair, amounts: undefined }), null);
  assert.equal(quarterlyAmounts({ ...pair, direction: 'insufficient' }), null);
  assert.equal(quarterlyAmounts({ ...pair, current: undefined }), null);
});

test('a zero base is not a percentage, a small change is not flat', () => {
  const zero = { amount: '0', period: '第 1 季度' };
  const chart = quarterlyAmounts({ ...pair, amounts: { ...amounts, previous: zero, delta: '100', percent: null } });
  assert.match(chart.change, /基期为零/);
  assert.doesNotMatch(chart.change, /%/);
  assert.deepEqual(chart.rows.map(r => r.width), [0, 100]);
  const tiny = quarterlyAmounts({ ...pair, amounts: {
    ...amounts, current: { ...amounts.current, amount: '79.9999' }, delta: '-0.0001', percent: '-0.000125',
  } });
  assert.equal(tiny.delta, '−0.0001 元');
  assert.match(tiny.change, /下降不足 0.01%/);
});

test('waterfall retains the exact source balance, changes one expense and handles zero crossing', () => {
  const original = structuredClone(breakdown);
  const chart = costSteps(breakdown, 1);
  assert.deepEqual(chart.rows.map(r => r.label), ['+84', '−53', '−38', '−7']);
  assert.equal(chart.limit, '31');
  assert.equal(chart.hypothetical, false);
  assert.equal(costSteps(breakdown, 1, '31').balance, '0');
  assert.equal(costSteps(breakdown, 0, '44.9999').balance, '1.0001');
  assert.equal(costSteps(breakdown, 0, '0').hypothetical, true);
  assert.deepEqual(breakdown, original);
  for (const value of ['0', '0.0001', '31', '38', '90']) {
    const trial = costSteps(breakdown, 1, value);
    for (const row of trial.rows) {
      assert.ok(row.left >= 0 && row.width >= 0 && row.left + row.width <= 100.00001);
    }
  }
});

test('ignore legacy, partial and inconsistent cost records, keep micro amounts exact', () => {
  for (const record of [undefined, {}, { ...breakdown, balance: '7' }, { ...breakdown, expenses: [] }])
    assert.equal(costSteps(record, 0), null);
  const sample = { ...breakdown, received: '999999999999.0001', balance: '0.0001',
    expenses: [{ name: '计算费', amount: '999999999999' }] };
  assert.equal(costSteps(sample, 0, '999999999999.0002').balance, '-0.0001');
  assert.equal(costSteps({ ...breakdown, received: '10', balance: '-81' }, 1).limit, null);
});
