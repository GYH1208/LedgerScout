const DAY = 86_400_000;
const available = cell => Number.isFinite(cell.value) && Boolean(cell.basis);

// Keep every reported period selectable. Only like-for-like SEC concepts share a scale.
export function buildTrend(history, field, frequency, selectedEnd) {
  const periods = history.map(({ start, end, metrics }) => ({ start, end, cell: metrics[field] }))
    .sort((a, b) => a.end.localeCompare(b.end));
  const selected = periods.find(p => p.end === selectedEnd) ?? periods.at(-1);
  const reference = selected && available(selected.cell) ? selected : periods.findLast(p => available(p.cell));
  const values = periods.map(({ cell }) => available(cell) && cell.basis === reference?.cell.basis ? cell.value : null);
  const valid = values.filter(Number.isFinite);
  const high = Math.max(0, ...valid), low = Math.min(0, ...valid);
  const y = value => high === low ? 50 : (high - value) / (high - low) * 100;
  const points = periods.map((period, i) => {
    const previous = periods[i - 1];
    const gap = i > 0 && Date.parse(period.start) - Date.parse(previous.end) !== DAY;
    const change = frequency === 'quarterly' ? period.cell.qoq : period.cell.yoy;
    const connect = field === 'netMargin' && !gap && values[i - 1] != null && values[i] != null
      && change?.baseEnd === previous.end && Number.isFinite(change.value);
    return { ...period, gap, connect, otherBasis: available(period.cell) && values[i] == null,
      y: values[i] == null ? null : y(values[i]) };
  });
  return { points, selected, zero: y(0), basisEnd: reference?.end };
}
