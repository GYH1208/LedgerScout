import type { Decimal } from 'decimal.js';
import { Amount, asAmount, column, type Sheet } from '../../agent-runtime/src/research/amount.js';
export type { Cell, Row, Sheet } from '../../agent-runtime/src/research/amount.js';
export type ParsedUpload = { text?:string; sheets?:Sheet[]; warnings:string[] };

export function summarizeTables(sheets: Sheet[]) {
  const summaries: string[] = [], records: string[] = [];
  let bytes = 0;
  function append(target: string[], line: string) {
    bytes += Buffer.byteLength(line) + 2;
    if (bytes > 512 * 1024) throw Error('limit');
    // Pack adjacent lines into readable chunks without splitting a row between citations.
    const previous = target.at(-1);
    if (previous && Buffer.byteLength(previous) + Buffer.byteLength(line) < 1450)
      target[target.length - 1] = previous + '\n' + line;
    else target.push(line);
  }
  for (const { name, rows } of sheets) {
    const [header, ...data] = rows;
    if (!header) continue;
    const sheet = JSON.stringify(name);
    const columns = new Set<number>();
    const unique = new Set<string>();
    for (const row of rows) {
      const entries: string[] = [];
      row.cells.forEach((cell, i) => {
        if (!cell) return;
        columns.add(i);
        entries.push(column(i) + '=' + (cell.skipped ? '已跳过' : JSON.stringify(cell.value)));
      });
      if (row !== header) unique.add(entries.join(' '));
      let line = '';
      const prefix = '原始行 ' + sheet + ' 第' + row.index + '行' + (row === header ? '（表头）' : '') + ' ';
      for (const entry of entries) {
        if (line && Buffer.byteLength(line + entry) > 1120) {
          append(records, prefix + line);
          line = '';
        }
        line += (line ? ' ' : '') + entry;
      }
      append(records, prefix + line);
    }
    append(summaries, '程序汇总 ' + sheet + '，表头第' + header.index + '行，数据 ' + data.length +
      ' 行，重复行 ' + (data.length - unique.size) + '（按已提取值，不去重）。按列统计可见非空行中的十进制数，' +
      '缺失、非数字文本、日期、百分比格式、公式及错误不计入数值。平均值为合计除以数值个数，保留至多 8 位小数。' +
      '未识别单位、编号或合计行，请核对原始行。');
    for (const index of [...columns].sort((a, b) => a - b)) {
      const label = header.cells[index]?.value || '';
      let sum = new Amount(0), min: Decimal | undefined, max: Decimal | undefined;
      let count = 0, missing = 0;
      for (const row of data) {
        const cell = row.cells[index];
        if (!cell || !cell.value.trim() && !cell.skipped) { missing++; continue; }
        const value = asAmount(cell);
        if (!value) continue;
        count++;
        sum = sum.plus(value);
        if (!min || min.gt(value)) min = value;
        if (!max || max.lt(value)) max = value;
      }
      const range = data.length ? '（' + column(index) + data[0]!.index + '–' + column(index) + data.at(-1)!.index + '）' : '';
      append(summaries, '程序汇总 ' + sheet + ' ' + column(index) + '列 ' + JSON.stringify(label) + range +
        '，数值 ' + count + '，缺失 ' + missing + '，其他 ' + (data.length - count - missing) +
        (count ? '，合计 ' + sum + '，平均值 ' + sum.div(count).toDecimalPlaces(8) +
          '，最小值 ' + min + '，最大值 ' + max : ''));
    }
  }
  return [...summaries, ...records].join('\n\n');
}
