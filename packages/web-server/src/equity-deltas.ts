import type { Passage } from './equity-passages.js';
import {
  amountScale,
  metricNames,
  metricOf,
  statementCells,
  type Cell,
  type Metric,
} from './equity-statements.js';

type Relation = '环比' | '同比';
type Pair = { base: Cell; current: Cell; relation: Relation };
type Part = { text: string; metric?: Metric; relation?: Relation; scale?: number };
export type Quantity = {
  display: string;
  unit?: number | 'percent' | 'points' | 'basisPoints';
  before: string;
};

const numbers =
  /(?:(\$|\bUSD)\s*)?([（(]\d[\d,]*(?:\.\d+)?[）)]|[+-]?\d+(?:,\d{3})*(?:\.\d+)?)\s*(个?\s*(?:百分点|基点)|percentage points?|pp\b|bps?\b|[%％]|USD\b|(?:万亿|十亿|百万|千万|亿|万|千)?美[元金]|万亿|十亿|百万|千万|亿|万|千|billions?|millions?|thousands?|bn\b|[mbk]\b)?/gi;
const change =
  /(?:增长|增加|上升|提高|减少|下降|降低|下滑|回落|变[动化][额量]?|增幅|降幅|差额|相差)(?:了|为|约|为约|约为)?\s*$/;
const decrease = /减少|下降|降低|下滑|降至|降到|回落|下跌|走低|降幅/;
const trend = new RegExp(
  '增长|增加|增幅|上升|提高|提升|上涨|升至|增至|升到|改善|回升|走高|持平|不变|' + decrease.source,
  'g',
);
const gap = /无法|不足|未能|不能|未披露|缺少|不代表|尚无|是否/;
const periodHint =
  /(?:20\d\d\s*年\s*)?(?:第?[一二三四1-4]季(?:度)?|Q[1-4]|[本上当]季|\d{1,2}\s*月(?:\s*\d{1,2}\s*日)?)|20\d\d\s*年/i;
const periodLabels = (text: string) => text.match(new RegExp(periodHint.source, 'gi')) ?? [];
const durationHint = /(?:前[六九69]个?月|[三六九369]个月)(?:累计)?|前三季|上半年/;
const isPoints = (q: Quantity) => q.unit === 'points' || q.unit === 'basisPoints';

export function rounded(value: number, display: string) {
  const decimals = display.split('.')[1]?.length ?? 0;
  return Number.isFinite(value) && Math.abs(value - Number(display)) < 0.5 * 10 ** -decimals + 1e-9;
}

function quantities(part: Part) {
  const result: Quantity[] = [];
  let last = 0;
  for (const m of part.text.matchAll(numbers)) {
    const before = part.text.slice(last, m.index);
    const suffix = m[3]?.trim();
    if (!m[1] && !suffix) {
      // A bare amount must be attached to a financial assertion. Dates, forms,
      // references and digits in product names are not amounts.
      const after = part.text.slice(m.index + m[0].length);
      if (!part.metric || /^(?:年|月|日|季|个|家|倍|次|[- ]?[a-z])/i.test(after)) continue;
      const label = before.match(metricNames)?.at(-1);
      if (
        !/(?:为|是|达|至|到|约|从|由|同期|季度?|20\d\d年|的|正|负|[→，,：:])\s*$/.test(before) &&
        !change.test(before) &&
        !(label && before.trim().endsWith(label))
      )
        continue;
    }
    const loss = /(?:亏损|损失|负(?:数|值|的)?|亏)(?:为|了|约|达|至|合计|为约|约为)?\s*$/.test(before);
    let display = m[2]!.replaceAll(',', '').replace(/^[（(](.+)[）)]$/, '-$1');
    if (loss && !display.startsWith('-')) display = '-' + display;
    // Only a bare number may inherit its scale from the statement. A currency
    // symbol alone is denominated in dollars, unless the claim declares a unit.
    let unit: Quantity['unit'] = part.scale ?? (m[1] ? 1 : undefined);
    if (suffix) {
      if (/基点|bps?/i.test(suffix)) unit = 'basisPoints';
      else if (/百分点|percentage points?|pp/i.test(suffix)) unit = 'points';
      else if (/[%％]/.test(suffix)) unit = 'percent';
      else unit = amountScale(suffix.replace(/美[元金]$/, ''));
    }
    result.push({ before, display, unit });
    last = m.index + m[0].length;
  }
  // "2026 与 2025 年分别为 X、Y" labels each number by column order.
  const ordered = /(20\d\d年)与(20\d\d年).*?(?:分别|依次)/.exec(result[0]?.before ?? '');
  if (ordered && result.length >= 2) {
    result[0]!.before = result[0]!.before.replace('与' + ordered[2]!, '');
    result[1]!.before = ordered[2]! + result[1]!.before;
  }
  const duration = durationHint.exec(result[0]?.before ?? '')?.[0];
  if (duration)
    for (const q of result.slice(1)) {
      if (!durationHint.test(q.before)) q.before = duration + q.before;
    }
  return result;
}

function relationOf(text: string): Relation | undefined {
  if (/环比|较上(?:一|个)?季|比上(?:一|个)?季/.test(text)) return '环比';
  if (/同比|(?:上年|去年|20\d\d\s*年)\s*同期/.test(text)) return '同比';
}

// Uncertainty about the cause of a decline still asserts the decline itself.
function trendStatement(fragment: string) {
  if (!gap.test(fragment)) return fragment;
  const premise = fragment.split(/的(?:具体)?(?:原因|构成|归因|驱动因素)/)[0]!;
  return gap.test(premise) ? '' : premise;
}

function* fragments(sentence: string) {
  for (const clause of sentence.split(/(?<=，)|(?<=,)(?!\d{3}(?!\d))/)) {
    let start = 0;
    for (const m of [...clause.matchAll(metricNames)].slice(1)) {
      if (!/\d/.test(clause.slice(start, m.index))) continue;
      // A translated label in parentheses or quotes still names the same row.
      if (
        metricOf(m[0]) === metricOf(clause.slice(start, m.index)) &&
        /[（(「“]\s*$/.test(clause.slice(0, m.index))
      )
        continue;
      yield clause.slice(start, m.index);
      start = m.index;
    }
    yield clause.slice(start);
  }
}

export const filingDates = /filed\s+(20\d\d-\d\d-\d\d)|(20\d\d-\d\d-\d\d)\s*(?:提交|报送)/gi;

/** Canonicalize dates and unit annotations only for the numeric audit. Keep
 * filing metadata out of the accounting period, and keep a parenthesized
 * negative amount distinct from a unit or year printed after a value. */
function normalizeLabels(text: string) {
  return text
    .replace(/q_[\w-]+|\b10-[KQ]\b/gi, '')
    .replace(filingDates, '')
    .replace(/20\d\d-\d\d-\d\d\s*披露/g, '')
    .replace(/(20\d\d)-(\d\d)-(\d\d)/g, '$1年$2月$3日')
    .replace(/(\d)\s*[（(]\s*((?:万亿|十亿|百万|千万|亿|万|千)(?:美[元金])?|美[元金])\s*[）)]/g, '$1 $2')
    .replace(/([+-]?\d[\d,]*(?:\.\d+)?%?)\s*[（(](20\d\d)[）)]/g, '$2年 $1')
    .replace(/年\s*[（(](20\d\d)[）)]/g, '年$1年')
    .replace(/(20\d\d)\s*年?\s*[和与及、]\s*(20\d\d)\s*年/g, '$1年与$2年')
    .replace(/(表头[^。；]{0,10}?)(20\d\d)\s*[、和与]\s*(20\d\d)/g, '$1$2年与$3年');
}

/** Keep the operands and following difference together, but start a new check
 * when the speaker changes the line item or switches from YoY to QoQ. */
function* parts(text: string): Generator<Part> {
  for (const sentence of normalizeLabels(text).split(/[。；;!！?？\n]/)) {
    const declared = /(?:以|单位[为是：:]?)\s*(万亿|十亿|百万|千万|亿|万|千)?(?:美[元金]|(?=[）)。，；]))/.exec(
      sentence,
    );
    const scale = declared ? amountScale(declared[1] ?? '') : undefined;
    let part: Part = { text: '', scale };
    for (const fragment of fragments(sentence)) {
      const metric = metricOf(fragment);
      const relation = relationOf(trendStatement(fragment));
      if (part.metric && (metric || (relation && part.relation && relation !== part.relation))) {
        yield part;
        const prefix = part.text.slice(0, part.text.search(metricNames));
        const period = periodHint.test(fragment) ? '' : periodLabels(prefix).join(' ');
        const duration = durationHint.test(fragment) ? '' : (durationHint.exec(prefix)?.[0] ?? '');
        part = {
          text: period + duration,
          scale,
          metric: metric ?? part.metric,
          relation: relation ?? part.relation,
        };
      }
      part.text += fragment;
      part.metric ??= metric;
      part.relation ??= relation;
    }
    if (part.text) yield part;
  }
}

function scopedCells(cells: Cell[], { text, metric }: Part) {
  const matching = cells.filter((c) => c.metric === metric);
  const subrow = /(?:分项|列示|其中)\s*[「“]?(products|services|产品|服务)/i.exec(text)?.[1];
  const prefix = (subrow ?? text.slice(0, text.search(metricNames))).toLowerCase();
  const named = cells.find((c) => c.scope && prefix.includes(c.scope))?.scope;
  const scope =
    named ??
    (/服务|services/.test(prefix) ? 'services' : /产品|products/.test(prefix) ? 'products' : undefined);
  if (scope) return matching.filter((c) => c.scope === scope);
  if (matching.some((c) => !c.scope)) return matching.filter((c) => !c.scope);
  if (/[a-z]{2,}\s*$/.test(prefix)) return [];
  return new Set(matching.map((c) => c.scope)).size === 1 ? matching : [];
}

function inPeriod(c: Cell, label: string, standalone?: Cell[]) {
  const year = /(?:FY\s*)?(20\d\d)\s*(?:财?年|Q|$)/i.exec(label)?.[1];
  const date = /(\d{1,2})\s*月(?:\s*(\d{1,2})\s*日)?/.exec(label);
  if (date && (c.month !== Number(date[1]) || (date[2] && c.day !== Number(date[2])))) return false;
  const quarter = /第?([一二三四1-4])季|Q([1-4])/i.exec(label);
  const q = quarter?.[1] ?? quarter?.[2];
  if (year && c.year !== Number(year)) return false;
  if (standalone && !year) {
    if (c.current === /(?:上年|去年|上财年)/.test(label)) return false;
    if (/(?:本|当|最新|上(?:一|个)?)季/.test(label)) {
      const end = (row: Cell) => (row.year ?? 0) * 12 + (row.month ?? 0);
      const previous = /上(?:一|个)?季/.test(label);
      if (end(c) !== Math.max(...standalone.map(end)) - (previous ? 3 : 0)) return false;
    }
  }
  if (q && (!c.month || Math.ceil(c.month / 3) !== (Number(q) || '一二三四'.indexOf(q) + 1))) return false;
  if (/前[九9]个?月|前三季/.test(label)) return c.duration === 9;
  if (/前[六6]个?月|上半年|前两季/.test(label)) return c.duration === 6;
  if (/累计/.test(label)) return c.duration === 6 || c.duration === 9;
  if (/全年|年度/.test(label)) return c.duration === 12;
  if (q || /单季|[三3]个月/.test(label)) return c.duration === 3;
  return c.duration !== 6 && c.duration !== 9;
}

function matches(q: Quantity, value: number, unit: Cell['unit']) {
  if (unit === 'percent') return q.unit === 'percent' && rounded(value, q.display);
  if (!q.unit) return rounded(value, q.display);
  return typeof q.unit === 'number' && rounded((value * unit) / q.unit, q.display);
}

function* comparisons(cells: Cell[]): Generator<Pair> {
  for (const current of cells) {
    if (!current.current || !current.year) continue;
    for (const base of cells) {
      if (!base.year || current.unit !== base.unit || current.duration !== base.duration) continue;
      if (base.passage === current.passage && base.line === current.line && current.year - base.year === 1)
        yield { current, base, relation: '同比' };
      if (
        base.passage.queryId !== current.passage.queryId &&
        base.current &&
        current.duration === 3 &&
        current.month &&
        base.month &&
        12 * (current.year - base.year) + current.month - base.month === 3
      )
        yield { current, base, relation: '环比' };
    }
  }
}

function correctDirection(text: string, delta: number) {
  for (const fragment of text.split(/[，,]/).map(trendStatement)) {
    if (/(?:未|没有)(?:出现|发生)?大幅/.test(fragment)) continue;
    for (const m of fragment.matchAll(trend)) {
      const sign = decrease.test(m[0]) ? -1 : /持平|不变/.test(m[0]) ? 0 : 1;
      const negated = /(?:未|没有)(?:出现|发生)?$/.test(fragment.slice(0, m.index));
      if ((Math.sign(delta) === sign) === negated) return false;
    }
  }
  return true;
}

function coversPeriods(a: Cell, b: Cell, dates: string[]) {
  return [
    [a, b],
    [b, a],
  ].some((order) => dates.every((label, index) => order[index] && inPeriod(order[index]!, label)));
}

function supportsEndpoints(
  { base, current }: Pair,
  text: string,
  endpoints: Quantity[],
  differences: Quantity[],
) {
  if (!endpoints.length) {
    const [result, prior] = text.split(/较|相比于/);
    return differences.every(isPoints) && inPeriod(current, result!) && (!prior || inPeriod(base, prior));
  }
  const first = endpoints[0]!.before;
  if (endpoints.length === 1 && /均(?:列|报)?为|均是|都为/.test(first)) {
    // One shared amount may describe two equal cells. Both dates still have to match.
    if (current.value !== base.value || !matches(endpoints[0]!, base.value, base.unit)) return false;
    return coversPeriods(base, current, periodLabels(first));
  }
  if (endpoints.length === 1 && differences.length) return false;
  // In "Q3 income fell from Q2 X to Y", Q3 describes the result, not X.
  const from = first.search(/从|由/);
  if (from >= 0 && !inPeriod(current, first.slice(0, from))) return false;
  const currentFirst =
    endpoints.length === 1 ||
    (from < 0 &&
      (/较|对|上年|去年|上季/.test(endpoints[1]?.before ?? '') ||
        (periodHint.test(first) && inPeriod(current, first) && !inPeriod(base, first))));
  const order = currentFirst ? [current, base] : [base, current];
  // "This quarter X, compared with last quarter Y, changed to X" repeats
  // the result. Validate the repeat against the same cell as the first X.
  if (currentFirst && /变为|转为|至|到/.test(endpoints[2]?.before ?? '')) order.push(current);
  return endpoints.every((q, i) => {
    const row = order[i];
    return (
      row && inPeriod(row, i === 0 ? q.before.slice(from + 1) : q.before) && matches(q, row.value, row.unit)
    );
  });
}

function supportsComparison(pair: Pair, part: Part, values: Quantity[]) {
  const { base, current, relation } = pair;
  if (part.relation && relation !== part.relation) return false;
  const delta = current.value - base.value;
  if (!correctDirection(part.text, delta)) return false;
  const isChange = (q: Quantity) =>
    change.test(q.before) || isPoints(q) || (q.unit === 'percent' && current.unit !== 'percent');
  const endpoints = values.filter((q) => !isChange(q));
  const differences = values.filter(isChange);
  if (!supportsEndpoints(pair, part.text, endpoints, differences)) return false;
  return differences.every((q) => {
    const value = /变动|变化/.test(q.before) || q.display.startsWith('-') ? delta : Math.abs(delta);
    if (isPoints(q))
      return current.unit === 'percent' && rounded(value * (q.unit === 'basisPoints' ? 100 : 1), q.display);
    if (q.unit === 'percent') return base.value > 0 && rounded((value / base.value) * 100, q.display);
    return current.unit !== 'percent' && matches(q, value, current.unit);
  });
}

export function* financialParts(text: string, cells: Cell[]) {
  let previousRates: Cell[] = [];
  for (const part of parts(text)) {
    const values = quantities(part);
    const followUp = !part.metric && values.length && values.every(isPoints);
    const rows = followUp ? previousRates : scopedCells(cells, part);
    if (values.length && !followUp) previousRates = rows.filter((c) => c.unit === 'percent');
    yield { part, values, rows };
  }
}

export function unsupportedNumbers(
  text: string,
  quoted: Passage[],
  reported: (q: Quantity, metric?: Metric) => boolean,
) {
  const cells = quoted.flatMap(statementCells);
  for (const { part, values, rows } of financialParts(text, cells)) {
    if (!part.metric && /(?:报告期|期间|报表).*分别截至/.test(part.text)) {
      const dates = periodLabels(part.text);
      const periods = cells.filter((c) => c.current && c.duration === 3);
      if (
        dates.length === 2 &&
        periods.length &&
        !periods.some((a) =>
          periods.some((b) => a.passage.queryId !== b.passage.queryId && coversPeriods(a, b, dates)),
        )
      )
        return '所列日期与两份单季报表的报告期不符。';
    }
    const heading = /表头[^。；]{0,10}?(20\d\d)年与(20\d\d)年/.exec(part.text);
    if (
      heading &&
      rows.length &&
      !rows.some(
        (first) =>
          first.column === 0 &&
          first.year === Number(heading[1]) &&
          rows.some(
            (next) =>
              next.passage === first.passage &&
              next.line === first.line &&
              next.column === 1 &&
              next.year === Number(heading[2]),
          ),
      )
    )
      return '所列年度次序与所引报表的列标题不符。';
    if (rows.length && values.length && /人民币|日元|欧元|港元|\b(?:EUR|CNY|JPY|HKD)\b/i.test(part.text))
      return '金额币种与所引报表不符。';
    const directional = part.text.split(/[，,]/).some((s) => trendStatement(s).search(trend) >= 0);
    const compare =
      values.some((q) => isPoints(q) || change.test(q.before)) ||
      (values.length > 1 && /从|由|对(?!应)|较|(?<!截)至|转为|变为|→/.test(values[1]!.before)) ||
      directional;
    if (part.metric && part.relation && compare && !rows.length && cells.length)
      return '所引报表缺少核对该科目两期变化所需的同口径记录。';
    if (!rows.length && (values.length || compare) && cells.some((c) => c.metric === part.metric))
      return '所引报表缺少该业务范围下的对应科目。';
    if (compare && rows.length) {
      const pairs = [...comparisons(rows)];
      if (
        !part.relation &&
        !values.length &&
        /未|没有|的(?:具体)?原因/.test(part.text) &&
        pairs.some((p) => p.relation === '环比')
      )
        part.relation = '环比';
      if (!pairs.some((pair) => supportsComparison(pair, part, values)))
        return '所引报表无法核对同一科目的两期数值、变化方向或差额。';
      continue;
    }
    for (const q of values) {
      const supported = rows.length
        ? rows.some((row) => inPeriod(row, q.before || part.text, rows) && matches(q, row.value, row.unit))
        : reported(q, part.metric);
      if (!supported)
        return q.unit === 'percent' || isPoints(q)
          ? '所引片段无法核对该科目的百分比或百分点。'
          : '所引片段无法核对该科目、期间或单位下的金额。';
    }
  }
}

export { scopedCells, matches as matchesCell, inPeriod as matchesPeriod, change as amountChangePrefix };
