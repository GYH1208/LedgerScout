import { Decimal } from 'decimal.js';

export type Cell = { value: string; numeric?: boolean; skipped?: boolean };
export type Row = { index: number; cells: Cell[] };
export type Sheet = { name: string; rows: Row[] };

// Enough precision for 5,000 unlike decimals. Only averages need rounding.
export const Amount = Decimal.clone({ precision: 100, rounding: Decimal.ROUND_HALF_UP });
export function asAmount(cell?: Cell) {
  if (!cell?.numeric || cell.skipped) return;
  const value = cell.value.trim();
  if (value.length > 48 || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d{1,2})?$/i.test(value)) return;
  const number = new Amount(value);
  if (number.e <= 39 && number.decimalPlaces() <= 40) return number;
}
export function numericColumns(rows: Row[]) {
  const names = new Set<string>();
  for (const row of rows) {
    row.cells.forEach((cell, i) => {
      if (cell.numeric && asAmount(cell)) names.add(column(i));
    });
  }
  return [...names];
}
export function column(index: number): string {
  return (index >= 26 ? column(Math.floor(index / 26) - 1) : '') + String.fromCharCode(65 + (index % 26));
}
