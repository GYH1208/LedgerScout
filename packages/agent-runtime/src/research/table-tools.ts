import { randomUUID } from 'node:crypto';
import { compile } from '@earendil-works/pi-schema';
import type { RuntimeTool } from '../types.js';
import { Amount, asAmount, column, type Row, type Sheet } from './amount.js';
import type { Evidence, Source } from './contracts.js';

const col = { type: 'string', pattern: '^([A-Z]|A[A-Z]|B[A-L])$' };
const common = {
  sourceId: { type: 'string' },
  sheet: { type: 'string', maxLength: 100 },
  offset: { type: 'integer', minimum: 0, maximum: 5000 },
};
const schema = (properties: object, required: string[]) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
const inspect = schema(common, ['sourceId']);
const query = schema(
  {
    ...common,
    column: col,
    groupBy: col,
    sort: { enum: ['asc', 'desc'], type: 'string' },
    aggregate: { type: 'string', enum: ['sum', 'avg', 'min', 'max', 'count'] },
    filter: schema(
      {
        column: col,
        op: { type: 'string', enum: ['eq', 'contains', 'gt', 'gte', 'lt', 'lte'] },
        value: { type: 'string', maxLength: 100 },
      },
      ['column', 'op', 'value'],
    ),
  },
  ['sourceId', 'column'],
);
const inspectValidator = compile(inspect),
  queryValidator = compile(query);

export function validSheets(sheets: Sheet[]) {
  let rows = 0,
    cells = 0;
  return (
    Array.isArray(sheets) &&
    sheets.length > 0 &&
    sheets.length <= 8 &&
    sheets.every(
      (s) =>
        typeof s.name === 'string' &&
        Array.isArray(s.rows) &&
        s.rows.every(
          (row: Row) =>
            ++rows <= 5000 &&
            Number.isSafeInteger(row.index) &&
            row.index > 0 &&
            Array.isArray(row.cells) &&
            row.cells.length <= 64 &&
            row.cells.every(
              (c) =>
                c == null ||
                (++cells <= 40000 &&
                  typeof c.value === 'string' &&
                  (c.numeric === undefined || typeof c.numeric === 'boolean') &&
                  (c.skipped === undefined || typeof c.skipped === 'boolean')),
            ),
        ),
    )
  );
}
function cellText(row: Row, i: number) {
  const cell = row.cells[i];
  return cell && !cell.skipped && cell.value.trim() ? cell.value : null;
}
export function resultPage(label: object, rows: unknown[], offset: number) {
  const page: unknown[] = [];
  const format = () =>
    JSON.stringify({
      scope: label,
      total: rows.length,
      offset,
      rows: page,
      nextOffset: offset + page.length < rows.length ? offset + page.length : null,
    });
  for (const row of rows.slice(offset, offset + 12)) {
    page.push(row);
    if (Buffer.byteLength(format()) > 1450) {
      page.pop();
      break;
    }
  }
  if (!page.length && rows.length) throw Error('Invalid offset or oversized row');
  return format();
}

/** Replayed when validating a persisted calculation. No expression language or implicit coercion. */
export function calculateTable(source: Source, name: string, args: Record<string, unknown>): string {
  const profile = name === 'inspect_table';
  if (
    !source.sheets ||
    args.sourceId !== source.id ||
    (!profile && name !== 'query_table') ||
    !(profile ? inspectValidator : queryValidator).check(args)
  )
    throw Error('Invalid table request');
  const sheet =
    args.sheet === undefined
      ? source.sheets.find((s) => s.rows.length)
      : source.sheets.find((s) => s.name === args.sheet);
  if (!sheet?.rows.length) throw Error('Unknown sheet');
  const [header, ...data] = sheet.rows;
  const columns = Array.from({ length: Math.max(...sheet.rows.map((r) => r.cells.length)) }, (_, i) =>
    column(i),
  );
  const index = (letter: unknown) => {
    const i = columns.indexOf(String(letter));
    if (i < 0) throw Error('Unknown column');
    return i;
  };
  const offset = Number(args.offset ?? 0);
  if (profile) {
    const rows = columns.map((id, i) => {
      let numeric = 0,
        missing = 0,
        skipped = 0;
      for (const row of data) {
        if (row.cells[i]?.skipped) skipped++;
        else if (cellText(row, i) === null) missing++;
        else if (asAmount(row.cells[i])) numeric++;
      }
      return {
        id,
        name: cellText(header!, i),
        numeric,
        missing,
        skipped,
        other: data.length - numeric - missing - skipped,
      };
    });
    return resultPage(
      { sheets: source.sheets.map((s) => s.name), sheet: sheet.name, header: header!.index, rows: data.length },
      rows,
      offset,
    );
  }
  const value = index(args.column),
    group = args.groupBy === undefined ? undefined : index(args.groupBy);
  if (group !== undefined && !args.aggregate) throw Error('Specify aggregate');
  const filter = args.filter as { column: string; op: string; value: string } | undefined;
  let selected = data;
  if (filter) {
    const i = index(filter.column);
    const target = asAmount({ value: filter.value, numeric: true });
    if (!['eq', 'contains'].includes(filter.op) && !target) throw Error('Numeric filter required');
    selected = data.filter((row) => {
      const raw = cellText(row, i);
      if (raw === null) return false;
      if (filter.op === 'eq') return raw === filter.value;
      if (filter.op === 'contains') return raw.includes(filter.value);
      const n = asAmount(row.cells[i]);
      if (!n) return false;
      return filter.op === 'gt'
        ? n.gt(target!)
        : filter.op === 'gte'
          ? n.gte(target!)
          : filter.op === 'lt'
            ? n.lt(target!)
            : n.lte(target!);
    });
  }
  const rows: { row?: number; group?: string | null; numeric?: number; rows?: number; value: string | null }[] =
    [];
  if (!args.aggregate) {
    for (const row of selected) rows.push({ row: row.index, value: cellText(row, value) });
  } else {
    const groups = new Map<string | null, Row[]>();
    if (group === undefined) groups.set(null, selected);
    else
      for (const row of selected) {
        const key = cellText(row, group);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key)!.push(row);
      }
    for (const [key, items] of groups) {
      const numbers = items.flatMap((row) => asAmount(row.cells[value]) ?? []);
      let total = new Amount(0);
      for (const n of numbers) total = total.plus(n);
      const op = args.aggregate;
      const result =
        op === 'count'
          ? String(numbers.length)
          : !numbers.length
            ? null
            : op === 'sum'
              ? total.toString()
              : op === 'avg'
                ? total.div(numbers.length).toDecimalPlaces(8).toString()
                : numbers.reduce((a, b) => ((op === 'min' ? a.lt(b) : a.gt(b)) ? a : b)).toString();
      rows.push({ group: key, rows: items.length, numeric: numbers.length, value: result });
    }
  }
  if (args.sort)
    rows.sort((a, b) => {
      if (a.value === null || b.value === null) return Number(a.value === null) - Number(b.value === null);
      const x = asAmount({ value: a.value, numeric: true }),
        y = asAmount({ value: b.value, numeric: true });
      const order = x && y ? x.cmp(y) : x ? -1 : y ? 1 : a.value < b.value ? -1 : a.value > b.value ? 1 : 0;
      return args.sort === 'desc' ? -order : order;
    });
  const { sourceId, ...params } = args;
  return resultPage({ ...params, sheet: sheet.name, matched: selected.length }, rows, offset);
}

export function tableTools(sources: Source[], evidence: Evidence[]): RuntimeTool[] {
  const build = (name: string, description: string, parameters: Record<string, unknown>): RuntimeTool => ({
    name,
    description,
    parameters,
    execute: async (args) => {
      const source = sources.find((s) => s.id === args.sourceId && s.sheets);
      if (!source) throw Error('Sheet unavailable');
      const text = calculateTable(source, name, args);
      const start = 1 + evidence.filter((e) => e.sourceId === source.id).at(-1)!.locator.end;
      const row: Evidence = {
        version: 1,
        id: 'e_' + randomUUID(),
        sourceId: source.id,
        sourceHash: source.hash,
        text,
        calculation: { name, args },
        locator: { kind: 'paragraph', start, end: start, charStart: 0, charEnd: Array.from(text).length },
      };
      const result = { records: [row], nextCursor: null, hasMore: false };
      if (Buffer.byteLength(JSON.stringify(result)) > 4000) throw Error('Table output too large');
      evidence.push(row);
      return result;
    },
  });
  return [
    build(
      'inspect_table',
      '查看工作表名、列字母及数值/空缺/跳过/其他计数。默认首表。按原文nextOffset分页。',
      inspect,
    ),
    build(
      'query_table',
      '按列字母取值。可筛选、排序、分组聚合（groupBy需要aggregate）。仅统计有效数值，count计数值，avg保留8位。按结果nextOffset分页。引用返回id。',
      query,
    ),
  ];
}
