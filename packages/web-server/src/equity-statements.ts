import type { Passage } from './equity-passages.js';

const scales: Record<string, number> = {
  千: 1e3,
  万: 1e4,
  百万: 1e6,
  千万: 1e7,
  亿: 1e8,
  十亿: 1e9,
  万亿: 1e12,
};
export function amountScale(unit: string) {
  if (/^(?:billions?|bn|b)$/i.test(unit)) return 1e9;
  if (/^(?:millions?|m)$/i.test(unit)) return 1e6;
  if (/^(?:thousands?|k)$/i.test(unit)) return 1e3;
  return scales[unit] ?? 1;
}

// Match the longer names first. "Other income" and "其他收入" are not revenue.
const names = {
  other:
    /其他(?:收支|收入|收益|损益)|非(?:经营|营业)(?:损益|收入|利润)|营业外收[支入]|other income|non[- ]operating income|oi&e/i,
  operating: /(?:经营|营业|运营)(?:利润|亏损)|income from operations|operating (?:income|profit|loss)/i,
  operatingExpense: /(?:经营|营业|运营)费用|operating expenses?/i,
  incomeTax: /所得税(?!(?:费用)?率)(?:费用)?|income tax expense/i,
  net: /净利(?:润)?(?!润?率)|净收益|净亏损|net (?:income|earnings|loss)/i,
  revenue: /营收|(?:营业|销售)?收入|销售额|revenues?|net sales/i,
  margin: /毛利率|gross (?:margin|profit) (?:percentage|rate)/i,
  gross: /毛利额?|gross (?:margin|profit)/i,
};
export type Metric = keyof typeof names;
export const metricNames = new RegExp(
  Object.values(names)
    .map((r) => r.source)
    .join('|'),
  'gi',
);
export function metricOf(text: string) {
  const first = text.match(metricNames)?.[0];
  if (first) return (Object.keys(names) as Metric[]).find((key) => names[key].test(first));
}

export function marginBusiness(text: string) {
  const label = /(products|services|产品|服务)\s*(?:分部|业务)?的?\s*(?:毛利|gross (?:margin|profit))/i.exec(
    text,
  )?.[1];
  if (label) return /产品|products/i.test(label) ? 'products' : 'services';
}

// Only the whole row label can identify a line item. In particular "cost of
// revenues" must not populate "revenue", nor can an EPS row populate net income.
function rowMetric(label: string) {
  const normalized = label
    .replace(/^total /, '')
    .replace(/ \((?:loss|expense)\)/g, '')
    .replace(/, net$/, '')
    .replace(/:$/, '');
  if (normalized.match(metricNames)?.[0] === normalized) return metricOf(normalized);
}

export type Cell = {
  passage: Passage;
  line: number;
  column: number;
  metric: Metric;
  scope: string;
  year?: number;
  month?: number;
  day?: number;
  duration?: number;
  current: boolean;
  unit: number | 'percent';
  value: number;
};

export const months =
  'january february march april may june july august september october november december'.split(' ');
export const durations: Record<string, number> = { three: 3, six: 6, nine: 9, twelve: 12 };
const cell = /^\$?\s*(\(?-?\d[\d,]*(?:\.\d+)?\)?)(%)?$/;
const unitHeader = /\bin (millions|billions|thousands)\b/i;

// Dates may occupy the whole header cell instead of sharing a month/day
// line above separate year labels.
function columnDate(line: string) {
  const m = /^(?:([a-z]+)\s+(\d{1,2}),?\s+)?(20\d\d)$/i.exec(line);
  if (!m) return;
  const month = m[1] ? months.indexOf(m[1].toLowerCase()) + 1 : undefined;
  if (month === 0) return;
  return { year: Number(m[3]), month, day: m[2] ? Number(m[2]) : undefined };
}

/** Extract the cells of a cited table, retaining their source row and column.
 * A following six-/nine-month column must never become a single-quarter value.
 * Year columns in SEC tables may run in either order. */
export function statementCells(p: Passage): Cell[] {
  const lines = p.text
    .replace(/(\d)\s*\n\s*%/g, '$1%')
    .split('\n')
    .map((s) => s.trim())
    .filter((s) => s && s !== '$');
  const labels = lines.map(columnDate);
  const yearStart = labels.findIndex((label, i) => label && labels[i + 1]);
  const dates: NonNullable<ReturnType<typeof columnDate>>[] = [];
  for (let i = yearStart; i >= 0 && labels[i]; i++) dates.push(labels[i]!);
  const header = lines
    .slice(0, yearStart < 0 ? 3 : yearStart)
    .join(' ')
    .toLowerCase();
  const scale = unitHeader.exec(header)?.[1];
  if (!scale && !/gross (?:margin|profit)/i.test(header)) return [];
  const periods = [...header.matchAll(/(three|six|nine|twelve) months? ended/g)].map((m) => durations[m[1]!]);
  const month = months.findIndex((m) => header.includes(m + ' ')) + 1;
  const date = month ? new RegExp(months[month - 1] + ' (\\d{1,2})\\b').exec(header) : null;
  const columns = dates.length / Math.max(1, periods.length);
  if (!Number.isInteger(columns)) return [];
  const ends = dates.map(({ year, month, day }) => year * 10000 + (month ?? 0) * 100 + (day ?? 0));
  const latest = ends.map((end, i) => {
    const start = Math.floor(i / columns) * columns;
    return end === Math.max(...ends.slice(start, start + columns));
  });
  const result: Cell[] = [];
  let section: Metric | undefined;
  if (/segment operating (?:income|profit|loss)/.test(header)) section = 'operating';
  for (let i = Math.max(0, yearStart + dates.length); i < lines.length; i++) {
    const label = lines[i]!.toLowerCase().replace(/\s*\((?:dollars )?in \w+\):?$/, '');
    if (cell.test(label) || !/^[a-z]/.test(label)) continue;
    const named = rowMetric(label);
    if (label.endsWith(':')) {
      section = named;
      continue;
    }
    // A subtotal or a new statement line closes the preceding breakdown.
    // Subsequent expense rows must not acquire a revenue label.
    if (named || /^total\b/.test(label)) section = undefined;
    const metric = named ?? section;
    if (!metric) continue;
    const scope = named ? '' : label;
    for (let column = 0; i + 1 + column < lines.length; column++) {
      const value = cell.exec(lines[i + 1 + column]!);
      if (!value || (dates.length && column >= dates.length)) break;
      const percent = value[2] || metric === 'margin';
      if (!percent && !scale) continue;
      const group = columns ? Math.floor(column / columns) : 0;
      const period = dates[column];
      const year = period?.year;
      const duration = periods[group] ?? (year && !periods.length ? 12 : undefined);
      result.push({
        passage: p,
        line: i,
        column,
        metric: percent && metric === 'gross' ? 'margin' : metric,
        scope,
        year,
        month: period?.month ?? (month || undefined),
        day: period?.day ?? (date ? Number(date[1]) : undefined),
        duration,
        current: latest[column] ?? true,
        unit: percent ? 'percent' : amountScale(scale!),
        value: Number(value[1]!.replaceAll(',', '').replace('(', '-').replace(')', '')),
      });
    }
  }
  return result;
}
