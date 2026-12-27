import type { Passage } from './equity-passages.js';

const metrics = [
  [
    /^income from operations$|^operating (income|profit)$/i,
    /经营利润|营业利润|income from operations|operating (income|profit)/i,
  ],
  [/^net (income|earnings)$/i, /净利润|净收益|net (income|earnings)/i],
  [/^other income.*net$/i, /其他(?:收支|收入|损益)|非经营损益|other income/i],
  [/^revenues?$/i, /营收|收入|revenues?/i],
] as const;
const months = 'january february march april may june july august september october november december'.split(
  ' ',
);
type Row = {
  label: string;
  metric?: RegExp;
  month: number;
  previous: number;
  current: number;
  unit: number;
  id: string;
};
type Delta = { row: Row; base: number; relation: '同比' | '环比' };

/** Take only the first two single-quarter cells from an explicitly dated
 * statement. Neither YTD cells nor numbers in the prose are operands. */
function statementRows(p: Passage): Row[] {
  const lines = p.text
    .split('\n')
    .map((s) => s.trim())
    .filter((s) => s && s !== '$');
  const slot = lines.findIndex((s) => /^three months ended$/i.test(s));
  if (slot < 0 || slot > 6) return [];
  const header = lines.slice(0, slot).join(' ');
  const units = /in (millions|thousands|billions)\b/i.exec(header)?.[1]?.toLowerCase();
  const segment = /segment operating (income|loss|profit)/i.test(header);
  if (!units || (!segment && !/statements? of (income|operations|earnings)/i.test(header))) return [];
  const years = lines.findIndex((line, i) => i > slot && i <= slot + 6 && /^20\d\d$/.test(line));
  const dates = lines
    .slice(slot + 1, years)
    .join(' ')
    .toLowerCase();
  const month = months.findIndex((m) => dates.includes(m + ' '));
  const year = Number(lines[years + 1]);
  if (years < 0 || month < 0 || Number(lines[years]) + 1 !== year) return [];
  const unit = units === 'millions' ? 1e6 : units === 'billions' ? 1e9 : 1e3;
  const amount = (s: string) =>
    /^\(?-?\d[\d,]*(?:\.\d+)?\)?$/.test(s)
      ? Number(s.replaceAll(',', '').replace('(', '-').replace(')', ''))
      : NaN;
  const rows: Row[] = [];
  for (let i = years + 2; i + 2 < lines.length; i++) {
    const label = lines[i]!.toLowerCase();
    const metric = metrics.find(([name]) => name.test(label))?.[1];
    if (!metric && (!segment || !/^[a-z]/i.test(label))) continue;
    const previous = amount(lines[i + 1]!),
      current = amount(lines[i + 2]!);
    if (Number.isFinite(previous) && Number.isFinite(current))
      rows.push({ id: p.queryId, label, metric, month: year * 12 + month, previous, current, unit });
  }
  return rows;
}

export function quarterlyChanges(quoted: Passage[], text: string) {
  const rows = quoted.flatMap(statementRows);
  const deltas: Delta[] = rows.map((row) => ({ row, base: row.previous, relation: '同比' }));
  for (const row of rows) {
    const prior = rows.find(
      (p) => p.id !== row.id && p.label === row.label && p.unit === row.unit && row.month - p.month === 3,
    );
    if (prior) deltas.push({ row, base: prior.current, relation: '环比' });
  }

  // Both endpoints and the comparison must be stated in the clause. A
  // matching number elsewhere in the filing cannot justify an arithmetic claim.
  function calculated(at: number, unit: number | 'percent'): number[] {
    const before = text.slice(0, at);
    const clause = before.split(/[。；;!?]/).at(-1)!;
    const relation = before.match(/同比|环比|(?:上年|去年|20\d\d\s*年)\s*同期/g)?.at(-1);
    const values = Array.from(clause.matchAll(/[-+]?\d[\d,]*(?:\.\d+)?/g), (m) =>
      Number(m[0].replaceAll(',', '')),
    );
    const direction = clause
      .slice(-24)
      .match(/增长|增加|上升|升至|提高|减少|下降|降低|下滑|降至|变动/g)
      ?.at(-1);
    if (!direction || !relation || /累计|前[六九]个?月/.test(clause)) return [];
    const result: number[] = [];
    for (const { row, base, relation: period } of deltas) {
      if ((relation === '环比') !== (period === '环比')) continue;
      if (
        row.metric
          ? !row.metric.test(clause)
          : !clause.toLowerCase().includes(row.label) || !metrics[0][1].test(clause)
      )
        continue;
      if (!values.includes(base) || !values.includes(row.current)) continue;
      if (
        /(?:从|由).{0,55}(?:升至|降至|转为|增至|降到)/.test(clause) &&
        values.indexOf(base) > values.indexOf(row.current)
      )
        continue;
      const delta = row.current - base;
      const isDecrease = /减少|下降|降低|下滑|降至/.test(direction);
      if (direction !== '变动' && delta < 0 !== isDecrease) continue;
      if (unit === 'percent' && base <= 0) continue;
      const value = unit === 'percent' ? (delta / base) * 100 : (delta * row.unit) / unit;
      result.push(value);
      if (direction !== '变动') result.push(Math.abs(value));
    }
    return result;
  }

  const contradiction = deltas.some(({ row, base, relation }) => {
    if (relation !== '环比' || row.current >= base || !row.metric) return false;
    return text
      .split(/[。；，,]/)
      .some(
        (s) =>
          !s.includes('同比') &&
          row.metric!.test(s) &&
          /(?:均|都)?(?:未|没有)(?:出现|发生)?(?:下滑|下降|减少)/.test(s),
      );
  });
  // A year-ago column cannot explain a quarter-on-quarter change by itself.
  const missingQuarter = rows.length > 0 && !deltas.some(d => d.relation === '环比') &&
    !quoted.some(p => /sequential|quarter.over.quarter|(?:previous|prior) quarter|环比/i.test(p.text)) &&
    text.split(/[。！？]/).some(sentence =>
      /同比|(?:上年|去年)同期/.test(sentence) &&
      /环比(?:出现|有所|明显|大幅|小幅)?(?:下降|减少|回落|增长|上升|增加|下滑)/.test(sentence) &&
      !/无法|不足|未能|不能|未披露|缺少|不代表/.test(sentence));
  return { calculated, contradiction, missingQuarter };
}
