import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareEquity } from '../src/comparison.js';
import type { CompanySnapshot, FinancialPoint } from '../src/types.js';

const now = '2026-04-30T15:00:00Z';
const cap = { value: 1000, fetchedAt: '2026-04-30T12:00:00Z', sourceId: 'q_test' };
const point = (metric: string, value: number, start: string, end: string): FinancialPoint => ({
  metric, value, unit: 'USD', start, end, filed: '2026-04-28', accession: 'a', form: '10-Q',
  derivedFrom: ['us-gaap:' + metric + '|a|' + start + '/' + end + '|USD'],
});
function input(symbol = 'AAA') {
  const quarterly = ['2025-03-31', '2025-06-30', '2025-09-30', '2025-12-31', '2026-03-31'].flatMap((end, i) => {
    const start = ['2025-01-01', '2025-04-01', '2025-07-01', '2025-10-01', '2026-01-01'][i]!;
    return Object.entries({ revenue: i === 0 ? 80 : 100, netIncome: i === 0 ? 8 : 20, operatingCashFlow: 30, capex: 5 })
      .map(([metric, value]) => point(metric, value, start, end));
  });
  const annual = [point('revenue', 380, '2025-01-01', '2025-12-31'), point('revenue', 190, '2024-01-01', '2024-12-31')]
    .map(p => ({ ...p, form: '10-K', fiscalPeriod: 'FY' }));
  const snapshot: CompanySnapshot = {
    security: { symbol, cik: '0000000001', name: symbol, industry: 'Software', currency: 'USD', country: 'US', kind: 'common-stock', exchange: 'NYSE' },
    financials: { annual, quarterly, warnings: [] }, metrics: {}, sourceRefs: [], warnings: [], filings: [], fetchedAt: now,
  };
  return { symbol, snapshot };
}

test('computes TTM cap scenarios, quarterly comparisons and annual changes without EPS or inferred shares', () => {
  const primary = input(), peer = input('BBB');
  const result = compareEquity(primary, [peer], 'quarterly', now, cap);
  const v = result.valuation!;
  assert.equal(v.ps.value, 2.5);
  assert.equal(v.pFcf.value, 10);
  assert.equal(v.fcfYield.value, 10);
  assert.equal(v.pe.value, null);
  assert.equal(v.revenue.period, '2025-04-01/2026-03-31');
  assert.equal(v.fcf.sources.length, 8);
  assert.equal(result.columns[1]?.metrics?.revenue.yoy?.value, 25);
  assert.equal(result.columns[0]?.metrics?.netMargin.yoy?.value, 10);
  assert.equal(result.history[0]?.metrics.revenue.qoq?.value, 0);
  assert.equal(result.history[0]?.metrics.freeCashFlow.value, 25);
  const annual = compareEquity(primary, [], 'annual', now, cap);
  assert.equal(annual.history[0]?.metrics.revenue.yoy?.value, 100);
  assert.equal(annual.history[0]?.metrics.revenue.qoq, undefined);
  assert.equal(annual.valuation?.ps.value, v.ps.value);
});

test('missing and nonpositive inputs cannot become usable multiples or silently roll back one period', () => {
  const company = input();
  const facts = company.snapshot.financials;
  facts.quarterly = facts.quarterly.filter(p => !(p.end === '2026-03-31' && p.metric === 'revenue'));
  for (const p of facts.quarterly) if (p.metric === 'operatingCashFlow') p.value = 0;
  const result = compareEquity(company, [], 'quarterly', now, cap);
  assert.equal(result.valuation?.ps.value, null);
  assert.equal(result.valuation?.pFcf.value, null);
  assert.equal(result.valuation?.fcfYield.value, -2);
  assert.equal(result.history[0]?.metrics.freeCashFlow.qoq?.value, null);
  assert.equal(result.history[0]?.metrics.revenue.value, null);
  assert.equal(compareEquity(input(), [], 'quarterly', now).valuation?.ps.value, null);
  assert.equal(compareEquity(input(), [], 'quarterly', now, { ...cap, value: 0 }).valuation?.ps.value, null);
  assert.equal(compareEquity(input(), [], 'quarterly', now, { ...cap, fetchedAt: '2026-04-18T15:00:00Z' }).valuation?.ps.value, null);
});

test('excludes mismatched periods, SEC concepts, currencies and special industries while preserving unaffected cells', () => {
  const primary = input(), a = input('BBB'), b = input('CCC'), c = input('DDD');
  a.snapshot.financials.quarterly = a.snapshot.financials.quarterly.filter(p => p.end !== '2026-03-31');
  b.snapshot.security.industry = 'Banking';
  for (const p of c.snapshot.financials.quarterly) {
    if (p.metric === 'revenue') p.derivedFrom = ['us-gaap:DifferentRevenue'];
    if (p.metric === 'operatingCashFlow') p.unit = 'EUR';
  }
  const result = compareEquity(primary, [a, b, c], 'quarterly', now, cap);
  assert.equal(result.columns[1]?.metrics, undefined);
  assert.equal(result.columns[2]?.metrics, undefined);
  assert.equal(result.columns[3]?.metrics?.revenue.value, null);
  assert.equal(result.columns[3]?.metrics?.netMargin.value, null);
  assert.equal(result.columns[3]?.metrics?.freeCashFlow.value, null);
  assert.equal(result.columns[3]?.metrics?.netIncome.value, 20);
  assert.equal(compareEquity(b, [], 'quarterly', now, cap, 1000).valuation, undefined);
});

test('only compares old snapshots as same-day history and keeps an entered cap separate from live valuations', () => {
  const primary = input(), a = input('BBB'), b = input('CCC'), c = input('DDD');
  const later = '2026-06-01T15:00:00Z';
  b.snapshot.fetchedAt = '2026-05-01T14:00:00Z';
  c.snapshot.fetchedAt = later;
  const result = compareEquity(primary, [a, b, c], 'quarterly', later, cap);
  assert.equal(result.historical, '2026-04-30');
  assert.equal(result.columns[1]?.metrics?.netIncome.value, 20);
  assert.equal(result.columns[2]?.metrics, undefined);
  assert.equal(result.columns[3]?.metrics, undefined);
  assert.equal(result.valuation?.ps.value, null);
  assert.equal(compareEquity(c, [primary], 'quarterly', later, cap).columns[1]?.metrics, undefined);
  const trial = compareEquity(primary, [], 'quarterly', later, cap, 2000);
  assert.equal(trial.valuation?.ps.value, 5);
  assert.equal(trial.valuation?.assumption, 2000);
  assert.equal(trial.valuation?.cap?.value, 1000);
  assert.equal(compareEquity(c, [], 'quarterly', now, cap, 2000).valuation, undefined);
});

test('a newer report or a broken quarterly sequence blocks old TTM values and non-adjacent QoQ changes', () => {
  const company = input();
  const facts = company.snapshot.financials;
  facts.quarterly = facts.quarterly.filter(p => p.end !== '2025-12-31');
  const result = compareEquity(company, [], 'quarterly', now, cap);
  assert.equal(result.history[0]?.metrics.revenue.qoq?.value, null);
  assert.equal(result.valuation?.ps.value, null);
  const another = input();
  another.snapshot.filings.push({ accession: 'x', form: '10-Q', filed: '2026-04-30', reportDate: '2026-04-25', primaryDocument: 'x', url: '' });
  assert.equal(compareEquity(another, [], 'quarterly', now, cap).valuation?.ps.value, null);
});

test('source timestamp, SEC disclosure date and price metadata are evaluated independently', () => {
  const company = input();
  company.snapshot.prices = { symbol: 'AAA', adjustment: 'unknown', source: 'fmp:historical-price-eod/light',
    fetchedAt: now, bars: [{ date: '2026-04-29', close: 90 }] };
  const fresh = compareEquity(company, [], 'quarterly', now, cap).valuation!;
  assert.equal(fresh.priceDate, undefined);
  assert.equal(fresh.pe.value, null);
  assert.equal(fresh.ps.value, 2.5);
  const prior = { ...cap, fetchedAt: '2026-04-29T15:00:00Z' };
  assert.equal(compareEquity(company, [], 'quarterly', now, prior).valuation?.ps.value, null);
  const recentlyFiled = company.snapshot.financials.quarterly.at(-1)!;
  recentlyFiled.filed = '2026-04-30';
  const earlier = { ...cap, fetchedAt: '2026-04-29T18:00:00Z' };
  assert.match(compareEquity(company, [], 'quarterly', now, earlier).valuation!.capGap!, /早于财务披露/);
  recentlyFiled.filed = '2026-05-01';
  const result = compareEquity(company, [], 'quarterly', now, cap);
  assert.equal(result.valuation?.pFcf.value, null);
  assert.equal(result.valuation?.ps.value, 2.5);
});
