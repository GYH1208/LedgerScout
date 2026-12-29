import type { ResearchResult, Evidence } from './contracts.js';
import { operation, isDocumentTool } from './analysis.js';
import {
  aggregateTargets,
  fullRead,
  intent,
  precise,
  metricTargets,
  labeledAggregate,
  matchesColumns,
} from './intent.js';
import { validMetricPeriod } from './statistics.js';
import { reportFields } from './report.js';
import { Amount, column } from './amount.js';
import { checkDifferences, checkVerdicts, comparisonRows, reportsValue, type FieldOutcome } from './comparison-claims.js';

export const origins = (row: Evidence) => row.calculation?.inputs?.map((s) => s.id) ?? [row.sourceId];
export function numericTokens(text: string) {
  return (text.replace(/(?<=\d),(?=\d{3}\b)/g, '').match(/-?\d+(?:\.\d+)?/g) ?? []).map((n) =>
    new Amount(n).toFixed(),
  );
}
// A decline carries the sign of a change, but only for the immediately following
// percentage. Keep every other number (including the same magnitude in cash) intact.
function metricNumbers(text: string, change: boolean) {
  let conflict = false;
  const percentages: string[] = [];
  const signed = text.replace(
    /(?<![\d.])(?:([+−-])\s*)?(\d+(?:,\d{3})*(?:\.\d+)?)\s*[%％]/g,
    (_, sign: string | undefined, amount: string, offset: number) => {
      const before = text.slice(Math.max(0, offset - 16), offset).trimEnd();
      const direction = change && /(?:(下降|下滑|下跌|减少|降低|回落)|增长|上升|上涨|增加)$/.exec(before);
      const negative = sign === '-' || sign === '−';
      const decline = !!(direction && direction[1]);
      if (direction) {
        const negated = /(?:不|未|无|没有|并非)\s*$/.test(before.slice(0, direction.index));
        if (negated || (sign && negative !== decline)) conflict = true;
      }
      const value = (negative || decline ? '-' : '') + amount;
      percentages.push(...numericTokens(value));
      return value + '%';
    },
  );
  return { percentages, numbers: numericTokens(signed), conflict };
}

// Metric receipts point to the original time cells by row number. A year or
// quarter number taken out of its label must not become proof of an amount.
function metricClaim(text: string, rates: Evidence[], sources: ResearchResult['sources'], onlyRates: boolean) {
  const bases = new Set<string>();
  const currents = new Set<string>();
  const amounts = new Set<string>();
  const values = new Set<string>();
  const directions = new Set<string>();
  for (const e of rates) {
    const { metric, sheet, timeColumn = 'A' } = e.calculation!.args;
    const row = JSON.parse(e.text).rows[0];
    values.add(row.value);
    amounts.add(row.base);
    amounts.add(row.current);
    if (metric !== 'qoq' && metric !== 'yoy' && metric !== 'mom') continue;
    const sign = new Amount(row.value).cmp(0);
    directions.add((metric === 'yoy' ? '同比' : '环比') + (sign < 0 ? '负' : sign > 0 ? '正' : '零'));
    if (metric === 'mom') continue;
    const table = sources
      .find((s) => s.id === e.sourceId)
      ?.sheets?.find((s) => (sheet === undefined ? s.rows.length > 0 : s.name === sheet));
    for (const [index, labels] of [[row.baseRow, bases], [row.currentRow, currents]] as const) {
      const cell = table?.rows.find((r) => r.index === index)?.cells.find((_, i) => column(i) === timeColumn);
      if (cell && !cell.skipped) labels.add(cell.value.trim().toUpperCase());
    }
  }
  const wrongDirection = directions.size > 0 &&
    [...text.matchAll(/(同比|环比)\s*为\s*([正负])/g)].some((m) => !directions.has(m[1]! + m[2]!));
  let unsupported = false;
  if (bases.size || currents.size) {
    text = text.replace(/(?<![\da-z])\d{4}Q\d+(?![\da-z])/gi, (label: string, offset: number) => {
      const prefix = text.slice(Math.max(0, offset - 12), offset);
      const base = /(?:基期|上年同期|上季度|上一季度)\s*[为是:：]?\s*$/.test(prefix);
      const current = /本期\s*[为是:：]?\s*$/.test(prefix);
      const key = label.toUpperCase();
      const supported = (bases.has(key) && !current) || (currents.has(key) && !base);
      if (!supported) unsupported = true;
      return ' ';
    });
  }
  if (onlyRates) {
    const cash = text.match(/(?<![\d.])-?\d+(?:,\d{3})*(?:\.\d+)?(?=\s*[万亿千百]*元)/g) ?? [];
    if (cash.flatMap(numericTokens).some((n) => !amounts.has(n))) unsupported = true;
  }
  const change = rates.some((e) => e.calculation?.args.metric !== 'share');
  return { ...metricNumbers(text, change), unsupported, wrongDirection, values };
}

// Only supplement values explicitly requested by the user, from a result already
// cited by the draft. The citation is replayed against all input snapshots on load.
export function includeRequestedValues(result: ResearchResult) {
  if (
    !result.claims?.length ||
    !/(?:原值|各方数值|双方数值|各自的值|original values)/i.test(result.task.goal)
  )
    return;
  const added = new Set<string>();
  const reported = result.claims.slice();
  for (const row of result.evidence) {
    if (!result.citedEvidenceIds.includes(row.id)) continue;
    const rows = requestedOutcomes(comparisonRows(row), result.task.goal);
    for (const item of rows) {
      if (!item.field || !item.value || !item.title || reportsValue(reported, row, rows, item)) continue;
      const key = JSON.stringify([item.id, item.field, item.value]);
      if (added.has(key)) continue;
      const ambiguous = rows.some(r => r.source !== item.source && r.title === item.title);
      const label = ambiguous ? item.title + '（分析来源' + '一二三四五六七'[Number(item.source) - 1] + '）' : item.title;
      const text = label + ' · ' + item.field + ' ' + item.value;
      result.claims.push({ text, evidenceIds: [row.id] });
      added.add(key);
    }
  }
  if (added.size) Object.assign(result, reportFields(result.claims));
}

// A model may try shorter spellings alongside an exact quoted field. Keep
// the complete tool result, but do not require a hit for an unasked alias.
function requestedOutcomes(rows: FieldOutcome[], goal: string) {
  const quoted = [...goal.matchAll(/“([^”]+)”|「([^」]+)」|"([^"]+)"/g)].map(m => m[1] ?? m[2] ?? m[3]!);
  const verified = quoted.filter(name => new Set(rows
    .filter(r => r.field === name && r.source && r.value && r.verdict && r.verdict !== '证据不足')
    .map(r => r.source)).size >= 2);
  return rows.filter(row => {
    if (!row.field) return true;
    const alias = row.field;
    return !verified.some(name => name !== alias && name.includes(alias) && !goal.replaceAll(name, '').includes(alias) &&
      ((!row.source && !row.value && row.verdict === '证据不足') ||
        rows.some(r => r.field === name && r.id === row.id && r.value === row.value && r.verdict === row.verdict)));
  });
}

// The user may suggest a document for follow-up without providing it. If
// the answer already establishes all field verdicts independently, keep
// those findings and ground the advice in the joint comparison itself.
export function clarifyRequestedRecord(result: ResearchResult) {
  const { task, claims, evidence } = result;
  if (!claims || !/哪(?:一|几)?(?:个|项|些|条|笔)/.test(task.goal)) return;
  const record = /(?:调取|查看|找|查阅|对照|通过|凭|用)([\p{L}]{2,14}?)(?:核实|核对|复核|查证|核验)/u.exec(task.goal)?.[1];
  if (!record) return;
  const advice = claims.filter(c => c.text.includes(record));
  let facts = claims.filter(c => !advice.includes(c));
  if (!advice.length || !facts.length) return;
  // A caveat in a later sentence does not qualify an earlier assertion.
  const mentions = advice.flatMap(c => c.text.split(/[。；;\n]/)).filter(s => s.includes(record));
  if (mentions.every(s => /未说明|未提供|尚不明确|若|如果|是否/.test(s))) return;
  const refs = evidence.filter(e => result.citedEvidenceIds.includes(e.id));
  // “未提供某凭证” is not a description of that document's contents.
  const absent = new RegExp('(?:未提供|未附上?|未见|未收到|缺少|没有|尚缺)\\s*' + record, 'g');
  if (refs.some(e => e.text.replace(absent, '').includes(record) ||
    result.sources.some(s => s.id === e.sourceId && s.title.includes(record)))) return;
  const receipts = refs.filter(e => comparisonRows(e).length);
  if (receipts.length !== 1) return;
  const receipt = receipts[0]!;
  const rows = requestedOutcomes(comparisonRows(receipt), task.goal);
  const disputed = new Set(rows.filter(r => r.verdict === '冲突').map(r => r.field));
  if (!disputed.size || rows.some(r => r.verdict === '证据不足')) return;
  // A follow-up can cite the two raw passages instead of the joint receipt.
  // Only combine statements grounded in this exact comparison, and preserve
  // every cited raw ID alongside the derived finding.
  const related = new Set([receipt.id, ...rows.flatMap(r => r.id ? [r.id] : [])]);
  if (disputed.size === 1) {
    const target = rows.filter(r => r.verdict === '冲突');
    const field = target[0]!.field!;
    const main = facts.find(c => c.text.includes(field) && /冲突|不一致|分歧|矛盾/.test(c.text) &&
      target.every(r => reportsValue([c], receipt, rows, r)));
    if (main) {
      const amounts = new Set(numericTokens(main.text));
      // Keep a separate factual sentence or a new value (including a
      // computed difference) even if the same claim repeats the follow-up.
      facts = facts.filter(c => c === main || !c.text.includes(field) ||
        /[。；;\n].*\S/.test(c.text) ||
        !/(?:待|需要?)(?:进一步)?(?:核实|核对|核验|查证|复核)/.test(c.text) ||
        numericTokens(c.text).some(n => !amounts.has(n)));
    }
  }
  if (checkVerdicts(receipt, rows, facts).length) return;
  const merged = claims.filter(c => !facts.includes(c));
  const numbers = new Set(numericTokens(reportFields(facts).answer));
  if (merged.some(c => c.evidenceIds.some(id => !related.has(id)) ||
    numericTokens(c.text).some(n => !numbers.has(n)))) return;
  facts.push({
    text: '“' + [...disputed].join('”、“') + '”存在分歧，需要进一步核实。仅凭原值无法判定哪一方正确，所引材料未说明“' + record + '”能否核实该分歧。',
    evidenceIds: [...new Set([receipt.id, ...merged.flatMap(c => c.evidenceIds)])],
  });
  result.claims = facts;
  Object.assign(result, reportFields(facts));
}

export function verifyClaims(result: ResearchResult, read: Set<string>) {
  const { task, sources, evidence } = result;
  const cited = evidence.filter((e) => read.has(e.id) && result.citedEvidenceIds.includes(e.id));
  const gaps = new Set<string>();
  // Only pass normalized tool selectors to the review prompt, never document text.
  const unverifiedCalculations: string[] = [];
  const wants = task.allowedCapabilities.includes('analysis') ? intent(task.goal, sources) : [];
  const claims = (result.claims ?? [{ text: result.answer, evidenceIds: result.citedEvidenceIds }]).map(
    (claim) => {
      const linked = cited.filter((e) => claim.evidenceIds.includes(e.id));
      const rates = linked.filter((e) => e.calculation?.name === 'calculate_metrics');
      const metric = rates.length
        ? metricClaim(claim.text, rates, sources, rates.length === linked.length)
        : undefined;
      return { ...claim, linked, metric };
    },
  );
  const aggregates =
    task.allowedCapabilities.includes('tables') && !task.web
      ? aggregateTargets(task.goal, sources, wants.length > 0)
      : [];
  // A result must occur in the claim citing it. Counts and operands can
  // explain a calculation but cannot substitute for the requested output.
  function provesValue(e: Evidence) {
    const values = new Set<string>();
    for (const row of JSON.parse(e.text).rows) {
      if (row.value != null) values.add(new Amount(row.value).toFixed());
    }
    return claims.some((claim) => {
      if (!claim.evidenceIds.includes(e.id)) return false;
      if (e.calculation?.name === 'calculate_metrics' && claim.metric) {
        const { percentages, numbers, conflict } = claim.metric;
        if (conflict) return false;
        return (percentages.length ? percentages : numbers).some((n) => values.has(n));
      } else {
        const labeled = labeledAggregate(claim.text, e.calculation?.args.aggregate);
        if (labeled) return values.has(numericTokens(labeled)[0]!);
      }
      return numericTokens(claim.text).some((n) => values.has(n));
    });
  }
  for (const target of aggregates) {
    const matching = cited.filter(
      ({ calculation: c }) =>
        c?.name === 'query_table' &&
        c.args.aggregate === target.aggregate &&
        (!target.column || c.args.column === target.column),
    );
    if (!matching.some(provesValue)) {
      if (!matching.length) gaps.add('尚未引用所需聚合运算或列与问题不符：' + target.aggregate + '。');
      else gaps.add('聚合数字与所引计算结果不符：' + target.aggregate + '。');
      unverifiedCalculations.push(
        'query_table aggregate=' + target.aggregate + (target.column ? ' column=' + target.column : ''),
      );
    }
  }
  const comparedRaw =
    new Set(cited.filter((e) => !e.calculation).map((e) => e.sourceId)).size >= 2 &&
    /冲突|不一致|矛盾/.test(result.answer);
  for (const tool of wants)
    if (!(tool === 'find_contradictions' && comparedRaw) && !cited.some((e) => e.calculation?.name === tool))
      gaps.add('尚未引用所需分析结果 ' + tool + '。');
  if (wants.includes('calculate_metrics')) {
    for (const target of metricTargets(task.goal)) {
      const matching = cited.filter((e) => {
        const c = e.calculation;
        if (c?.name !== 'calculate_metrics' || !target.kinds.includes(String(c.args.metric))) return false;
        const source = sources.find((s) => s.id === e.sourceId);
        return source && matchesColumns(target, c.args) && validMetricPeriod(source, c.args, task.goal);
      });
      if (matching.some(provesValue)) continue;
      unverifiedCalculations.push(
        'calculate_metrics metric=' +
          target.kinds.join('/') +
          (target.column ? ' column=' + target.column : ''),
      );
      gaps.add('指标数字与所引计算结果不符或缺少对应计算凭证：' + target.kinds.join('/') + '。');
    }
  }
  const checked = new Set<string>();
  const history = new Map<string, Set<number>>();
  const pageKey = (e: Evidence) => {
    const { offset, ...args } = e.calculation!.args;
    return JSON.stringify([origins(e), e.calculation!.name, Object.entries(args).sort()]);
  };
  for (const e of cited.filter((e) => e.calculation)) {
    const key = pageKey(e);
    if (!history.has(key)) history.set(key, new Set());
    history.get(key)!.add(Number(e.calculation!.args.offset ?? 0));
  }
  for (const e of cited) {
    const op = e.calculation?.name;
    if (!op || op === 'inspect_table') continue;
    const { rows, nextOffset } = JSON.parse(e.text);
    const outcomes: FieldOutcome[] = op === 'find_contradictions' || op === 'cross_check_evidence'
      ? requestedOutcomes(rows, task.goal) : rows;
    if (!outcomes.length || outcomes.some(r => r.verdict === '证据不足'))
      gaps.add('未找到足够的字段或对应记录。');
    if (
      nextOffset !== null &&
      !history.get(pageKey(e))?.has(nextOffset) &&
      !/峰值|最高值|最低值|概览/.test(task.goal)
    )
      gaps.add('分析结果还有未核对的分页。');
    if (op === 'query_table' && e.calculation?.args.aggregate && rows.some((r: any) => r.value === null))
      gaps.add('缺少可计算的数值。');
    if (operation(op) && isDocumentTool(op)) {
      for (const row of outcomes) if (row.verdict) checked.add(row.verdict);
      if (wants.includes('cross_check_evidence') || wants.includes('find_contradictions'))
        for (const gap of checkVerdicts(e, outcomes, claims)) gaps.add(gap);
    }
  }
  for (const claim of claims) {
    const { linked, metric } = claim;
    if (!linked.some((e) => e.calculation)) continue;
    if (metric) {
      if (metric.wrongDirection) gaps.add('涨跌方向与所引指标计算结果不符。');
      if (metric.conflict || metric.percentages.some((n) => !metric.values.has(n)))
        gaps.add('百分比数字与所引指标计算结果不符。');
    }
    // Treat an ISO date in a cited title as one date, never as two negative numbers.
    const titleDates = new Set<string>();
    const supported = new Set(
      linked.flatMap((e) => {
        if (!e.calculation) return numericTokens(e.text);
        const { rows } = JSON.parse(e.text);
        if (e.calculation.name === 'query_table' && e.calculation.args.aggregate)
          return rows.flatMap((r: { value: string | null; group: string | null }) => [
            ...numericTokens(r.group ?? ''),
            ...(r.value === null ? [] : [new Amount(r.value).toFixed()]),
          ]);
        const numbers: string[] = [];
        function visit(v: unknown) {
          if (typeof v === 'string' || typeof v === 'number') numbers.push(...numericTokens(String(v)));
          else if (v && typeof v === 'object')
            for (const [key, x] of Object.entries(v)) {
              if (key === 'title' && typeof x === 'string') {
                const title = x.replace(/(?<!\d)(\d{4})-(\d{2})-(\d{2})(?!\d)/g, (date, year, month, day) => {
                  const short = Number(month) + '月' + Number(day) + '日';
                  titleDates.add(date);
                  titleDates.add(short);
                  titleDates.add(year + '年' + short);
                  return ' ';
                });
                visit(title);
                continue;
              }
              if (!['id', 'source', 'paragraph', 'page', 'row'].includes(key)) visit(x);
            }
        }
        visit(rows);
        return numbers;
      }),
    );
    const numbers = metric?.numbers ?? numericTokens(checkDifferences(claim.text, linked, gaps).replace(
      /(?<!\d)(?:\d{4}-\d{2}-\d{2}(?!\d)|(?:\d{4}年)?\d{1,2}月\d{1,2}日)/g,
      date => titleDates.has(date) ? ' ' : date,
    ));
    if (
      metric?.unsupported ||
      numbers.some(
        (n) =>
          !supported.has(n) &&
          (!numericTokens(task.goal).includes(n) || numbers.length === 1),
      )
    )
      gaps.add('结论含有无法从所引结果核对的数字。');
  }
  const scoped =
    !fullRead(task.goal) &&
    (precise(task.goal) || cited.some((e) => e.calculation && e.calculation.name !== 'inspect_table'));
  return { gaps: [...gaps], scoped, checks: [...checked], unverifiedCalculations };
}
