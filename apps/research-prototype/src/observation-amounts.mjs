// A comparison veto can come from material that cannot be shown as a quote.
// Older jobs only recorded the visible conflict, or an insufficient outcome.
export function comparisonNotice(comparison) {
  if (comparison?.conflictPeriod === 'previous') return '上期结算记录有冲突，暂无法检验原判断';
  if (comparison?.conflictPeriod || comparison?.conflict) return '本期结算记录有冲突，暂无法检验原判断';
  if (comparison?.direction === 'not-comparable') return '两期材料不可直接比较，需核对结算版本和范围';
  if (comparison?.direction === 'insufficient') return '证据不足，暂无法比较两期记录';
  return '';
}

// Only accept decimal fields supplied by the server. Use ten-thousandths
// for the local what-if calculation and floating point only for chart layout.
const valid = value => typeof value === 'string' && /^-?\d{1,16}(?:\.\d{1,4})?$/.test(value);
const unsigned = value => valid(value) && !value.startsWith('-');
function units(value) {
  const [whole, part = ''] = value.split('.');
  return BigInt(whole + part.padEnd(4, '0'));
}
function amount(value) {
  const digits = (value < 0n ? -value : value).toString().padStart(5, '0');
  const fraction = digits.slice(-4).replace(/0+$/, '');
  return (value < 0n ? '-' : '') + digits.slice(0, -4) + (fraction ? '.' + fraction : '');
}
function signed(value) {
  return (value > 0n ? '+' : '') + amount(value).replace(/^-/, '−');
}

function changeLabel(percent) {
  if (percent === null) return '基期为零，不计算环比';
  const rate = Number(percent);
  if (rate !== 0 && Math.abs(rate) < 0.01) return '环比' + (rate < 0 ? '下降' : '上升') + '不足 0.01%';
  return '环比 ' + rate.toLocaleString('zh-CN', { signDisplay: 'exceptZero', maximumFractionDigits: 2 }) + '%';
}

export function quarterlyAmounts(comparison) {
  const pair = comparison?.amounts;
  if (!pair || comparisonNotice(comparison) || !comparison.previous || !comparison.current ||
    !['supports', 'weakens', 'flat'].includes(comparison.direction)) return null;
  const { previous, current, delta, percent, unit } = pair;
  const rows = [previous, current];
  if (!unit || rows.some(row => !row?.period || !unsigned(row.amount)) || !valid(delta)) return null;
  const base = units(previous.amount);
  const difference = units(current.amount) - base;
  if (difference !== units(delta)) return null;
  if (base === 0n ? percent !== null : typeof percent !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(percent)) return null;
  const max = Math.max(...rows.map(row => Number(row.amount)));
  return {
    unit, delta: signed(difference) + ' ' + unit, change: changeLabel(percent),
    rows: rows.map(row => ({ ...row, width: max ? Number(row.amount) / max * 100 : 0 })),
  };
}

export function costSteps(data, index, trial) {
  const { period, unit, received, expenses, balance } = data ?? {};
  if (!period || !unit || !unsigned(received) || !valid(balance) || !Array.isArray(expenses) ||
    !expenses[index] || expenses.some(item => !item?.name || !unsigned(item.amount)) ||
    (trial !== undefined && !unsigned(trial))) return null;
  const income = units(received);
  const costs = expenses.map(item => units(item.amount));
  const original = costs[index];
  const net = units(balance);
  if (costs.reduce((total, n) => total - n, income) !== net) return null;
  const limit = net + original;
  if (trial !== undefined) costs[index] = units(trial);
  let end = income;
  const steps = [{ name: '新增实收', from: 0n, to: income }];
  for (const [i, value] of costs.entries()) {
    steps.push({ name: expenses[i].name, from: end, to: end - value });
    end -= value;
  }
  steps.push({ name: '收支差额', from: 0n, to: end });
  const min = end < 0n ? end : 0n;
  const position = value => Number(value - min) / (Number(income - min) || 1) * 100;
  return {
    zero: position(0n),
    balance: amount(end),
    hypothetical: original !== costs[index],
    limit: limit < 0n ? null : amount(limit),
    rows: steps.map(({ name, from, to }) => ({
      name, label: signed(to - from), left: Math.min(position(from), position(to)),
      width: Math.abs(position(from) - position(to)),
    })),
  };
}
