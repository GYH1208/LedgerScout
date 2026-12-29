import type { Passage } from './equity-passages.js';
import {
  amountScale,
  durations,
  marginBusiness,
  metricNames,
  metricOf,
  months,
  statementCells,
  type Cell,
  type Metric,
} from './equity-statements.js';

type Relation = '环比' | '同比';
export type Pair = { base: Cell; current: Cell; relation: Relation };
type Part = { text: string; metric?: Metric; relation?: Relation; scale?: number };
export type Quantity = {
  display: string;
  unit?: number | 'percent' | 'points' | 'basisPoints';
  before: string;
};

const numbers =
  /(?:(\$|\bUSD)\s*)?([（(]\d[\d,]*(?:\.\d+)?[）)]|[+-]?\d+(?:,\d{3})*(?:\.\d+)?)\s*(个?\s*(?:百分点|基点)|个点|percentage points?|basis points?|pct\b|pp\b|bps?\b|[%％]|USD\b|(?:万亿|十亿|百万|千万|亿|万|千)?美[元金]|万亿|十亿|百万|千万|亿|万|千|billions?|millions?|thousands?|bn\b|[mbk]\b)?/gi;
const change =
  /(?:增长|增加|上升|提高|减少|下降|降低|下滑|回落|变[动化][额量]?|增幅|降幅|差额|相差)(?:了|为|约|为约|约为)?\s*$/;
const decrease = /减少|下降|降低|下滑|降至|降到|回落|下跌|走低|降幅|收窄|缩小/;
const toProfit = /扭亏|亏(?:损)?转(?:为)?盈/;
const toLoss = /盈(?:利)?转(?:为)?亏/;
const lossLabel = /^(?:净亏损|营业亏损|经营亏损|(?:net|operating) loss)$/i;
const trend = new RegExp(
  [
    '增长|增加|增幅|上升|提高|提升|上涨|升至|增至|升到|改善|回升|走高|持平|不变|扩大',
    decrease.source,
    toProfit.source,
    toLoss.source,
  ].join('|'),
  'g',
);
const gap = /无法|不足|未能|不能|未披露|缺少|不代表|尚无|是否/;
const periodHint =
  /(?:20\d\d\s*年\s*)?(?:第?[一二三四1-4]季(?:度)?|Q[1-4]|(?:[本当]|(?:最新|上)[一个]?)季|\d{1,2}\s*月(?:\s*\d{1,2}\s*日)?)|20\d\d\s*年/i;
const periodLabels = (text: string) => text.match(new RegExp(periodHint.source, 'gi')) ?? [];
const durationHint = /(?:前[六九69]月|[三六九369]\s*个\s*月)(?:累计)?|前三季|上半年/;
const cumulativeDifference = /[九9]\s*个月累计[值数]?(?:较|比)[六6]\s*个月累计[值数]?(?:增加|减少)/;
const isPoints = (q: Quantity) => q.unit === 'points' || q.unit === 'basisPoints';

export function rounded(value: number, display: string) {
  const decimals = display.split('.')[1]?.length ?? 0;
  return Number.isFinite(value) && Math.abs(value - Number(display)) < 0.5 * 10 ** -decimals + 1e-9;
}

function quantities(part: Part) {
  const result: Quantity[] = [];
  const lossAmounts = lossLabel.test(part.text.match(metricNames)?.[0] ?? '');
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
        !/(?:为|是|达|至|到|约|从|由|同期|季度?|亏损|盈利|[三六九369]\s*个\s*月|20\d\d\s*年|的|正|负|[→，,：:])\s*$/.test(
          before,
        ) &&
        !/(?:前值|后值)\s*(?:[（(][^）)]{1,50}[）)])?\s*$/.test(before) &&
        !change.test(before) &&
        !(label && before.trim().endsWith(label))
      )
        continue;
    }
    const loss =
      /(?:亏损|损失|负(?:数|值|的)?|亏)(?:为|了|约|达|至|合计|为约|约为)?\s*$/.test(before) ||
      (lossAmounts && !change.test(before) && !/盈利|转盈/.test(before));
    let display = m[2]!.replaceAll(',', '').replace(/^[（(](.+)[）)]$/, '-$1');
    if (loss && !display.startsWith('-')) display = '-' + display;
    // Only a bare number may inherit its scale from the statement. A currency
    // symbol alone is denominated in dollars, unless the claim declares a unit.
    let unit: Quantity['unit'] = part.scale ?? (m[1] ? 1 : undefined);
    if (suffix) {
      if (/基点|basis points?|bps?/i.test(suffix)) unit = 'basisPoints';
      else if (/百分点|个点|percentage points?|pp|pct/i.test(suffix)) unit = 'points';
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
  // The costs and utilization driving a margin can move in the opposite
  // direction. Their verbs do not describe the margin itself.
  fragment = fragment.replace(
    /(?:成本|(?<!经营|营业|运营|所得税)费用|利用率|订阅量|\bcosts?|\bsubscription volume)\s*(?:[（(][a-z -]+[）)])?\s*(?:的|同比|环比)?(?:上升|下降|增加|减少|提高|降低|改善|上涨|下跌)/gi,
    '',
  );
  if (!gap.test(fragment)) return fragment;
  const premise = fragment.split(/的(?:具体)?(?:原因|构成|归因|驱动因素)/)[0]!;
  return gap.test(premise) ? '' : premise;
}

const listSeparator = /\s*(?:与|和|及|、|and)\s*/i;
const metricList = new RegExp(
  '(' + metricNames.source + ')' + listSeparator.source + '(' + metricNames.source + ')',
  'i',
);
const businessList = new RegExp(
  '(products|services|产品|服务)' +
    listSeparator.source +
    '(products|services|产品|服务)\\s*(' +
    metricNames.source +
    ')',
  'i',
);

/** Expand coordinated subjects before the ordinary one-row validation. */
function* clauses(sentence: string) {
  if (/毛利额/.test(sentence) && /毛利率/.test(sentence)) {
    // "金额增加但占比下降" restates the two distinct rows just named.
    sentence = sentence.replace(
      /([：:但而])\s*(金额|占比)(?=增加|减少|上升|下降)/g,
      (_, lead, label) => lead + (label === '金额' ? '毛利额' : '毛利率'),
    );
  }
  const names = new Set(sentence.match(metricNames));
  for (let clause of sentence.split(
    /(?<=，)|(?<=,)(?!\d{3}(?!\d))|(?<=[：:])(?=\s*(?:products|services|产品|服务|表中)\s*(?:毛利|gross))/i,
  )) {
    // In a contrast with a single named line item, a segment can precede
    // its shared predicate. Check its trend on the segment row as well.
    if (names.size === 1 && !metricOf(clause) && clause.search(trend) >= 0)
      clause = clause.replace(/(分部|业务|板块|部门)\s*(?=同比|环比)/, '$1' + [...names][0]);
    const list = businessList.exec(clause) ?? metricList.exec(clause);
    if (list) {
      const before = clause.slice(0, list.index);
      const after = clause.slice(list.index + list[0].length);
      const subjects = [list[1], list[2]].map((name) => before + name + ' ' + (list[3] ?? ''));
      const predicate = after.replace(/^\s*(?:同比|环比)?\s*/, '');
      if (/^(?:均|都|皆|同时)/.test(predicate) || predicate.search(trend) === 0) {
        for (const subject of subjects) yield subject + after;
        continue;
      }
      const ordered = /^(\s*(?:同比|环比)?\s*分别(?:为|是)?)(.+)$/.exec(after);
      if (ordered) {
        const amounts = ordered[2]!.split(listSeparator);
        if (amounts.length === 2 && amounts.every((s) => /\d/.test(s))) {
          for (const [i, subject] of subjects.entries()) yield subject + ordered[1] + amounts[i];
          continue;
        }
      }
    }
    yield clause;
  }
}

function* fragments(sentence: string) {
  for (const clause of clauses(sentence)) {
    let start = 0;
    const labels = [...clause.matchAll(metricNames)];
    // "即亏损 420（收入 25,150）" starts with a restatement of the previous row.
    const continuation = /^\s*(?:即\s*(?:亏损|盈利)|(?:上年|去年)同期为)\s*\d/.test(clause);
    for (const m of labels.slice(continuation ? 0 : 1)) {
      const prior = clause.slice(start, m.index);
      if (!/\d|[：:]\s*$/.test(prior) && prior.search(trend) < 0) continue;
      // A translated label in parentheses or quotes still names the same row.
      if (metricOf(m[0]) === metricOf(prior) && /[（(「“]\s*$/.test(clause.slice(0, m.index))) continue;
      // In a list or a parenthesized breakdown the next business name is
      // part of the next subject, even though it precedes that metric.
      const item = prior.search(/(?:、|[（(]\s*其中)[^，,、（）()\d]*$/);
      const boundary = item >= 0 ? start + item : m.index;
      yield clause.slice(start, boundary);
      start = boundary;
    }
    // Keep "即扭亏成立" with the assertion before it, not the past loss amount.
    const rest = clause.slice(start);
    const recap = /^即(?:扭亏|由亏转盈)(?:成立|为盈)?[：:]/.exec(rest);
    if (recap) yield recap[0];
    yield rest.slice(recap?.[0].length ?? 0);
  }
}

export const filingDates =
  /filed\s+(20\d\d-\d\d-\d\d)|(?:(20\d\d-\d\d-\d\d)|(20\d\d)\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日)\s*(?:提交|报送|申报)/gi;

const jointHeading = new RegExp(metricList.source + '(?=为[：:][^。；;]+[；;]\\s*\\2)', 'gi');

/** Bind explicit continuations before splitting a sentence into subjects. */
function linkContinuations(text: string) {
  return (
    text
      .replace(/[−－]\s*(?=\d)/g, '-')
      .replace(/＋\s*(?=\d)/g, '+')
      .replace(/q_[\w-]+|\b10-[KQ]\b/gi, '')
      .replace(filingDates, '')
      // The quoted English subscription row can stand alone before its values.
      .replace(/(?:其他|其它)\s*订阅/g, 'Other subscriptions ')
      .replace(/(?:订阅|\bsubscriptions?\b)(?=\s*(?:[本当]季|(?:上年|去年)同期|为|是|[$+\d-]))/gi, '$& 收入')
      // Keep an explicit continuation with its operands so that repeated
      // calculations must independently match the same pair, direction and unit.
      .replace(
        /[；;](?=\s*(?:(?:上年|去年)同期|该(?:约)?(?:增|降)(?:幅|加|长)?约?)\s*(?:为|是)?\s*[$（(+\d-])/g,
        '，',
      )
      .replace(/[；;](?=\s*(?:同比|环比)\s*[从由]\s*[$（(+\d-])/g, '，')
      .replace(/[，,]\s*(?=(?:上升|下降|增加|减少)\s*[）)])/g, ' ')
      // In a two-row heading the first list belongs to the first item when
      // the second list restates its label. Each list still needs its own unit.
      .replace(jointHeading, '$1')
      .replace(/约增(?=\s*\d)/g, '约增加')
      .replace(/约降(?=\s*\d)/g, '约下降')
      .replace(
        /[；;](\s*(?:表头|原表)?(?:标注|所列)?单位[为是：:]?\s*dollars in (?:millions|thousands|billions)\s*[，,]\s*即\s*)(?=[+-]\d)/gi,
        '，$1变动',
      )
  );
}

/** Canonicalize dates and unit annotations only for the numeric audit. Keep
 * filing metadata out of the accounting period, and keep a parenthesized
 * negative amount distinct from a unit or year printed after a value. */
function normalizeLabels(text: string) {
  return linkContinuations(text)
    .replace(
      /(three|six|nine|twelve) months? ended ([a-z]+) (\d{1,2}),?\s+(20\d\d)/gi,
      (full, duration, month, day, year) => {
        const index = months.indexOf(month.toLowerCase());
        return index < 0
          ? full
          : year + '年' + (index + 1) + '月' + day + '日止' + durations[duration.toLowerCase()] + '个月';
      },
    )
    .replace(/20\d\d-\d\d-\d\d\s*披露/g, '')
    .replace(/(20\d\d)-(\d\d)-(\d\d)/g, '$1年$2月$3日')
    .replace(/(\d)\s*[（(]\s*((?:万亿|十亿|百万|千万|亿|万|千)(?:美[元金])?|美[元金])\s*[）)]/g, '$1 $2')
    .replace(/([+-]?\d[\d,]*(?:\.\d+)?%?)\s*[（(](20\d\d)[）)]/g, '$2年 $1')
    .replace(/年\s*[（(](20\d\d)[）)]/g, '年$1年')
    .replace(/(20\d\d)\s*年?\s*[和与及、]\s*(20\d\d)\s*年/g, '$1年与$2年')
    .replace(/(表头[^。；]{0,20}?)(20\d\d)\s*[、和与]\s*(20\d\d)(?!\d|\s*年)/g, '$1$2年与$3年');
}

export function hasExplicitPeriod(text: string) {
  const normalized = normalizeLabels(text);
  return (
    periodHint.test(normalized) || durationHint.test(normalized) || /单季|累计|全年|年度/.test(normalized)
  );
}

/** Keep the operands and following difference together, but start a new check
 * when the speaker changes the line item or switches from YoY to QoQ. */
function* parts(text: string): Generator<Part> {
  for (const sentence of normalizeLabels(text).split(/[。；;!！?？\n]/)) {
    const declared =
      /(?:以|单位[为是：:]?)\s*(万亿|十亿|百万|千万|亿|万|千)?(?:美[元金]|(?=[）)。，；]))/.exec(sentence);
    const unit = /单位[为是：:]?\s*dollars in (millions|thousands|billions)\b/i.exec(sentence)?.[1];
    const scale = declared || unit ? amountScale(unit ?? declared?.[1] ?? '') : undefined;
    let part: Part = { text: '', scale };
    for (let fragment of fragments(sentence)) {
      // Named subrows can inherit a preceding heading ("毛利额…，Products 为…").
      if (part.metric === 'gross' || part.metric === 'margin')
        fragment = fragment.replace(
          /^(\s*(?:products|services|产品|服务)\s*)(?=为|是)/i,
          part.metric === 'gross' ? '$1毛利额' : '$1毛利率',
        );
      const metric = metricOf(fragment);
      const relation = relationOf(trendStatement(fragment));
      if (!part.metric && metric && relation && part.relation && relation !== part.relation) {
        // A note about a YoY explanation is not the date of a subsequent QoQ amount.
        yield part;
        part = { text: '', scale };
      }
      if (part.metric && (metric || (relation && part.relation && relation !== part.relation))) {
        yield part;
        const prefix = part.text.slice(0, part.text.search(metricNames));
        const period = periodHint.test(fragment) ? '' : periodLabels(prefix).join(' ');
        const duration =
          durationHint.test(fragment) || /单季/.test(fragment) ? '' : (durationHint.exec(prefix)?.[0] ?? '');
        // A coordinated list of YTD differences shares both durations.
        const bridge = fragment.startsWith('、') && cumulativeDifference.test(prefix);
        part = {
          text: bridge ? prefix : period + duration,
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

function scopedCells(cells: Cell[], { text, metric }: Part, question = true) {
  const matching = cells.filter((c) => c.metric === metric);
  const subrow = /(?:分项|列示|其中)\s*[「“]?(products|services|产品|服务)/i.exec(text)?.[1];
  const prefix = (subrow ?? text.slice(0, text.search(metricNames))).toLowerCase();
  // Translate only the row descriptor, retaining the complete business name.
  // A substring of another name cannot identify a scope.
  const requested = (question ? text.toLowerCase() : prefix).replace(/\s*订阅/g, ' subscriptions');
  const scopes = new Set<string>();
  for (const { scope } of cells) {
    if (!scope || scopes.has(scope)) continue;
    const index = requested.indexOf(scope);
    if (
      index < 0 ||
      /[\w-]/.test(requested[index - 1] ?? '') ||
      /[\w-]/.test(requested[index + scope.length] ?? '')
    )
      continue;
    scopes.add(scope);
  }
  if (/服务|services/.test(requested)) scopes.add('services');
  if (/产品|products/.test(requested)) scopes.add('products');
  const consolidated = /公司整体|全公司|合并|集团整体|consolidated|\btotal\s*$/i;
  if (question) {
    let start = 0;
    for (const name of text.matchAll(metricNames)) {
      if (metricOf(name[0]) === metric && consolidated.test(text.slice(start, name.index))) scopes.add('');
      start = name.index + name[0].length;
    }
  }
  if (scopes.size) return !question && scopes.size > 1 ? [] : matching.filter((c) => scopes.has(c.scope));
  // A named but unavailable business cannot fall back to a consolidated
  // total, or to the one unrelated business returned by a narrow search.
  const subject = prefix.replace(new RegExp(periodHint.source, 'gi'), '').replace(/(?:fy\s*)?20\d\d\s*$/, '');
  if (
    /(?:[a-z]{2,}|订阅|分部|业务|板块|部门)\s*的?\s*$/.test(subject) &&
    !/\b(?:total|consolidated)\s*$/.test(subject)
  )
    return [];
  if (consolidated.test(prefix)) return matching.filter((c) => !c.scope);
  if (matching.some((c) => !c.scope)) return matching.filter((c) => !c.scope);
  return new Set(matching.map((c) => c.scope)).size === 1 ? matching : [];
}

function inPeriod(c: Cell, label: string, rows?: Cell[], comparison = false) {
  const year = /(?:FY\s*)?(20\d\d)\s*(?:财?年|Q|$)/i.exec(label)?.[1];
  const date = /(\d{1,2})\s*月(?:\s*(\d{1,2})\s*日)?/.exec(label);
  if (date && (c.month !== Number(date[1]) || (date[2] && c.day !== Number(date[2])))) return false;
  // 上一季/最新一季 are relative labels, never the first calendar quarter.
  const quarter = /(?<![上新])([一二三四1-4])季|Q([1-4])/i.exec(label);
  const q = quarter?.[1] ?? quarter?.[2];
  const priorYear = /20\d\d\s*年[^，,]{0,30}的(?:去年|上年)同期/.test(label);
  if (year && c.year !== Number(year) - Number(priorYear)) return false;
  if (rows && !comparison && !year && c.current === /(?:上年|去年|上财年)/.test(label)) return false;
  if (rows && /(?:[本当]|(?:最新|上)[一个]?)季/.test(label)) {
    const end = (row: Cell) => (row.year ?? 0) * 12 + (row.month ?? 0);
    const previous = /上[一个]?季/.test(label);
    if (c.duration !== 3 || end(c) !== Math.max(...rows.map(end)) - (previous ? 3 : 0)) return false;
  }
  if (q && (!c.month || Math.ceil(c.month / 3) !== (Number(q) || '一二三四'.indexOf(q) + 1))) return false;
  if (/[九9]\s*个\s*月|前[九9]月|前三季/.test(label)) return c.duration === 9;
  if (/[六6]\s*个\s*月|前[六6]月|上半年|前两季/.test(label)) return c.duration === 6;
  if (/累计/.test(label)) return c.duration === 6 || c.duration === 9;
  if (/全年|年度/.test(label)) return c.duration === 12;
  if (q || /单季|[三3]\s*个\s*月/.test(label)) return c.duration === 3;
  return c.duration !== 6 && c.duration !== 9;
}

function matches(q: Quantity, value: number, unit: Cell['unit']) {
  if (unit === 'percent') return q.unit === 'percent' && rounded(value, q.display);
  if (!q.unit) return rounded(value, q.display);
  return typeof q.unit === 'number' && rounded((value * unit) / q.unit, q.display);
}

export function* comparisons(cells: Cell[]): Generator<Pair> {
  for (const current of cells) {
    if (!current.current || !current.year) continue;
    for (const base of cells) {
      if (
        !base.year ||
        current.metric !== base.metric ||
        current.unit !== base.unit ||
        current.duration !== base.duration ||
        current.scope !== base.scope
      )
        continue;
      if (
        base.passage === current.passage &&
        base.line === current.line &&
        current.month === base.month &&
        current.year - base.year === 1
      )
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

function correctDirection(text: string, delta: number, pair?: Pair) {
  const loss = lossLabel.test(text.match(metricNames)?.[0] ?? '');
  for (const fragment of text.split(/[，,]/).map(trendStatement)) {
    if (/(?:未|没有)(?:出现|发生)?大幅/.test(fragment)) continue;
    for (const m of fragment.matchAll(trend)) {
      const sign = decrease.test(m[0]) ? -1 : /持平|不变/.test(m[0]) ? 0 : 1;
      const negated = /(?:未|没有)(?:出现|发生)?$/.test(fragment.slice(0, m.index));
      let valid = Math.sign(delta) === sign;
      if (toProfit.test(m[0])) valid = !!pair && pair.base.value < 0 && pair.current.value > 0;
      else if (toLoss.test(m[0])) valid = !!pair && pair.base.value > 0 && pair.current.value < 0;
      else if (loss)
        valid = !!pair && pair.base.value <= 0 && pair.current.value <= 0 && Math.sign(-delta) === sign;
      if (valid === negated) return false;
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
  rows: Cell[],
) {
  const belongs = (cell: Cell, label: string) => inPeriod(cell, label, rows, true);
  if (!endpoints.length) {
    const [result, prior] = text.split(/较|相比于/);
    return differences.every(isPoints) && belongs(current, result!) && (!prior || belongs(base, prior));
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
  if (from >= 0 && !belongs(current, first.slice(0, from))) return false;
  const currentFirst =
    endpoints.length === 1 ||
    (from < 0 &&
      (/较|对|上年|去年|上季/.test(endpoints[1]?.before ?? '') ||
        (periodHint.test(first) && belongs(current, first) && !belongs(base, first))));
  const order = currentFirst ? [current, base] : [base, current];
  // "This quarter X, compared with last quarter Y, changed to X" repeats
  // the result. Validate the repeat against the same cell as the first X.
  if (currentFirst && /变为|转为|至|到/.test(endpoints[2]?.before ?? '')) order.push(current);
  // "From Y to X" repeats both values in time order, regardless of the table order.
  if (/从|由/.test(endpoints[2]?.before ?? '') && /至|到/.test(endpoints[3]?.before ?? ''))
    order.push(base, current);
  return endpoints.every((q, i) => {
    const row = order[i];
    return (
      row && belongs(row, i === 0 ? q.before.slice(from + 1) : q.before) && matches(q, row.value, row.unit)
    );
  });
}

export function changeKind(q: Quantity, row: Cell) {
  if (q.unit === 'percent' && (row.unit !== 'percent' || change.test(q.before))) return 'growth';
  if (isPoints(q) || change.test(q.before)) return 'difference';
}

function supportsComparison(pair: Pair, part: Part, values: Quantity[], rows: Cell[]) {
  const { base, current, relation } = pair;
  if (part.relation && relation !== part.relation) return false;
  const delta = current.value - base.value;
  if (!correctDirection(part.text, delta, pair)) return false;
  const isChange = (q: Quantity) => changeKind(q, current) !== undefined;
  const endpoints = values.filter((q) => !isChange(q));
  const differences = values.filter(isChange);
  if (!supportsEndpoints(pair, part.text, endpoints, differences, rows)) return false;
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
    const rows = followUp ? previousRates : scopedCells(cells, part, false);
    // For an undated "respectively" pair, require one unambiguous row in
    // printed order. Do not assume that the newer year is always first.
    if (
      values.length === 2 &&
      /分别为/.test(values[0]!.before) &&
      /^\s*[和与及、]\s*$/.test(values[1]!.before)
    ) {
      const columns = rows.filter((row) => inPeriod(row, part.text));
      const [first, second] = columns;
      if (
        columns.length === 2 &&
        first?.year &&
        second?.year &&
        first.passage === second.passage &&
        first.line === second.line
      ) {
        values[0]!.before += first.year + '年';
        values[1]!.before += second.year + '年';
      }
    }
    if (values.length && !followUp) previousRates = rows.filter((c) => c.unit === 'percent');
    yield { part, values, rows };
  }
}

function needsComparison(part: Part, values: Quantity[]) {
  return (
    values.some((q) => isPoints(q) || change.test(q.before)) ||
    (values.length > 1 && /从|由|对(?!应)|较|(?<!截)至|转为|变为|→/.test(values[1]!.before)) ||
    part.text.split(/[，,]/).some((s) => trendStatement(s).search(trend) >= 0)
  );
}

// The answer selector must credit only cells supported by the very same
// periods, units and arithmetic that admitted the original claim.
export function matchedRows(part: Part, q: Quantity, rows: Cell[]) {
  return rows.filter((row) => inPeriod(row, q.before || part.text, rows) && matches(q, row.value, row.unit));
}

export function matchedComparisons(part: Part, values: Quantity[], rows: Cell[]) {
  if (!needsComparison(part, values)) return [];
  const pairs = [...comparisons(rows)];
  if (
    !part.relation &&
    !values.length &&
    /未|没有|的(?:具体)?原因/.test(part.text) &&
    pairs.some((p) => p.relation === '环比')
  ) {
    part = { ...part, relation: '环比' };
  }
  return pairs.filter((pair) => supportsComparison(pair, part, values, rows));
}

// An explicit YTD subtraction can verify a quarter only with the matching
// reported single-quarter cell and two adjacent cumulative periods.
function reconcilesQuarter(prior: Cell[], earlier: Cell[], result: Quantity, rows: Cell[]) {
  for (const later of prior) {
    if (!later.current || later.duration !== 9 || !later.month || !later.year || later.unit === 'percent')
      continue;
    for (const base of earlier) {
      if (!base.current || base.duration !== 6 || !base.month || !base.year) continue;
      if (base.metric !== later.metric || base.scope !== later.scope || base.unit !== later.unit) continue;
      if (
        base.passage.queryId === later.passage.queryId ||
        12 * (later.year - base.year) + later.month - base.month !== 3
      )
        continue;
      if (
        rows.some(
          (quarter) =>
            quarter.passage === later.passage &&
            quarter.line === later.line &&
            quarter.current &&
            quarter.duration === 3 &&
            quarter.unit === later.unit &&
            quarter.value === later.value - base.value &&
            matches(result, quarter.value, quarter.unit),
        )
      )
        return true;
    }
  }
  return false;
}

// Narrative "declined to X from Y" names a result and a baseline even
// without a table. The two rates are not interchangeable.
function contradictsRate(text: string, values: Quantity[], quoted: Passage[]) {
  const scope = marginBusiness(text);
  let found = false;
  for (const p of quoted) {
    for (const sentence of p.text.split(/\n|\.\s+/)) {
      const verb =
        /gross (?:margin|profit) (?:percentage|rate)\s+(increased|rose|decreased|declined|fell)\b/i.exec(
          sentence,
        )?.[1];
      const result = /\bto\s+(-?\d+(?:\.\d+)?)\s*%/i.exec(sentence)?.[1];
      if (!verb || !result) continue;
      found = true;
      if (scope && marginBusiness(sentence) !== scope) continue;
      if (!correctDirection(text, /increased|rose/i.test(verb) ? 1 : -1)) continue;
      const base = /\bfrom\s+(-?\d+(?:\.\d+)?)\s*%/i.exec(sentence)?.[1];
      if (
        values.every(
          (q) => q.unit === 'percent' && rounded(Number(/从|由/.test(q.before) ? base : result), q.display),
        )
      )
        return false;
    }
  }
  return found;
}

export function unsupportedNumbers(
  text: string,
  quoted: Passage[],
  reported: (q: Quantity, metric: Metric | undefined, text: string) => boolean,
) {
  const cells = quoted.flatMap(statementCells);
  let lastAmount: Cell[] = [];
  for (const { part, values, rows } of financialParts(text, cells)) {
    const preceding = lastAmount;
    lastAmount = [];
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
    const compare = needsComparison(part, values);
    if (part.metric && part.relation && compare && !rows.length && cells.length)
      return '所引报表缺少核对该科目两期变化所需的同口径记录。';
    if (!rows.length && (values.length || compare) && cells.some((c) => c.metric === part.metric))
      return '所引报表缺少该业务范围下的对应科目。';
    if (!rows.length && compare && part.metric === 'margin' && contradictsRate(part.text, values, quoted))
      return '披露的毛利率变化方向或起止数值与解释不符。';
    if (compare && rows.length) {
      // "Nine months less six months added X" must reconcile to the
      // reported quarter, never to a YoY or QoQ pair with the same delta.
      if (values.length === 1 && !part.relation && cumulativeDifference.test(values[0]!.before)) {
        const q = values[0]!;
        const result =
          /减少/.test(q.before) && /^\d/.test(q.display) ? { ...q, display: '-' + q.display } : q;
        if (
          !periodHint.test(q.before) &&
          correctDirection(part.text, Number(result.display)) &&
          reconcilesQuarter(rows, rows, result, rows)
        )
          continue;
      }
      if (
        values.length === 2 &&
        /^减去/.test(part.text) &&
        /差额/.test(values[1]!.before) &&
        reconcilesQuarter(preceding, matchedRows(part, values[0]!, rows), values[1]!, rows)
      )
        continue;
      if (!matchedComparisons(part, values, rows).length)
        return '所引报表无法核对同一科目的两期数值、变化方向或差额。';
      continue;
    }
    for (const q of values) {
      const matched = matchedRows(part, q, rows);
      if (values.length === 1) lastAmount = matched;
      const supported = rows.length ? matched.length > 0 : reported(q, part.metric, part.text);
      if (!supported)
        return q.unit === 'percent' || isPoints(q)
          ? '所引片段无法核对该科目的百分比或百分点。'
          : '所引片段无法核对该科目、期间或单位下的金额。';
    }
  }
}

export { scopedCells, matches as matchesCell, inPeriod as matchesPeriod };
