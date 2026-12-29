import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { equityApi } from './equity-api.js';
import { buildTrend } from './equity-trend.mjs';
import './equity-comparison.css';

const LABELS = {
  revenue: '收入', netIncome: '净利润', netMargin: '净利率',
  operatingCashFlow: '经营现金流', capex: '资本支出', freeCashFlow: '自由现金流',
};
const number = value => Number.isFinite(value)
  ? value.toLocaleString('zh-CN', { maximumFractionDigits: 2, minimumFractionDigits: 2 }) : '—';
const scaled = value => !Number.isFinite(value) ? '—' : value !== 0 && Math.abs(value) < 500000
  ? (value > 0 ? '<0.005' : '>-0.005') : number(value / 1e8);
const amount = value => Number.isFinite(value) ? scaled(value) + ' 亿美元' : '—';
const time = value => Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString('zh-CN', {
  timeZone: 'Asia/Shanghai', hour12: false,
}) : '未取得';

function Valuation({ symbol, data, onEstimate }) {
  const [draft, setDraft] = useState(() => data.assumption ? String(data.assumption / 1e8) : '');
  const [message, setMessage] = useState('');
  const { cap, assumption, fcf, revenue } = data;
  const warnings = [data.gap, !assumption && data.capGap].filter(Boolean);
  function estimate(event) {
    event.preventDefault();
    const value = Math.round(Number(draft) * 1e8);
    if (!/^\d+(?:\.\d{1,8})?$/.test(draft.trim()) || !Number.isSafeInteger(value) || value <= 0) {
      setMessage('请输入大于零的市值，最多保留八位小数。');
      return;
    }
    setMessage('');
    onEstimate(value);
  }
  return <section className="eq-card eq-valuation">
    <h2>{symbol} · 估值情景</h2>
    <p className="eq-muted">使用最近连续四个单季（TTM），不随下方报告期切换。FMP 总市值缺少交易日，只作情景输入。</p>
    <div className="eq-valuation-basis">
      <div><span>总市值 · {assumption ? '手填假设' : 'FMP 公司资料'}</span>
        <strong>{amount(assumption ?? cap?.value)}</strong>
        <small>{assumption ? '仅本次试算' : '获取于 ' + time(cap?.fetchedAt)}</small></div>
      <div><span>收入 · TTM</span><strong>{amount(revenue.value)}</strong><small>{revenue.period || revenue.reason}</small></div>
      <div><span>自由现金流 · TTM</span><strong>{amount(fcf.value)}</strong><small>{fcf.period || fcf.reason}</small></div>
    </div>
    {warnings.length > 0 && <div className="eq-warning">
      {warnings.join('。')}。{!assumption && (fcf.value != null || revenue.value != null) && '可输入假设市值试算。'}
    </div>}
    <form className="eq-inline" onSubmit={estimate}>
      <label>假设总市值（亿美元）
        <input inputMode="decimal" value={draft} onChange={e => setDraft(e.target.value)} placeholder="输入正数" />
      </label>
      <button className="eq-button" type="submit">试算</button>
      {assumption && <button className="eq-link" type="button" onClick={() => { setDraft(''); setMessage(''); onEstimate(null); }}>清除假设</button>}
    </form>
    {message && <p className="eq-error" role="alert">{message}</p>}
    {assumption && <p className="eq-context">以下仅为手填市值情景。财务数据沿用所选快照，假设不保存。</p>}
    <div className="eq-valuation-grid">{[
      ['ps', '市销率', '市值 ÷ 收入'], ['pFcf', 'P/FCF', '市值 ÷ 自由现金流'],
      ['fcfYield', '自由现金流收益率', '自由现金流 ÷ 市值'], ['pe', '市盈率', '股价 ÷ 稀释每股收益'],
    ].map(([field, label, formula]) => <div key={field}>
      <span>{label}</span>
      <strong>{data[field].value == null ? '—' : number(data[field].value) + (field === 'fcfYield' ? '%' : ' 倍')}</strong>
      <small>{formula}</small>{data[field].reason && !warnings.includes(data[field].reason)
        && <small className="eq-warning-text">{data[field].reason}</small>}
    </div>)}</div>
    <details><summary>查看时间与原始依据</summary>
      <p>单独列示的 Twelve Data 拆股复权收盘日为 {data.priceDate || '未取得'}，获取于 {time(data.priceFetchedAt)}。{data.priceStale && '行情缺失、过早或时间异常。'}情景计算不使用股价推算股本。</p>
      {cap && <p>FMP 总市值 {amount(cap.value)} · {time(cap.fetchedAt)} · {data.capGap || '未提供交易日'}<br />{cap.sourceId}</p>}
      {[...revenue.sources, ...fcf.sources].map(source => <p className="eq-mono" key={source}>{source}</p>)}
    </details>
  </section>;
}

const metricValue = (field, value) => field === 'netMargin' ? number(value) + '%' : scaled(value);

function Value({ field, cell, showUnit = false }) {
  if (!Number.isFinite(cell.value) || !cell.basis) return <><b>—</b>
    <small className="eq-warning-text">{cell.reason || '缺少可核验数据'}</small></>;
  const margin = field === 'netMargin';
  return <><b>{metricValue(field, cell.value)}{showUnit && !margin && ' 亿美元'}</b>
    {['yoy', 'qoq'].map(key => {
      const change = cell[key];
      if (!change) return null;
      return <small key={key} title={change.baseEnd ? '基期截至 ' + change.baseEnd : undefined}>
        {key === 'yoy' ? '同比 ' : '环比 '}{change.value == null ? change.reason :
          (change.value > 0 ? '+' : '') + number(change.value) + (margin ? ' 个百分点' : '%')}
      </small>;
    })}
  </>;
}

function TrendPlot({ trend, field, onSelect, radioRef }) {
  const { points, zero, selected } = trend;
  const name = useId(), scroller = useRef(null);
  const margin = field === 'netMargin';
  useLayoutEffect(() => {
    // Fit complete periods: a clipped leading minus sign reverses the meaning
    // of the first visible label. Keep the selected radio on screen on resize.
    const box = scroller.current;
    function fit() {
      if (!box.clientWidth) return;
      const labels = Array.from(box.querySelectorAll('.eq-trend-value'), node => node.scrollWidth);
      const count = Math.max(1, Math.floor(box.clientWidth / Math.max(70, ...labels.map(n => n + 22))));
      box.style.setProperty('--visible', count);
      box.dataset.scrollable = String(points.length > count);
      const radio = radioRef.current;
      const left = radio.getBoundingClientRect().left - box.getBoundingClientRect().left;
      if (left < -1 || left + radio.offsetWidth > box.clientWidth + 1)
        box.scrollLeft += left - Math.floor(count / 2) * box.clientWidth / count;
    }
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(box);
    return () => observer.disconnect();
  }, [selected.end, field, points.length, radioRef]);
  return <>
    <div className="eq-trend-scroll" ref={scroller}>
      <div className="eq-trend-plot" role="radiogroup" aria-label={LABELS[field] + '趋势，按报告截止日选择'}
        style={{ '--count': points.length, '--zero': zero + '%' }}>
        {points.map(({ start, end, cell, y, connect, gap, otherBasis }, i) => {
          const active = selected.end === end;
          const text = y == null ? (otherBasis ? '口径不同' : '缺值') : metricValue(field, cell.value);
          const description = y == null ? (otherBasis ? '口径不同，选择以切换' : cell.reason || '缺少可核验数据')
            : text + (margin ? '' : ' 亿美元');
          return <label key={end} className="eq-trend-period" data-active={active} data-negative={cell.value < 0}>
            <input type="radio" name={name} value={end} checked={active} ref={active ? radioRef : null}
              aria-label={start + ' 至 ' + end + '，' + LABELS[field] + ' ' + description + (gap ? '，与前一期不连续' : '')}
              onChange={() => onSelect(end)} />
            <span className="eq-trend-track" aria-hidden="true" style={{ '--y': y + '%' }}>
              {gap && <span className="eq-trend-gap">间断</span>}
              {connect && <svg className="eq-trend-line">
                <line x1="0" x2="100%" y1={points[i - 1].y + '%'} y2={y + '%'} />
              </svg>}
              {y != null && (margin ? <span className="eq-trend-dot" /> : <span
                className={cell.value === 0 ? 'eq-trend-flat' : 'eq-trend-bar'}
                style={{ top: Math.min(zero, y) + '%', height: Math.abs(y - zero) + '%' }} />)}
              <span className={y == null ? 'eq-trend-blank' : 'eq-trend-value'}>{text}</span>
            </span>
            <time dateTime={end} aria-hidden="true">{end.slice(0, 4)}<br />{end.slice(5)}</time>
          </label>;
        })}
      </div>
    </div>
    <p className="eq-trend-hint">左右滑动或用方向键查看其他报告期</p>
  </>;
}

function DisclosureSources({ cell, filings }) {
  return <>
    <p>SEC 科目 · {cell.basis.split('/').join('、')}</p>
    {cell.sources.map(source => {
      const accession = source.split('|')[1];
      const filing = accession && filings?.find(item => item.accession === accession);
      return <p key={source}><span className="eq-mono">{source}</span>
        {/^https:\/\/(?:www\.)?sec\.gov\//i.test(filing?.url) && <a href={filing.url} target="_blank" rel="noreferrer">
          {filing.form} · {filing.filed} · SEC 原文 ↗</a>}
      </p>;
    })}
    {cell.yoy?.baseEnd && <p>同比基期截至 {cell.yoy.baseEnd}</p>}
    {cell.qoq?.baseEnd && <p>环比基期截至 {cell.qoq.baseEnd}</p>}
  </>;
}

function PeriodHistory({ symbol, history, frequency, field, setField, filings }) {
  const [selectedEnd, setSelectedEnd] = useState(), [expanded, setExpanded] = useState();
  const rowRef = useRef(null), radioRef = useRef(null), id = useId();
  const trend = buildTrend(history, field, frequency, selectedEnd);
  const { selected, points, basisEnd } = trend;
  const hasSources = selected.cell.sources.length > 0;
  const period = frequency === 'quarterly' ? '单季' : '年度';
  const unit = field === 'netMargin' ? '净利率变化用百分点' : '金额单位为亿美元';
  function select(end) {
    setSelectedEnd(end);
    setExpanded(undefined);
  }
  function locate() {
    if (hasSources) setExpanded(selected.end);
    const row = rowRef.current;
    (row.querySelector('button') ?? row).focus({ preventScroll: true });
    row.scrollIntoView({ block: 'center', inline: 'nearest' });
  }
  return <section className="eq-period-history" aria-label={symbol + ' 报告期变化'}>
    <div className="eq-inline"><h2>{symbol} · 报告期变化</h2>
      <select aria-label="历史指标" value={field} onChange={e => { setField(e.target.value); setExpanded(undefined); }}>
        {Object.entries(LABELS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select>
    </div>
    <div className="eq-trend">
      <div className="eq-trend-caption">
        <b>{period}{LABELS[field]} · {field === 'netMargin' ? '%' : '亿美元'}</b>
        <span>按截止日排列，点选查看详情</span>
      </div>
      <TrendPlot trend={trend} field={field} onSelect={select} radioRef={radioRef} />
      {points.some(p => p.otherBasis) && <p className="eq-trend-note">
        仅绘制与 {basisEnd} 同口径的数值。点选“口径不同”可切换。</p>}
      <div className="eq-trend-detail">
        <div aria-live="polite" aria-atomic="true">
          <p>{selected.start} 至 {selected.end} · {LABELS[field]}</p>
          <Value field={field} cell={selected.cell} showUnit />
        </div>
        <button type="button" className="eq-button" onClick={locate}>{hasSources ? '查看该期来源' : '定位到表格'} ↓</button>
      </div>
    </div>
    <div className="eq-table-wrap"><table>
      <caption>快照内最近 {history.length} 个{period} · {unit}</caption>
      <thead><tr><th scope="col">报告期间</th><th scope="col">{LABELS[field]}及变化</th><th scope="col">披露依据</th></tr></thead>
      <tbody>{history.map(row => {
        const cell = row.metrics[field], active = selected.end === row.end;
        const open = expanded === row.end, sourceId = id + row.end;
        return <Fragment key={row.end}>
          <tr ref={active ? rowRef : null} tabIndex={-1} aria-current={active ? 'true' : undefined}>
            <td>{row.start}<br />至 {row.end}{active && <small>已选</small>}</td>
            <td><Value field={field} cell={cell} /></td>
            <td>{cell.sources.length ? <button type="button" className="eq-link" aria-expanded={open}
              aria-controls={sourceId} aria-label={(open ? '收起' : '查看') + row.end + ' 来源'}
              onClick={() => { setSelectedEnd(row.end); setExpanded(open ? undefined : row.end); }}>
              {open ? '收起来源' : '查看来源'}
            </button> : '—'}</td>
          </tr>
          {cell.sources.length > 0 && <tr id={sourceId} hidden={!open}>
            <td colSpan={3} className="eq-period-sources">
              <DisclosureSources cell={cell} filings={filings} />
              <button type="button" className="eq-link" onClick={() => {
                radioRef.current.focus({ preventScroll: true });
                radioRef.current.scrollIntoView({ block: 'center', inline: 'nearest' });
              }}>返回趋势图 ↑</button>
            </td>
          </tr>}
        </Fragment>;
      })}</tbody>
    </table></div>
  </section>;
}

function Financials({ result, companies, openCompany, field, setField }) {
  const { columns, history, frequency } = result;
  const main = columns[0], quarterly = frequency === 'quarterly';
  const snapshot = column => companies.find(c => c.security.symbol === column.symbol && c.fetchedAt === column.fetchedAt);
  return <>
    <div className="eq-table-wrap">
      <table>
        <caption>{result.historical ? '历史快照' : '快照对比'} · 最近{quarterly ? '单季' : '年度'} · 金额单位为亿美元</caption>
        <thead><tr><th scope="col">SEC 财务披露</th>{columns.map(column => {
          const company = snapshot(column);
          return <th scope="col" key={column.symbol}>{company
            ? <button className="eq-link" onClick={() => openCompany(company)}>{column.symbol} ↗</button>
            : column.symbol}<small>{column.industry}</small></th>;
        })}</tr></thead>
        <tbody>
          <tr><th scope="row">报告期间</th>{columns.map(column => <td key={column.symbol}>
            {column.start ? <>{column.start}<br />至 {column.end}</> : '—'}
            {column.reason && <small className="eq-warning-text">{column.reason}</small>}
          </td>)}</tr>
          {Object.entries(LABELS).map(([key, label]) => <tr key={key}><th scope="row">{label}</th>
            {columns.map(column => <td key={column.symbol}>{column.metrics
              ? <Value field={key} cell={column.metrics[key]} /> : '—'}</td>)}
          </tr>)}
        </tbody>
      </table>
    </div>
    <p className="eq-muted">各公司起止日和期间长度差异均不超过 7 天，按同一 SEC 科目比较。净利率为净利润除以收入，自由现金流为经营现金流减购建固定资产支出。增速仅用正基数，净利率变化用百分点。</p>
    <details><summary>公司快照与计算依据</summary>{columns.map(column => <div key={column.symbol}>
      <p><b>{column.symbol}</b> · 获取于 {time(column.fetchedAt)} · {column.snapshotId}</p>
      {[...new Set(Object.values(column.metrics ?? {}).flatMap(cell => cell.sources))].map(source =>
        <p key={source} className="eq-mono">{source}</p>)}
    </div>)}</details>
    {history.length > 0 && <PeriodHistory symbol={main.symbol} history={history} frequency={frequency}
      field={field} setField={setField} filings={snapshot(main)?.filings} />}
  </>;
}

export default function EquityComparison({ pool, companies, openCompany, openPool }) {
  const first = companies[0]?.security.symbol || pool[0];
  const sameSector = symbol => {
    const sector = companies.find(c => c.security.symbol === symbol)?.security.sector;
    return companies.filter(c => sector && c.security.sector === sector && c.security.symbol !== symbol)
      .slice(0, 3).map(c => c.security.symbol);
  };
  const [symbol, setSymbol] = useState(first), [peers, setPeers] = useState(() => sameSector(first));
  const [frequency, setFrequency] = useState('quarterly'), [assumption, setAssumption] = useState(null);
  const [field, setField] = useState('revenue');
  const [response, setResponse] = useState(null), [revision, setRevision] = useState(0);
  const versions = companies.map(c => [c.fetchedAt, c.prices?.fetchedAt]);
  const key = JSON.stringify([symbol, peers, frequency, assumption, revision, versions]);
  useEffect(() => {
    if (!symbol) return;
    const controller = new AbortController();
    equityApi.comparison(symbol, peers, frequency, controller.signal, assumption)
      .then(data => { if (!controller.signal.aborted) setResponse({ key, data }); })
      .catch(error => { if (!controller.signal.aborted) setResponse({ key, error: error.message }); });
    return () => controller.abort();
  }, [key]);
  const result = response?.key === key && response.data;
  return <div className="eq-comparison">
    <div className="eq-section-heading">
      <div><p className="eq-eyebrow">COMPANY COMPARISON</p><h1>估值与对比</h1>
        <p>只读取本机股票池。查看公司、变更期间和试算均不会更新外部数据。</p>
      </div>
      <button className="eq-button" onClick={openPool}>管理股票池</button>
    </div>
    {!symbol ? <div className="eq-empty">先在股票池中保存股票代码，再选择公司并更新资料。</div> : <>
      <div className="eq-inline">
        <label>基准公司 <select value={symbol} onChange={e => {
          setSymbol(e.target.value); setPeers(sameSector(e.target.value)); setAssumption(null);
        }}>{pool.map(ticker => <option value={ticker} key={ticker}>{ticker}</option>)}</select></label>
        <label>财务期间 <select value={frequency} onChange={e => setFrequency(e.target.value)}>
          <option value="quarterly">单季</option><option value="annual">年度</option>
        </select></label>
        <button className="eq-link" onClick={() => setRevision(revision + 1)}>重读本机快照</button>
      </div>
      <div className="eq-stock-select">{pool.filter(s => s !== symbol).map(peer =>
        <label key={peer}><input type="checkbox" checked={peers.includes(peer)}
          disabled={!peers.includes(peer) && peers.length >= 3}
          onChange={e => setPeers(e.target.checked ? [...peers, peer] : peers.filter(s => s !== peer))} />
          {peer}{!companies.some(c => c.security.symbol === peer) && <small>未取得</small>}</label>)}
      </div>
      <p className="eq-muted">默认勾选股票池中同板块的前 3 家公司，可改选其他公司。跨行业比较需考虑业务差异。</p>
      {response?.key !== key ? <p role="status">正在读取本机快照…</p>
        : response.error ? <p className="eq-error" role="alert">{response.error}</p> : <>
          {result.historical && <p className="eq-warning">历史快照 · 基准公司资料已超过 24 小时。仅对比同在纽约时间 {result.historical} 获取的历史财报。查看近期数据请在股票池手动更新。</p>}
          {!result.valuation && <p className="eq-warning">{symbol} · {result.columns[0].reason}。估值暂不可用。</p>}
          {result.valuation && <Valuation key={symbol} symbol={symbol} data={result.valuation} onEstimate={setAssumption} />}
          <h2>公司财务对比</h2>
          <Financials result={result} companies={companies} openCompany={openCompany} field={field} setField={setField} />
          <p className="eq-muted">本机计算于 {time(result.now)} · 获取时间均为北京时间，报告期间以 SEC 披露为准。</p>
        </>}
    </>}
  </div>;
}
