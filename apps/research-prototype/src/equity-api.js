export function parseSymbols(input, maximum = 10) {
  const symbols = [...new Set(String(input).trim().toUpperCase().split(/[\s,，;；]+/).filter(Boolean))];
  if (symbols.some(symbol => !/^[A-Z][A-Z0-9.-]{0,9}$/.test(symbol))) throw new Error('请输入有效股票代码，以逗号或空格分隔。');
  if (symbols.length > maximum) throw new Error(`本次最多支持 ${maximum} 个股票代码。`);
  return symbols;
}

export const isEquityRunning = state => Boolean(state?.busy || state?.activeJob?.status === 'loading');
export function marketReturnPair(row, days) {
  const key=`${days}d`;
  return {value:row.returns?.[key]??null,relative:row.relativeToSpy?.[key]??null};
}
export function refreshProgress(job) {
  const reasons={PERMISSION_DENIED:'供应商权限不足或免费接口未开放',RATE_LIMIT:'供应商限流，已停止',QUOTA_EXHAUSTED:'本应用今日行情额度已用完',HTTP_BUDGET:'本轮数据请求预算已用完',RECORD_FAILED:'证据保存失败，已停止',MISSING_SEC_USER_AGENT:'缺少SEC联系标识'};
  const errors=(job.errors??[]).map(e=>`${e.symbol}：${reasons[e.code]??e.code}`).join('；');
  return `已完成：${job.completed?.join('、')||'尚无'}。剩余：${job.remaining?.join('、')||'无'}。${errors||job.error||''}`;
}

export function createEquityApi(fetcher = (...args) => fetch(...args)) {
  async function request(path, body, signal) {
    const response = await fetcher(`/api/equity/${path}`, {
      signal,
      ...(body === undefined ? {} : {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-ledgerscout-client': 'web' },
        body: JSON.stringify(body),
      }),
    });
    let value;
    try { value = await response.json(); }
    catch { throw new Error('美股研究服务尚未连接，无法读取真实数据。'); }
    if (!response.ok) throw new Error(typeof value?.error === 'string' ? value.error : `本地服务请求失败（${response.status}）`);
    return value;
  }
  return {
    state: signal => request('state', undefined, signal),
    summary: signal => request('state?view=summary', undefined, signal),
    sessions: (before, signal) => request('sessions?' + new URLSearchParams({before}), undefined, signal),
    session: (id, before, signal) => request('sessions/' + encodeURIComponent(id)
      + (before ? '?' + new URLSearchParams({before}) : ''), undefined, signal),
    comparison(symbol, peers, frequency, signal, assumedCap) {
      const query = new URLSearchParams({ symbol, frequency });
      for (const peer of peers) query.append('peer', peer);
      if (assumedCap != null) query.set('assumedCap', String(assumedCap));
      return request(`comparison?${query}`, undefined, signal);
    },
    pool: symbols => request('pool', { symbols }),
    refresh: body => request('refresh', body),
    screen: body => request('screen', body),
    research: body => request('research', body),
    cancel: jobId => request('cancel', { jobId }),
    resume: (sessionId, runId) => request('resume', { sessionId, runId }),
    evidence: (jobId, queryId, offset = 0) => request(`evidence/${encodeURIComponent(jobId)}/${encodeURIComponent(queryId)}?offset=${offset}`),
  };
}

export const equityApi = createEquityApi();

export const screenFields = {
  revenueGrowth: { label: '单季收入同比增速', unit: '%', percent: true },
  netMargin: { label: '单季净利润率', unit: '%', percent: true },
  revenue: { label: '单季收入', unit: 'USD' },
  netIncome: { label: '单季净利润', unit: 'USD' },
  operatingCashFlow: { label: '单季经营现金流', unit: 'USD' },
  capex: { label: '单季资本支出', unit: 'USD' },
  freeCashFlow: { label: '单季自由现金流', unit: 'USD' },
  revenueTtm: { label: '过去 12 个月收入', unit: 'USD' },
  netIncomeTtm: { label: '过去 12 个月净利润', unit: 'USD' },
  operatingCashFlowTtm: { label: '过去 12 个月经营现金流', unit: 'USD' },
  capexTtm: { label: '过去 12 个月资本支出', unit: 'USD' },
  freeCashFlowTtm: { label: '过去 12 个月自由现金流', unit: 'USD' },
  cash: { label: '期末现金', unit: 'USD' },
  assets: { label: '期末资产', unit: 'USD' },
  liabilities: { label: '期末负债', unit: 'USD' },
  dilutedEps: { label: '单季稀释每股收益', unit: 'USD/股' },
  pe: { label: '市盈率', unit: '倍' },
  return1d: { label: '1交易日价格涨跌幅', unit: '%', percent: true },
  return5d: { label: '5交易日价格涨跌幅', unit: '%', percent: true },
  priceReturn21: { label: '21交易日价格涨跌幅', unit: '%', percent: true },
  return63d: { label: '63交易日价格涨跌幅', unit: '%', percent: true },
};

// Historical answers can still refer to a fiscal year under a legacy field name.
export function metricLabel(field, period) {
  const label = screenFields[field]?.label ?? field;
  if (!label.startsWith('单季')) return label;
  const [start, end] = (period ?? '').split('/');
  const days = (Date.parse(end) - Date.parse(start)) / 86400000 + 1;
  return days >= 70 && days <= 110 ? label : label.slice(2);
}
export function periodLabel(period) {
  if (!period || period === 'unavailable') return '期间未取得';
  return period.replace(/^(\d{4}-\d\d-\d\d)\/(\d{4}-\d\d-\d\d)$/, '$1 至 $2');
}
const reasons = new Map([
  ['Four continuous coherent quarters unavailable.', '缺少连续四个同口径财季的数据。'],
  ['Matching four-quarter cash flows unavailable.', '现金流与资本支出未能对齐连续四季。'],
  ['Matching-period cash flow and nonnegative capital expenditures unavailable.', '缺少同一季度的经营现金流或有效资本支出。'],
  ['Matching-period positive revenue and net income unavailable.', '缺少同一季度的正收入或净利润。'],
  ['Comparable prior-year positive revenue unavailable.', '缺少上年同期可比的正收入。'],
  ['Compatible diluted EPS share/split basis has not been verified.', '稀释每股收益与价格的拆股口径尚未核实。'],
  ['P/E unavailable for nonpositive earnings.', '收益非正，无法计算市盈率。'],
  ['Snapshot is stale or has an invalid acquisition timestamp.', '快照已过期或获取时间异常，请更新。'],
  ['Verified split-adjusted stock price cache is missing or stale.', '拆股复权行情缺失或过期，请更新。'],
  ['Verified split-adjusted closes for the required trading sessions are unavailable.', '缺少所需交易日的拆股复权收盘价。'],
]);
export function metricReason(reason = '') {
  const match = /^([A-Za-z0-9]+): (.+)$/.exec(reason);
  const text = match?.[2] ?? reason;
  const label = match && screenFields[match[1]]?.label;
  return (label ? label + ' · ' : '') + (reasons.get(text) ?? text);
}
