import type { ResearchResult, Evidence } from './contracts.js';
import { operation, isDocumentTool } from './analysis.js';
import { aggregateIntent, fullRead, intent, precise, requestedMetric } from './intent.js';
import { reportFields } from './report.js';
import { Amount } from './amount.js';

export const origins = (row: Evidence) => row.calculation?.inputs?.map((s) => s.id) ?? [row.sourceId];
export function numericTokens(text: string) {
  return (text.replace(/(?<=\d),(?=\d{3}\b)/g, '').match(/-?\d+(?:\.\d+)?/g) ?? []).map((n) =>
    new Amount(n).toFixed(),
  );
}
// Only supplement values explicitly requested by the user, from a result already
// cited by the draft. The citation is replayed against all input snapshots on load.
export function includeRequestedValues(result: ResearchResult) {
  if (!result.claims?.length || !/(?:原值|各方数值|双方数值|各自的值|original values)/i.test(result.task.goal))
    return;
  const added = new Set<string>();
  for (const row of result.evidence) {
    if (
      !result.citedEvidenceIds.includes(row.id) ||
      !row.calculation ||
      !['find_contradictions', 'cross_check_evidence', 'compare_documents'].includes(row.calculation.name)
    )
      continue;
    const { rows } = JSON.parse(row.text);
    for (const item of rows) {
      if (!item.field || !item.value || !item.title || result.answer.includes(item.value)) continue;
      const text = item.title + ' · ' + item.field + ' ' + item.value;
      if (added.has(text)) continue;
      result.claims.push({ text, evidenceIds: [row.id] });
      added.add(text);
    }
  }
  if (added.size) Object.assign(result, reportFields(result.claims));
}

export function verifyClaims(result: ResearchResult, read: Set<string>) {
  const { task, sources, evidence } = result;
  const cited = evidence.filter((e) => read.has(e.id) && result.citedEvidenceIds.includes(e.id));
  const gaps = new Set<string>();
  const wants = task.allowedCapabilities.includes('analysis') ? intent(task.goal, sources) : [];
  const target = !wants.length && !task.web ? aggregateIntent(task.goal, sources) : undefined;
  if (
    target &&
    task.allowedCapabilities.includes('tables') &&
    !cited.some(
      ({ calculation: c }) =>
        c?.name === 'query_table' &&
        c.args.aggregate === target.aggregate &&
        (!target.column || c.args.column === target.column),
    )
  )
    gaps.add('引用的聚合运算或列与问题不符。');
  const comparedRaw =
    new Set(cited.filter((e) => !e.calculation).map((e) => e.sourceId)).size >= 2 &&
    /冲突|不一致|矛盾/.test(result.answer);
  for (const tool of wants)
    if (!(tool === 'find_contradictions' && comparedRaw) && !cited.some((e) => e.calculation?.name === tool))
      gaps.add('尚未引用所需分析结果 ' + tool + '。');
  if (wants.includes('calculate_metrics')) {
    // An operand, row number or a separate claim's citation cannot prove a percentage.
    const claims = result.claims ?? [{ text: result.answer, evidenceIds: result.citedEvidenceIds }];
    const expected = requestedMetric(task.goal);
    const proven = claims.some((claim) => {
      const numbers = numericTokens(claim.text);
      return cited.some((e) => {
        if (e.calculation?.name !== 'calculate_metrics' || !claim.evidenceIds.includes(e.id)) return false;
        if (expected && e.calculation.args.metric !== expected) return false;
        return JSON.parse(e.text).rows.some((row: { value: string }) => numbers.includes(row.value));
      });
    });
    if (!proven) gaps.add('指标数字与所引计算结果不符或缺少对应计算凭证。');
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
    if (!rows.length || rows.some((r: any) => r.verdict === '证据不足'))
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
      for (const row of rows) if (row.verdict) checked.add(row.verdict);
    }
  }
  for (const verdict of checked) {
    if (!['cross_check_evidence', 'find_contradictions'].some((t) => wants.some((w) => w === t))) continue;
    const indicators: Record<string, RegExp> = {
      冲突: /冲突|不一致|矛盾|不符|相悖/,
      更正: /更正|修订|纠正|勘误/,
      口径不同: /口径|不可比|不同期间|单位不同/,
      一致: /一致|相同|相符/,
    };
    if (
      indicators[verdict] &&
      (!indicators[verdict].test(result.answer) ||
        (verdict === '一致' && /不一致/.test(result.answer)) ||
        (verdict === '冲突' && /无冲突|未发现冲突|没有冲突/.test(result.answer)))
    )
      gaps.add('报告与原始字段的核验结果不符，需核对' + verdict + '。');
  }
  for (const claim of result.claims ?? [{ text: result.answer, evidenceIds: result.citedEvidenceIds }]) {
    const linked = cited.filter((e) => claim.evidenceIds.includes(e.id));
    if (!linked.some((e) => e.calculation)) continue;
    const supported = new Set(
      linked.flatMap((e) => {
        if (!e.calculation) return numericTokens(e.text);
        const { rows } = JSON.parse(e.text);
        const numbers: string[] = [];
        function visit(v: unknown) {
          if (typeof v === 'string' || typeof v === 'number') numbers.push(...numericTokens(String(v)));
          else if (v && typeof v === 'object')
            for (const [key, x] of Object.entries(v))
              if (!['id', 'source', 'paragraph', 'page', 'row'].includes(key)) visit(x);
        }
        visit(rows);
        return numbers;
      }),
    );
    if (
      numericTokens(claim.text).some(
        (n) =>
          !supported.has(n) &&
          (!numericTokens(task.goal).includes(n) || numericTokens(claim.text).length === 1),
      )
    )
      gaps.add('结论含有无法从所引结果核对的数字。');
  }
  const scoped =
    !fullRead(task.goal) &&
    (precise(task.goal) || cited.some((e) => e.calculation && e.calculation.name !== 'inspect_table'));
  return { gaps: [...gaps], scoped, checks: [...checked] };
}
