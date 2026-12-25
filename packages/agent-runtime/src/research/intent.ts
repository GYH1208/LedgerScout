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

// Generic 环比 can refer to a month or a quarter. Only pin an unambiguous operation.
export function requestedMetric(goal: string) {
  const found = ratePatterns.filter(([, pattern]) => pattern.test(goal));
  if (found.length > 1 || (/环比/.test(goal) && !['mom', 'qoq'].includes(found[0]?.[0] ?? ''))) return;
  if (!found.length) return growth.test(goal) ? 'growth' : undefined;
  if (growth.test(goal) && (found[0]![0] === 'share' || /分别|以及|同时/.test(goal))) return;
  return found[0]![0];
}
export function intent(goal: string, sources: Source[]) {
  const tables = sources.filter((s) => s.sheets),
    texts = sources.length - tables.length;
  const wants = new Set<Operation>();
  if (tables.length) {
    if (growth.test(goal) || /环比/.test(goal) || ratePatterns.some(([, pattern]) => pattern.test(goal)))
      wants.add('calculate_metrics');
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
    if (/时间线|时间轴|事件顺序|时间顺序|大事记|timeline|chronolog/i.test(goal)) wants.add('extract_timeline');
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
export function aggregateIntent(goal: string, sources: Source[]) {
  const sheets = sources.length === 1 && sources[0]?.sheets;
  if (!sheets || sheets.length !== 1 || fullRead(goal)) return;
  const named = mentionedColumns(goal);
  if (!named.length) return;
  const operations = [
    ['sum', /合计|总和|求和|\bsum\b/i],
    ['avg', /平均|\b(?:average|mean)\b/i],
    ['max', /最大|\bmax(?:imum)?\b/i],
    ['min', /最小|\bmin(?:imum)?\b/i],
    ['count', /计数|\bcount\b/i],
  ] as const;
  const matches = operations.filter(([, pattern]) => pattern.test(goal));
  if (matches.length !== 1) return;
  const rows = sheets[0]!.rows;
  const numeric = rows[0]?.cells.flatMap((_, i) =>
    named.includes(column(i)) && rows.some((row, n) => n > 0 && asAmount(row.cells[i])) ? [column(i)] : [],
  );
  return { aggregate: matches[0]![0], column: numeric?.length === 1 ? numeric[0] : undefined };
}

export const fullRead = (goal: string) =>
  /通读|全文|逐段|逐页|完整阅读|整篇|entire document|every (page|paragraph)|full text/i.test(goal);
export const precise = (goal: string) =>
  /检索|定位|查找|查询|只回答|只给|仅回答|只答|lookup|search for|find the/i.test(goal);
