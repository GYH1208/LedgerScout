import assert from 'node:assert/strict';
import test from 'node:test';
import { buildTrend } from '../src/equity-trend.mjs';

const period = (start, end, value, basis = 'us-gaap:NetIncomeLoss', changes = {}) => ({
  start, end,
  metrics: {
    netIncome: { value, basis, sources: [], ...changes },
    netMargin: { value, basis: basis && basis + '/us-gaap:Revenues', sources: [], ...changes },
  },
});
const first = period('2025-01-01', '2025-03-31', -10);
const second = period('2025-04-01', '2025-06-30', 0, undefined, { qoq: { value: 10, baseEnd: first.end } });
const third = period('2025-07-01', '2025-09-30', 30, undefined, { qoq: { value: 30, baseEnd: second.end } });

test('amounts share a true zero, preserve the original table order and distinguish zero from a missing value', () => {
  const missing = period('2025-10-01', '2025-12-31', null, '', { reason: '缺少同期间输入' });
  const history = [missing, third, second, first];
  const { points, zero, selected } = buildTrend(history, 'netIncome', 'quarterly');
  assert.equal(history[0], missing);
  assert.deepEqual(points.map(p => p.end), [first.end, second.end, third.end, missing.end]);
  assert.equal(zero, 75);
  assert.deepEqual(points.map(p => p.y), [100, zero, 0, null]);
  assert.equal(selected.end, missing.end);
  assert.equal(selected.cell.reason, '缺少同期间输入');
  assert.equal(points.some(p => p.connect), false);
});

test('one-sided ranges start at zero and empty or constant series never generate invalid coordinates', () => {
  assert.equal(buildTrend([first], 'netIncome', 'quarterly').zero, 0);
  assert.equal(buildTrend([third], 'netIncome', 'quarterly').zero, 100);
  const flat = buildTrend([second], 'netIncome', 'quarterly');
  assert.equal(flat.points[0].y, flat.zero);
  assert.ok(Number.isFinite(flat.zero));
  const empty = buildTrend([period(first.start, first.end, null), period(second.start, second.end, Infinity),
    period(third.start, third.end, 1, '')], 'netIncome', 'quarterly');
  assert.ok(empty.points.every(p => p.y === null && !p.otherBasis));
  assert.equal(buildTrend([], 'netMargin', 'annual').points.length, 0);
});

test('margin lines require adjacent periods, matching SEC concepts and a comparable base from the API', () => {
  const series = rows => buildTrend(rows, 'netMargin', 'quarterly').points;
  assert.deepEqual(series([third, second, first]).map(p => p.connect), [false, true, true]);
  const gap = series([third, first]);
  assert.equal(gap[1].gap, true);
  assert.equal(gap[1].connect, false);
  const invalid = [
    period(second.start, second.end, null),
    period(second.start, second.end, 2, undefined, { qoq: { value: null, baseEnd: first.end } }),
    period(second.start, second.end, 2, undefined, { qoq: { value: 12, baseEnd: '2024-12-31' } }),
    period('2025-04-02', second.end, 2, undefined, { qoq: { value: 12, baseEnd: first.end } }),
  ];
  for (const row of invalid) assert.equal(series([row, first])[1].connect, false);
  assert.deepEqual(series([third, invalid[0], first]).map(p => p.connect), [false, false, false]);
});

test('another SEC basis stays selectable without contributing to the current scale or connecting the series', () => {
  const other = period(second.start, second.end, 500, 'us-gaap:ProfitLoss', { qoq: { value: 510, baseEnd: first.end } });
  const history = [third, other, first];
  const latest = buildTrend(history, 'netMargin', 'quarterly');
  assert.deepEqual(latest.points.map(p => p.y), [100, null, 0]);
  assert.equal(latest.points[1].otherBasis, true);
  assert.equal(latest.points.some(p => p.connect), false);
  const selected = buildTrend(history, 'netMargin', 'quarterly', second.end);
  assert.equal(selected.basisEnd, second.end);
  assert.deepEqual(selected.points.map(p => p.y), [null, 0, null]);
  assert.equal(selected.selected.cell, other.metrics.netMargin);
});

test('annual margins use the supplied year-on-year base and never span missing years', () => {
  const a = period('2023-01-01', '2023-12-31', -2);
  const b = period('2024-01-01', '2024-12-31', -2, undefined, { yoy: { value: 0, baseEnd: a.end } });
  const c = period('2026-01-01', '2026-12-31', 5, undefined, { yoy: { value: 7, baseEnd: b.end } });
  const { points } = buildTrend([c, b, a], 'netMargin', 'annual');
  assert.deepEqual(points.map(p => p.connect), [false, true, false]);
  assert.equal(points[2].gap, true);
});
