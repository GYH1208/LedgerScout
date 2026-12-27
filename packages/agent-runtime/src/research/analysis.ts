import { randomUUID } from 'node:crypto';
import { compile } from '@earendil-works/pi-schema';
import type { RuntimeTool } from '../types.js';
import type { Source, Task, Evidence } from './contracts.js';
import { resultPage } from './table-tools.js';
import { metricArguments, statistics, type Params } from './statistics.js';
import { analyzeDocuments, type DocumentArgs } from './documents.js';
const field = { type: 'string', minLength: 1, maxLength: 64 },
  sheet = { ...field, maxLength: 100 },
  col = { type: 'string', pattern: '^([A-Z]|A[A-Z]|B[A-L])$' };
const num = { type: 'integer', minimum: 1, maximum: 5000 };
const fields = { type: 'array', minItems: 1, maxItems: 8, items: field, uniqueItems: true };
const common = { sourceId: field, sheet, column: col };
const docs = { sourceIds: { type: 'array', minItems: 1, maxItems: 7, items: field, uniqueItems: true } };
const shape = (props: object, required: string[] = []) => ({
  type: 'object',
  properties: { ...props, offset: { type: 'integer', minimum: 0, maximum: 100000 } },
  required,
  additionalProperties: false,
});
function item(description: string, parameters: ReturnType<typeof shape>, table = false) {
  return { description, parameters, table, validator: compile(parameters) };
}
const definitions = {
  calculate_metrics: item(
    '按行计算百分数。默认首行数据为基期、末行为本期，行号含表头。跨列比较时才传baseColumn，默认取本期行。同比yoy、月环比mom、季环比qoq请省略baseRow，按timeColumn（默认A列）自动匹配上年同期、上月或上季；占比share=本期/基期；复合增长cagr需periods期数。',
    shape(
      {
        ...common,
        metric: { type: 'string', enum: ['growth', 'share', 'yoy', 'mom', 'qoq', 'cagr'] },
        baseRow: num,
        currentRow: num,
        baseColumn: col,
        timeColumn: col,
        labelColumn: col,
        periods: num,
      },
      ['column', 'metric'],
    ),
    true,
  ),
  compare_tables: item(
    '按键关联两表，默认上传顺序，返回第二表减第一表。key可指定某个键值。',
    shape(
      {
        ...common,
        otherSourceId: field,
        otherSheet: sheet,
        otherKeyColumn: col,
        otherColumn: col,
        keyColumn: col,
        key: field,
      },
      ['column', 'keyColumn'],
    ),
    true,
  ),
  analyze_trends: item(
    '按时间列排序分析数值列趋势、极值、拐点及偏离均值至少2个总体标准差的异常。',
    shape({ ...common, timeColumn: col }, ['column']),
    true,
  ),
  rank_records: item(
    '按数值列排名，默认降序。top为每组前N条，labelColumn为名称列，支持等值筛选与分组，含百分位。',
    shape(
      {
        ...common,
        groupBy: col,
        top: num,
        labelColumn: col,
        order: { type: 'string', enum: ['desc', 'asc'] },
        filter: {
          type: 'object',
          properties: { column: col, value: field },
          required: ['column', 'value'],
          additionalProperties: false,
        },
      },
      ['column'],
    ),
    true,
  ),
  extract_structured_data: item(
    '按原文的字段名抽取结构化值和出处，fields只填字段名。',
    shape({ ...docs, fields }, ['fields']),
  ),
  compare_documents: item(
    '按上传顺序对比多个版本，按字段名对比或省略fields逐段比较。',
    shape({ ...docs, fields }),
  ),
  extract_timeline: item(
    '从授权文档提取有完整日期的事件，按时间升序，query可筛选事件。',
    shape({ ...docs, query: field }),
  ),
  cross_check_evidence: item(
    '跨来源按原文字段名交叉核验，保留双方原值和判定。',
    shape({ ...docs, fields }, ['fields']),
  ),
  find_contradictions: item(
    '按原文字段名查找冲突、明确更正、口径不同，列出各方原值。',
    shape({ ...docs, fields }, ['fields']),
  ),
};
export type Operation = keyof typeof definitions;
export function operation(name: string): name is Operation {
  return Object.hasOwn(definitions, name);
}
export function isDocumentTool(name: string) {
  return operation(name) && !definitions[name].table;
}
type Calculation = NonNullable<Evidence['calculation']>;
type Grant = Pick<Task, 'sessionId' | 'resourceIds' | 'sourceIds'> & { goal?: string };
function selected(name: Operation, sources: Source[], args: Record<string, unknown>) {
  const table = definitions[name].table;
  const pool = sources.filter((s) => (table ? !!s.sheets : !s.sheets));
  let ids = table ? [args.sourceId ?? pool[0]?.id] : ((args.sourceIds ?? pool.map((s) => s.id)) as string[]);
  if (name === 'compare_tables')
    ids.push(
      args.otherSourceId ??
        (args.otherSheet && args.sheet && args.otherSheet !== args.sheet && pool.length === 1
          ? ids[0]
          : pool.find((s) => s.id !== ids[0])?.id),
    );
  else if (table && pool.length > 1 && !args.sourceId) throw Error('Ambiguous source');
  if (
    !ids.length ||
    (new Set(ids).size !== ids.length &&
      !(name === 'compare_tables' && args.otherSheet && args.sheet && args.otherSheet !== args.sheet))
  )
    throw Error('Invalid sources');
  if (['compare_documents', 'cross_check_evidence'].includes(name) && ids.length < 2)
    throw Error('Missing comparison source');
  return ids.map((id) => {
    const source = pool.find((s) => s.id === id);
    if (!source) throw Error('Source unavailable');
    return source;
  });
}
export function replayAnalysis(sources: Source[], evidence: Evidence[], c: Calculation) {
  if (!operation(c.name) || !definitions[c.name].validator.check(c.args) || !c.inputs?.length)
    throw Error('Invalid analysis');
  if (c.inputs.length > 7) throw Error('Too many sources');
  const scoped = c.inputs.map((input) => {
    const s = sources.find((s) => s.id === input.id && s.hash === input.hash);
    if (!s) throw Error('Invalid analysis origin');
    return s;
  });
  const group = selected(c.name, [...new Set(scoped)], c.args);
  if (group.length !== scoped.length || group.some((s, i) => s !== scoped[i]))
    throw Error('Source order mismatch');
  const results = definitions[c.name].table
    ? statistics(c.name, group, c.args as Params)
    : analyzeDocuments(c.name, group, evidence, c.args as DocumentArgs);
  return resultPage(
    { operation: c.name, sources: group.map((s) => s.title.slice(0, 45)), ...c.args },
    results,
    Number(c.args.offset ?? 0),
  );
}
export function analysisTools(task: Grant, sources: Source[], evidence: Evidence[]): RuntimeTool[] {
  return (Object.keys(definitions) as Operation[]).map((name) => {
    const { description, parameters, validator } = definitions[name];
    return {
      name,
      description,
      parameters,
      execute: async (args) => {
        if (!validator.check(args)) throw Error('Invalid analysis arguments');
        const group = selected(name, sources, args);
        if (
          group.some(
            (s) =>
              s.sessionId !== task.sessionId ||
              !task.sourceIds.includes(s.id) ||
              !task.resourceIds.includes(s.id),
          )
        )
          throw Error('Source outside grant');
        const effective = name === 'calculate_metrics' ? metricArguments(group[0]!, args, task.goal) : args;
        const calculation = { name, args: effective, inputs: group.map((s) => ({ id: s.id, hash: s.hash })) };
        const text = replayAnalysis(sources, evidence, calculation);
        const first = group[0]!,
          start = 1 + evidence.filter((e) => e.sourceId === first.id).at(-1)!.locator.end;
        const row: Evidence = {
          version: 1,
          id: 'e_' + randomUUID(),
          sourceId: first.id,
          sourceHash: first.hash,
          text,
          calculation,
          locator: { kind: 'paragraph', start, end: start, charStart: 0, charEnd: Array.from(text).length },
        };
        const result = { records: [row], hasMore: false, nextCursor: null };
        if (Buffer.byteLength(JSON.stringify(result)) > 4000) throw Error('Oversized result');
        evidence.push(row);
        return result;
      },
    };
  });
}
