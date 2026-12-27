import { isFiscalYear, specialIndustry, validDate } from './financials.js';
import { deriveMetrics, MAX_QUARTER_AGE_DAYS } from './metrics.js';
import { currentNewYorkDate, TWELVE_STOCK_PRICE_SOURCE } from './twelve-data.js';
import type { CompanySnapshot, FinancialPoint } from './types.js';

const DAY = 86_400_000;
const days = (a: string, b: string) => (Date.parse(a) - Date.parse(b)) / DAY;
export function isFreshEquityData(date: string, now = new Date().toISOString()) {
  const age = days(now, date);
  return age >= 0 && age < 1;
}
const numeric = (value: number) => Number.isFinite(value) ? value : null;
const fields = ['revenue', 'netIncome', 'netMargin', 'operatingCashFlow', 'capex', 'freeCashFlow'] as const;
type Field = typeof fields[number];
type Frequency = 'annual' | 'quarterly';
type Change = { value: number | null; reason?: string; baseEnd?: string };
type Cell = {
  value: number | null; basis: string; sources: string[]; reason?: string;
  yoy?: Change; qoq?: Change;
};
type Period = { start: string; end: string; filed: string; metrics: Record<Field, Cell> };
type Input = { symbol: string; snapshot?: CompanySnapshot; snapshotId?: string };
export type MarketCap = { value: number; fetchedAt: string; sourceId: string };

function unsupported(company: CompanySnapshot) {
  const s = company.security;
  if (s.kind !== 'common-stock' || s.country !== 'US' || s.currency !== 'USD') return '仅支持美元计价的美国普通股';
  if (!s.industry?.trim()) return '行业分类未核验';
  if (company.financials.industryExclusion || specialIndustry(s.industry)) return '特殊行业不适用普通公司指标';
}

const missing = (reason: string): Cell => ({ value: null, basis: '', sources: [], reason });
function metricsForPeriod(points: FinancialPoint[]): Period['metrics'] {
  const read = (metric: string) => {
    const matches = points.filter(p => p.metric === metric);
    const p = matches[0];
    if (matches.length !== 1 || !p || p.unit !== 'USD' || !Number.isFinite(p.value)) return missing('美元披露缺失或冲突');
    if (metric === 'capex' && p.value < 0) return missing('资本支出口径异常');
    const sources = p.derivedFrom ?? [];
    const basis = sources[0]?.split('|')[0];
    if (!basis?.startsWith('us-gaap:') || sources.some(ref => ref.split('|')[0] !== basis)) return missing('原始披露口径未核验');
    return { value: p.value, basis, sources };
  };
  const revenue = read('revenue'), netIncome = read('netIncome');
  const operatingCashFlow = read('operatingCashFlow'), capex = read('capex');
  const combine = (left: Cell, right: Cell, calculate: (a: number, b: number) => number): Cell => {
    if (left.value == null || right.value == null) return missing('缺少同期间输入');
    return { value: numeric(calculate(left.value, right.value)), basis: left.basis + '/' + right.basis, sources: [...left.sources, ...right.sources] };
  };
  const netMargin = revenue.value != null && revenue.value <= 0 ? missing('收入非正')
    : combine(netIncome, revenue, (income, sales) => income / sales * 100);
  const freeCashFlow = combine(operatingCashFlow, capex, (ocf, payments) => ocf - payments);
  return { revenue, netIncome, netMargin, operatingCashFlow, capex, freeCashFlow };
}

function change(field: Field, row: Period, base?: Period): Change {
  if (!base) return { value: null, reason: '缺少可比基期' };
  const current = row.metrics[field], prior = base.metrics[field];
  const baseEnd = base.end;
  if (prior.value == null || current.value == null || prior.basis !== current.basis)
    return { value: null, baseEnd, reason: '缺少同口径数据' };
  if (field === 'netMargin') return { value: numeric(current.value - prior.value), baseEnd };
  if (prior.value <= 0) return { value: null, baseEnd, reason: '基期非正，不计算增速' };
  return { value: numeric((current.value - prior.value) / prior.value * 100), baseEnd };
}

function history(company: CompanySnapshot, frequency: Frequency): Period[] {
  const quarterly = frequency === 'quarterly';
  const grouped = new Map<string, FinancialPoint[]>();
  const asOf = currentNewYorkDate(company.fetchedAt);
  for (const point of company.financials[frequency]) {
    if (!validDate(point.start) || !validDate(point.end) || !validDate(point.filed)
      || point.filed < point.end || point.filed > asOf || !fields.some(field => field === point.metric)) continue;
    const length = days(point.end, point.start) + 1;
    if (quarterly ? length < 70 || length > 110 : !isFiscalYear(point)) continue;
    const points = grouped.get(point.end) ?? [];
    points.push(point);
    grouped.set(point.end, points);
  }
  const rows: Period[] = [];
  for (const [end, points] of grouped) {
    const start = points[0]!.start!;
    const ambiguous = points.some(p => p.start !== start);
    const metrics = metricsForPeriod(points);
    if (ambiguous) for (const key of fields) metrics[key] = missing('同一截止日存在多个起始日');
    rows.push({ start, end, filed: points.map(p => p.filed).sort().at(-1)!, metrics });
  }
  rows.sort((a, b) => b.end.localeCompare(a.end));
  for (const row of rows) {
    const comparable = rows.filter(base => base.end < row.end
      && Math.abs(days(row.end, row.start) - days(base.end, base.start)) <= 7);
    const yoy = comparable.filter(base => Math.abs(days(row.end, base.end) - 365) <= 8);
    const qoq = comparable.find(base => days(row.start, base.end) === 1);
    for (const field of fields) {
      row.metrics[field].yoy = change(field, row, yoy.length === 1 ? yoy[0] : undefined);
      if (quarterly) row.metrics[field].qoq = change(field, row, qoq);
    }
  }
  return rows.slice(0, quarterly ? 8 : 3);
}

function periodGap(company: CompanySnapshot, row: Period | undefined, frequency: Frequency, now: string) {
  if (!isFreshEquityData(company.fetchedAt, now)) return '公司快照已超过 24 小时或获取时间无效';
  if (!row) return '缺少可用报告期';
  const today = currentNewYorkDate(now);
  if (days(today, row.end) > (frequency === 'quarterly' ? MAX_QUARTER_AGE_DAYS : 465)) return '最近报告期过早';
  const newer = company.filings.some(f => (frequency === 'annual' ? /^10-K/ : /^10-[KQ]/).test(f.form)
    && validDate(f.reportDate) && f.reportDate > row.end)
    || frequency === 'quarterly' && company.financials.quarterly.some(p => validDate(p.end) && p.end > row.end)
    || company.financials.annual.some(p => isFiscalYear(p) && validDate(p.end) && p.end > row.end);
  if (newer) return '有更新的定期报告未纳入';
}

function valuation(company: CompanySnapshot, quarters: Period[], now: string, cap?: MarketCap, assumption?: number) {
  // The profile has no market timestamp. Treat its direct USD marketCap as a scenario only.
  // Do not infer shares from its price or multiply them by a close from another data source.
  const latest = quarters[0];
  const gap = periodGap(company, latest, 'quarterly', assumption == null ? now : company.fetchedAt);
  const capGap = !cap || !Number.isFinite(cap.value) || cap.value <= 0 ? '未取得可核验的 FMP 美元总市值'
    : !isFreshEquityData(cap.fetchedAt, now) ? 'FMP 市值资料超过 24 小时或时间无效'
    : quarters.slice(0, 4).some(row => row.filed > currentNewYorkDate(cap.fetchedAt)) ? '市值资料早于财务披露' : undefined;
  const asOf = currentNewYorkDate(company.fetchedAt);
  const metrics = deriveMetrics(company.security, {
    ...company.financials,
    quarterly: company.financials.quarterly.filter(p => validDate(p.filed) && p.filed >= p.end && p.filed <= asOf),
  });
  function trailing(field: 'revenue' | 'freeCashFlow') {
    const metric = metrics[field + 'Ttm']!;
    const rows = quarters.slice(0, 4);
    const complete = rows.length === 4 && rows.every(row => row.metrics[field].value != null && row.metrics[field].basis === rows[0]!.metrics[field].basis)
      && metric.period === rows[3]!.start + '/' + rows[0]!.end && metric.value != null;
    return { value: complete ? metric.value : null, period: complete ? metric.period : null,
      sources: complete ? metric.sourceRefs : [], reason: complete ? undefined : '缺少最近连续四个同口径单季' };
  }
  const revenue = trailing('revenue'), fcf = trailing('freeCashFlow');
  const marketCap = assumption ?? cap?.value;
  const ratio = (input: typeof revenue, yieldMode = false) => {
    const reason = gap ?? (assumption == null ? capGap : undefined) ?? input.reason;
    if (reason || input.value == null || marketCap == null || !Number.isFinite(marketCap) || marketCap <= 0)
      return { value: null, reason: reason ?? '市值输入无效' };
    if (!yieldMode && input.value <= 0) return { value: null, reason: '分母非正' };
    const value = numeric(yieldMode ? input.value / marketCap * 100 : marketCap / input.value);
    return { value, reason: value == null ? '数值超出范围' : undefined };
  };
  const prices = company.prices;
  const close = prices?.symbol === company.security.symbol && prices.adjustment === 'split-adjusted'
    && prices.source === TWELVE_STOCK_PRICE_SOURCE ? prices.bars.at(-1) : undefined;
  const priceDate = validDate(close?.date) && close.close > 0 && Number.isFinite(close.close) ? close.date : undefined;
  return {
    cap, capGap, assumption, gap, revenue, fcf, ps: ratio(revenue), pFcf: ratio(fcf), fcfYield: ratio(fcf, true),
    priceDate, priceFetchedAt: prices?.fetchedAt,
    priceStale: !prices || !priceDate || !isFreshEquityData(prices.fetchedAt, now)
      || days(currentNewYorkDate(now), priceDate) > 4 || priceDate >= currentNewYorkDate(now),
    pe: { value: null, reason: '稀释 EPS 与价格的拆股和股本口径未核验' },
  };
}

/** Compare only the latest aligned period. Never fill a missing current metric with an older value. */
export function compareEquity(target: Input, peers: Input[], frequency: Frequency, now: string, cap?: MarketCap, assumption?: number) {
  const fetched = target.snapshot?.fetchedAt;
  const historical = fetched && days(now, fetched) >= 1 ? currentNewYorkDate(fetched) : undefined;
  function describe(input: Input) {
    const company = input.snapshot;
    const info = { symbol: input.symbol, snapshotId: input.snapshotId, industry: company?.security.industry, fetchedAt: company?.fetchedAt };
    if (!company || company.security.symbol !== input.symbol || !(days(now, company.fetchedAt) >= 0))
      return { ...info, rows: [], reason: '未取得有效公司快照' };
    const blocked = unsupported(company);
    const rows = blocked ? [] : history(company, frequency);
    // Old SEC statements may be compared as history only, within a single acquisition date.
    const mismatch = historical && (isFreshEquityData(company.fetchedAt, now) || currentNewYorkDate(company.fetchedAt) !== historical);
    return { ...info, rows, reason: blocked ?? (mismatch ? '与基准历史快照不同日或新旧不一致'
      : periodGap(company, rows[0], frequency, historical ? company.fetchedAt : now)) };
  }
  const primary = describe(target), current = primary.rows[0];
  const columns = [primary, ...peers.map(describe)].map((company, index) => {
    const row = company.rows[0];
    const { rows, ...info } = company;
    let reason = info.reason;
    if (index && !reason) {
      if (primary.reason || !current) reason = '基准公司没有可比报告期';
      else if (row && (Math.abs(days(row.end, current.end)) > 7 || Math.abs(days(row.start, current.start)) > 7
        || Math.abs(days(row.end, row.start) - days(current.end, current.start)) > 7)) reason = '财务期间未对齐';
    }
    const metrics = row && !reason ? { ...row.metrics } : undefined;
    if (index && metrics && current) for (const field of fields) {
      if (metrics[field].value != null && metrics[field].basis !== current.metrics[field].basis)
        metrics[field] = missing('与基准公司的披露口径不同或基准缺失');
    }
    return { ...info, reason, start: row?.start, end: row?.end, metrics };
  });
  const company = target.snapshot;
  const scenario = company && company.security.symbol === target.symbol && days(now, company.fetchedAt) >= 0 && !unsupported(company)
    ? valuation(company, frequency === 'quarterly' ? primary.rows : history(company, 'quarterly'), now, cap, assumption) : undefined;
  return { now, frequency, historical, columns, history: primary.rows, valuation: scenario };
}
