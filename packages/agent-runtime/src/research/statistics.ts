import { mentionedColumns, matchesColumns, metricTargets } from './intent.js';
import { Amount, asAmount, column, numericColumns, type Row } from './amount.js';
import type { Source } from './contracts.js';

export type Params = {
  column: string;
  sheet?: string;
  otherSheet?: string;
  keyColumn: string;
  otherKeyColumn?: string;
  otherColumn?: string;
  key?: string;
  timeColumn?: string;
  labelColumn?: string;
  groupBy?: string;
  top?: number;
  order?: string;
  filter?: { column: string; value: string };
  metric: string;
  baseRow?: number;
  currentRow?: number;
  baseColumn?: string;
  periods?: number;
  offset?: number;
};
const percent = (v: InstanceType<typeof Amount>) => v.times(100).toDecimalPlaces(8).toFixed();
const text = (r: Row, i: number) => (r.cells[i]?.skipped ? '' : (r.cells[i]?.value.trim() ?? ''));
function sheet(s: Source, name?: string) {
  const tab = s.sheets?.find((t) => (name === undefined ? t.rows.length > 0 : t.name === name));
  if (!tab || tab.rows.length < 2) throw Error('No data rows');
  const rows = tab.rows.slice(1),
    width = Math.max(...tab.rows.map((r) => r.cells.length));
  function index(letter: string) {
    const n = Array.from({ length: width }, (_, i) => column(i)).indexOf(letter);
    if (n < 0) throw Error('Unknown column');
    return n;
  }
  return { rows, index, name: tab.name };
}
// Only messages from this type may be relayed to the model. Never echo arbitrary cell contents.
export class MetricArgumentError extends Error {}

function shareRows(goal: string, rows: Row[]) {
  const clean = (s: string) => s.normalize('NFKC').replace(/[\s“”"「」]/g, '');
  const question = clean(goal);
  const separators = [...question.matchAll(/相对于?|占(?!比)/g)];
  if (separators.length !== 1 || /第?\d+行/.test(question)) return;
  const match = separators[0]!;
  const left = question.slice(0, match.index);
  const right = question.slice(match.index + match[0].length);
  // Both operands must name distinct, unique records in the same label column.
  const current: { row: number; col: number }[] = [];
  const base: typeof current = [];
  for (const row of rows) {
    row.cells.forEach((cell, col) => {
      if (!cell || cell.skipped || asAmount(cell)) return;
      const label = clean(cell.value);
      if (!label) return;
      if (left.endsWith(label) && /(?:^|求|计算|列|[，,。:])$/.test(left.slice(0, -label.length)))
        current.push({ row: row.index, col });
      if (right.startsWith(label) && /^的?(?:占比|比例|比重)/.test(right.slice(label.length)))
        base.push({ row: row.index, col });
    });
  }
  if (
    current.length !== 1 ||
    base.length !== 1 ||
    current[0]!.col !== base[0]!.col ||
    current[0]!.row === base[0]!.row
  )
    return;
  return { currentRow: current[0]!.row, baseRow: base[0]!.row, labelColumn: column(current[0]!.col) };
}

// Resolve only after source authorization. Persist the executable parameters so
// checkpoint replay never depends on natural language or the correction policy.
export function metricArguments(source: Source, args: Record<string, unknown>, goal?: string) {
  // A metric returns exactly one value. Pagination cannot change its operands.
  const { offset, ...params } = args;
  const { rows } = sheet(source, params.sheet as string | undefined);
  const numeric = numericColumns(rows);
  const bad = ['column', 'baseColumn'].filter(
    (key) => params[key] !== undefined && !numeric.includes(String(params[key])),
  );
  if (
    goal &&
    params.metric === 'share' &&
    numeric.length === 1 &&
    (params.sheet || source.sheets?.length === 1)
  ) {
    const named = mentionedColumns(goal);
    const pair = named.length === 1 && named[0] === numeric[0] && shareRows(goal, rows);
    if (pair) {
      const { baseColumn, ...rest } = params;
      return { ...rest, column: numeric[0]!, ...pair };
    }
  }
  if (bad.length) {
    const hint =
      numeric.length === 1
        ? '同列计算请省略 baseColumn，用包含表头的行号指定 baseRow 和 currentRow。'
        : '请核对列和行号。';
    throw new MetricArgumentError(
      bad.join('、') + ' 不是可计算的数值列。可用数值列为 ' + (numeric.join('、') || '无') + '。' + hint,
    );
  }
  const targets = goal ? metricTargets(goal) : [];
  if (targets.length && !targets.some((target) => matchesColumns(target, params)))
    throw new MetricArgumentError('计算列或基值列与问题不符，请按指定的列重新计算。');
  if (!validMetricPeriod(source, params, goal))
    throw new MetricArgumentError(
      '基期与本期不匹配。请核对 timeColumn 和 currentRow，省略 baseRow 重试，自动匹配上年同期、上月或上季。',
    );
  return params;
}

function entries(s: Source, name: string | undefined, key: string, col: string) {
  const table = sheet(s, name),
    k = table.index(key),
    v = table.index(col);
  const values = new Map<string, { row: number; value: ReturnType<typeof asAmount> }>();
  for (const row of table.rows) {
    const label = text(row, k);
    if (!label || values.has(label)) throw Error('Ambiguous join key');
    values.set(label, { row: row.index, value: asAmount(row.cells[v]) });
  }
  return values;
}
function compare(s: Source[], p: Params) {
  const a = entries(s[0]!, p.sheet, p.keyColumn, p.column),
    b = entries(s[1]!, p.otherSheet, p.otherKeyColumn ?? p.keyColumn, p.otherColumn ?? p.column);
  const keys = [...new Set([...a.keys(), ...b.keys()])].filter((key) => p.key === undefined || p.key === key);
  return keys.map((key) => {
    const left = a.get(key),
      right = b.get(key);
    return {
      key,
      leftRow: left?.row,
      rightRow: right?.row,
      left: left?.value?.toFixed() ?? null,
      right: right?.value?.toFixed() ?? null,
      value: left?.value && right?.value ? right.value.minus(left.value).toFixed() : null,
    };
  });
}
function period(value: string) {
  const m = /^(\d{4})(?:(?:年|[-/.]?)(?:Q([1-4])|(\d{1,2})(?:月|[-/.](\d{1,2}))?))?年?$/i.exec(value);
  if (!m) return;
  const year = Number(m[1]),
    unit = m[2] ? 4 : m[3] ? 12 : 1,
    n = Number(m[2] ?? m[3] ?? 1);
  if (n < 1 || n > unit) return;
  if (m[4]) {
    const date = new Date(Date.UTC(year, n - 1, Number(m[4])));
    if (date.getUTCMonth() !== n - 1 || date.getUTCDate() !== Number(m[4])) return;
    return { unit: 0, value: date.getTime() };
  }
  return { unit, value: year * unit + n };
}
function priorPeriod(current: Row, axis: number, metric: string) {
  const t = period(text(current, axis));
  if (!t?.unit || (metric === 'mom' && t.unit !== 12) || (metric === 'qoq' && t.unit !== 4)) return;
  return { unit: t.unit, value: t.value - (metric === 'yoy' ? t.unit : 1) };
}

// Apply the same calendar rule to explicit rows on new calls and resumed
// citations. Keep replay of existing snapshots independent of current policy.
export function validMetricPeriod(source: Source, args: Record<string, unknown>, goal = '') {
  const p = args as Params;
  if (!['yoy', 'mom', 'qoq'].includes(p.metric)) return true;
  const years = goal.match(/(?<!\d)\d{4}(?!\d)/g);
  const year = years?.length === 1 && /\d{4}\s*年/.test(goal) ? years[0] : undefined;
  if (!p.baseRow && !year) return true;
  const { rows, index } = sheet(source, p.sheet);
  const axis = p.timeColumn ? index(p.timeColumn) : 0;
  const current = p.currentRow ? rows.find((r) => r.index === p.currentRow) : rows.at(-1);
  if (!current || (year && !text(current, axis).startsWith(year))) return false;
  if (!p.baseRow) return true;
  const base = rows.find((r) => r.index === p.baseRow);
  if (!base) return false;
  const expected = priorPeriod(current, axis, p.metric);
  const actual = period(text(base, axis));
  return !!expected && actual?.unit === expected.unit && actual.value === expected.value;
}

export function statistics(name: string, s: Source[], p: Params) {
  if (name === 'compare_tables') return compare(s, p);
  const { rows, index } = sheet(s[0]!, p.sheet);
  const col = index(p.column);
  if (name === 'calculate_metrics') {
    const current = p.currentRow ? rows.find((r) => r.index === p.currentRow) : rows.at(-1);
    if (!current) throw new MetricArgumentError('currentRow 不存在，请使用包含表头的原表行号。');
    const baseCol = p.baseColumn ? index(p.baseColumn) : col;
    let base = p.baseRow ? rows.find((r) => r.index === p.baseRow) : baseCol !== col ? current : rows[0];
    const axis = p.timeColumn ? index(p.timeColumn) : 0;
    if (!p.baseRow && baseCol === col && ['yoy', 'mom', 'qoq'].includes(p.metric)) {
      const expected = priorPeriod(current, axis, p.metric);
      if (!expected) throw new MetricArgumentError('无法识别本期，请核对时间列和指标。');
      const candidates = rows.filter((row) => {
        const v = period(text(row, axis));
        return v?.unit === expected.unit && v.value === expected.value;
      });
      if (candidates.length !== 1)
        throw new MetricArgumentError('无法定位唯一的可比基期，请核对期间和行号。');
      base = candidates[0];
    }
    if (!base) throw new MetricArgumentError('baseRow 不存在，请使用包含表头的原表行号。');
    if (base === current && baseCol === col)
      throw new MetricArgumentError('分子分母不能取同一单元格，请核对 baseRow 和 currentRow。');
    const a = asAmount(base.cells[baseCol]),
      b = asAmount(current.cells[col]);
    if (!a || !b) throw new MetricArgumentError('所选单元格缺少可计算数值，请检查 baseRow 和 currentRow。');
    if (a.isZero()) throw new MetricArgumentError('分母为零，无法计算。请保留缺口，不得改用其他基数。');
    let ratio = b.div(a);
    const start = period(text(base, axis)),
      end = period(text(current, axis));
    const years =
      start && end && start.unit === end.unit && start.unit > 0
        ? (end.value - start.value) / start.unit
        : undefined;
    const periods = p.periods ?? years ?? rows.indexOf(current) - rows.indexOf(base);
    if (p.metric === 'cagr') {
      if (periods <= 0 || a.lte(0) || b.lt(0)) throw Error('Undefined compound rate');
      ratio = ratio.pow(new Amount(1).div(periods));
    }
    // Only include labels selected by the call or resolved from the question.
    // Older stored calculations omit this selector and replay byte-for-byte.
    const label = p.labelColumn ? index(p.labelColumn) : undefined;
    return [
      {
        metric: p.metric,
        ...(label !== undefined
          ? {
              baseLabel: text(base, label).slice(0, 64),
              currentLabel: text(current, label).slice(0, 64),
            }
          : {}),
        baseRow: base.index,
        currentRow: current.index,
        base: a.toFixed(),
        current: b.toFixed(),
        periods: p.metric === 'cagr' ? periods : undefined,
        unit: '%',
        value: percent(p.metric === 'share' ? ratio : ratio.minus(1)),
      },
    ];
  }
  if (name === 'rank_records') {
    const group = p.groupBy ? index(p.groupBy) : -1,
      label = p.labelColumn ? index(p.labelColumn) : 0;
    const filter = p.filter ? index(p.filter.column) : -1;
    const groups = new Map<
      string,
      Array<{ row: number; value: InstanceType<typeof Amount>; label: string }>
    >();
    for (const row of rows) {
      if (p.filter && text(row, filter) !== p.filter.value) continue;
      const n = asAmount(row.cells[col]);
      if (!n) continue;
      const key = group < 0 ? '' : text(row, group);
      const list = groups.get(key) ?? [];
      list.push({ row: row.index, value: n, label: text(row, label) });
      groups.set(key, list);
    }
    return [...groups].flatMap(([group, list]) => {
      list.sort((a, b) => a.value.cmp(b.value));
      const positions = new Map<string, number>();
      list.forEach((entry, i) => {
        if (!positions.has(entry.value.toFixed())) positions.set(entry.value.toFixed(), i);
      });
      let rank = 0;
      if (p.order !== 'asc') list.sort((a, b) => b.value.cmp(a.value));
      return list.slice(0, p.top ?? 10).map(({ row, label, value }, i) => {
        if (!i || !value.eq(list[i - 1]!.value)) rank = i + 1;
        return {
          group,
          label,
          row,
          value: value.toFixed(),
          rank,
          percentile: percent(new Amount(positions.get(value.toFixed())!).div(Math.max(1, list.length - 1))),
        };
      });
    });
  }
  const axis = p.timeColumn ? index(p.timeColumn) : 0;
  const series = rows
    .map((row) => {
      const time = text(row, axis),
        t = period(time),
        v = asAmount(row.cells[col]);
      if (!v || !t) throw Error('Invalid period or observation');
      return { time, t, v, row: row.index };
    })
    .sort((a, b) => a.t.value - b.t.value);
  if (
    series.length < 2 ||
    series.some((r, i) => r.t.unit !== series[0]!.t.unit || r.t.value === series[i - 1]?.t.value)
  )
    throw Error('Ambiguous series');
  const values = series.map((r) => r.v),
    avg = Amount.sum(...values).div(values.length);
  const variance = Amount.sum(...values.map((v) => v.minus(avg).pow(2))).div(values.length);
  const delta = values.at(-1)!.minus(values[0]!);
  const summary = {
    direction: delta.isPositive() && !delta.isZero() ? '上升' : delta.isZero() ? '持平' : '下降',
    peak: Amount.max(...values).toFixed(),
    low: Amount.min(...values).toFixed(),
    delta: delta.toFixed(),
  };
  return [
    summary,
    ...series.map(({ row, time, v }, i) => {
      const left = values[i - 1],
        right = values[i + 1];
      return {
        row,
        time,
        value: v.toFixed(),
        turn:
          left && right
            ? v.gt(left) && v.gt(right)
              ? 'peak'
              : v.lt(left) && v.lt(right)
                ? 'trough'
                : undefined
            : undefined,
        anomaly: !variance.isZero() && v.minus(avg).pow(2).gte(variance.times(4)),
      };
    }),
  ];
}
