import { asAmount, column } from './amount.js';
import type { Source } from './contracts.js';
import type { Operation } from './analysis.js';
const ratePatterns = [
  ['share', /占比|占[^，。？\n]{1,40}的(?:比例|比重)|percentage share/i],
  ['cagr', /复合增长|复合年增长|年复合增长|cagr/i],
  ['yoy', /同比|yoy/i],
  ['qoq', /季(?:度)?环比|qoq/i],
  ['mom', /月(?:度)?环比|\bmom\b/i],
] as const;
const growth = /增长率|增长幅度|growth rate/i;

// "B 列和 C 列" asks for two results. "B 列相对 C 列" asks for one ratio.
function parallelColumns(goal: string) {
  const list = /(?:[a-z]{1,2}(?:\s*列)?\s*(?:和|与|及|、)\s*)+[a-z]{1,2}\s*列/i.exec(goal);
  if (list) return [...new Set(list[0].toUpperCase().match(/[A-Z]{1,2}/g))];
}

type MetricTarget = { kinds: string[]; column?: string; baseColumn?: string };
export function matchesColumns(target: MetricTarget, args: Record<string, unknown>) {
  return (
    !target.column ||
    (args.column === target.column && (args.baseColumn ?? args.column) === target.baseColumn)
  );
}

// Each entry is one required result. Unqualified 环比 accepts either period unit.
export function metricTargets(goal: string): MetricTarget[] {
  const targets: string[][] = ratePatterns
    .filter(([, pattern]) => pattern.test(goal))
    .map(([name]) => [name]);
  if (/环比/.test(goal) && !targets.some(([name]) => name === 'mom' || name === 'qoq'))
    targets.push(['mom', 'qoq']);
  // 同比增长率 and 复合增长率 describe one rate each.
  if (growth.test(goal.replace(/(?:同比|环比|复合年?)\s*(?:增长率|增长幅度)/gi, '')))
    targets.push(['growth']);
  if (!targets.length) return [];
  const operands = goal.replace(
    /[a-z]{1,2}\s*列\s*(?:为|是|的)?\s*(?:年份|年度|年月|日期|时间|期间|季度|月份)/gi,
    '',
  );
  const named = mentionedColumns(operands);
  const pair = /([a-z]{1,2})\s*列\s*(?:相对于?|占)\s*([a-z]{1,2})\s*列/i.exec(operands);
  if (pair && named.length === 2)
    return targets.map((kinds) => ({
      kinds,
      column: pair[1]!.toUpperCase(),
      baseColumn: pair[2]!.toUpperCase(),
    }));
  const columns = parallelColumns(operands) ?? [named.length === 1 ? named[0] : undefined];
  return targets.flatMap((kinds) => columns.map((column) => ({ kinds, column, baseColumn: column })));
}
export function intent(goal: string, sources: Source[]) {
  const tables = sources.filter((s) => s.sheets),
    texts = sources.length - tables.length;
  const wants = new Set<Operation>();
  if (tables.length) {
    if (metricTargets(goal).length) wants.add('calculate_metrics');
    if (/跨表|两张表|两个表|匹配.*差额|关联.*列|合并表|对比.*表|join|compare tables/i.test(goal))
      wants.add('compare_tables');
    if (/趋势|拐点|异常波动|峰值|谷值|trend|outlier/i.test(goal)) wants.add('analyze_trends');
    if (
      /排名|排行|名次|前[一二三四五六七八九十\d]+名?|第[一二三四五六七八九十\d]+名|百分位|top\s*\d+|rank/i.test(
        goal,
      )
    )
      wants.add('rank_records');
  }
  if (texts) {
    if (/结构化|抽取字段|提取.*字段|extract fields/i.test(goal)) wants.add('extract_structured_data');
    if (/时间线|时间轴|事件顺序|时间顺序|大事记|timeline|chronolog/i.test(goal))
      wants.add('extract_timeline');
    if (/矛盾|冲突|不一致|contradict|conflict/i.test(goal)) wants.add('find_contradictions');
    if (texts >= 2 && /交叉|相互印证|互证|核验一致性|cross.check|corroborat/i.test(goal))
      wants.add('cross_check_evidence');
    if (
      texts >= 2 &&
      /对比文档|比较文档|两版|新旧|版本差异|对比.*合同|比较.*合同|compare documents|diff versions/i.test(goal)
    )
      wants.add('compare_documents');
  }
  if (
    wants.has('cross_check_evidence') &&
    /只输出|仅输出|判断/.test(goal) &&
    !/查找|找出|检查.*矛盾/.test(goal)
  )
    wants.delete('find_contradictions');
  return [...wants];
}
export function mentionedColumns(goal: string) {
  return [
    ...new Set(
      [...goal.matchAll(/(?:([a-z]{1,2})\s*列|column\s+([a-z]{1,2})\b)/gi)].map((m) =>
        (m[1] ?? m[2])!.toUpperCase(),
      ),
    ),
  ];
}
const aggregatePatterns = [
  ['sum', /合计|总和|求和|\bsum\b/i],
  ['avg', /平均|\b(?:average|mean)\b/i],
  ['max', /最大|\bmax(?:imum)?\b/i],
  ['min', /最小|\bmin(?:imum)?\b/i],
  ['count', /计数|\bcount\b/i],
] as const;

// Explicit labels bind a number to one operation even in a joint claim.
export function labeledAggregate(text: string, operation: unknown) {
  const pattern = aggregatePatterns.find(([name]) => name === operation)?.[1];
  if (!pattern) return;
  return new RegExp(
    '(?:' +
      pattern.source +
      ')' +
      String.raw`(?:值|数)?\s*(?:为|是|等于|[:：=])?\s*([+-]?\d+(?:,\d{3})*(?:\.\d+)?)`,
    'i',
  ).exec(text)?.[1];
}

export function aggregateTargets(goal: string, sources: Source[], analytical = false) {
  const sheets = sources.length === 1 && sources[0]?.sheets;
  if (!sheets || sheets.length !== 1 || fullRead(goal)) return [];
  const named = mentionedColumns(goal);
  // In a share request 合计 can be a row label. Only add a separate
  // aggregate to an analysis when the goal asks for another calculation.
  if (analytical && !/(?:和|与|及|并|、|同时|分别|再求|再算)/.test(goal)) return [];
  const question = goal.replace(/(?:占|相对于?)合计的?(?:占比|比例|比重)/g, '');
  const matches = aggregatePatterns.filter(([, pattern]) => pattern.test(question));
  if (!matches.length) return [];
  const rows = sheets[0]!.rows;
  const numeric = rows[0]?.cells.flatMap((_, i) =>
    named.includes(column(i)) && rows.some((row, n) => n > 0 && asAmount(row.cells[i])) ? [column(i)] : [],
  );
  const shared = parallelColumns(question);
  return matches.flatMap(([aggregate, pattern]) => {
    // Bind each operation to its nearest explicit column (B 列总和与 C 列最小值).
    // A column used solely to group or filter is not the aggregate operand.
    const before = question.slice(0, question.search(pattern));
    const explicit = /([a-z]{1,2})\s*列\s*的?\s*$/i.exec(before)?.[1]?.toUpperCase();
    const columns = shared ?? [explicit ?? (numeric?.length === 1 ? numeric[0] : undefined)];
    return columns.map((column) => ({ aggregate, column }));
  });
}

export const fullRead = (goal: string) =>
  /通读|全文|逐段|逐页|完整阅读|整篇|entire document|every (page|paragraph)|full text/i.test(goal);
export const precise = (goal: string) =>
  /检索|定位|查找|查询|只回答|只给|仅回答|只答|lookup|search for|find the/i.test(goal);
