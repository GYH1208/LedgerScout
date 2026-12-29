import { useState } from 'react';
import { ArrowSquareOut } from '@phosphor-icons/react';
import { costSteps, quarterlyAmounts } from './observation-amounts.mjs';

export function QuarterlyPayments({ comparison, openPrevious, openCurrent }) {
  const chart = quarterlyAmounts(comparison);
  if (!chart) return null;
  return (
    <figure className="ob-numbers ob-payments">
      <figcaption>
        <b>季度实付变化　{chart.delta}</b>
        <span>{chart.change}</span>
      </figcaption>
      {chart.rows.map(({ amount, period, width }, i) => (
        <button
          key={i}
          type="button"
          onClick={i ? openCurrent : openPrevious}
          aria-label={period + '实付 ' + amount + ' ' + chart.unit + '，查看' + (i ? '本期' : '上期') + '原文'}
        >
          <span>{period}</span>
          <span className="ob-track" aria-hidden="true"><i style={{ width: width + '%' }} /></span>
          <b>{amount} {chart.unit}</b>
          <ArrowSquareOut size={15} aria-hidden="true" />
        </button>
      ))}
    </figure>
  );
}

export function CostWaterfall({ data }) {
  const [index, setIndex] = useState((data?.expenses?.length ?? 1) - 1);
  const [trial, setTrial] = useState();
  const chart = costSteps(data, index, trial);
  if (!chart) return null;
  const { period, unit, expenses, received } = data;
  const item = expenses[index];
  const { balance, hypothetical, limit } = chart;
  const value = trial ?? item.amount;
  const max = Math.max(Number(item.amount) * 2, Number(received), 1);
  const precision = Math.max(...[received, ...expenses.map(e => e.amount)].map(n => n.split('.')[1]?.length ?? 0));
  const outcome = balance === '0' ? '刚好覆盖所列支出'
    : (balance.startsWith('-') ? '缺口 ' : '结余 ') + balance.replace(/^-/, '') + ' ' + unit;
  return (
    <figure className="ob-numbers ob-costs">
      <figcaption>
        <b aria-live="polite">{hypothetical ? '假设试算' : '原始记录'} · {outcome}</b>
        <span>{period} · 同批客户 · {unit}</span>
      </figcaption>
      <div className="ob-steps" style={{ '--zero': chart.zero + '%' }}>
        {chart.rows.map(({ name, label, left, width }, i) => (
          <div key={i} className="ob-step" data-negative={label.startsWith('−')}>
            <span>{name}{hypothetical && i === index + 1 && '（试算）'}</span>
            <span aria-hidden="true" className="ob-interval">
              <i style={{ left: left + '%', width: width + '%' }} />
            </span>
            <b>{label}</b>
          </div>
        ))}
      </div>
      <details onToggle={e => { if (!e.currentTarget.open) setTrial(undefined); }}>
        <summary>试算单项支出</summary>
        <div className="ob-row">
          {expenses.length > 1 ? (
            <select aria-label="试算费用项目" value={index} onChange={e => {
              setIndex(Number(e.target.value));
              setTrial(undefined);
            }}>
              {expenses.map(({ name }, i) => <option key={i} value={i}>{name}</option>)}
            </select>
          ) : <span>{item.name}</span>}
          <b>{value} {unit}</b>
          <button type="button" className="eq-link" disabled={!hypothetical} onClick={() => setTrial(undefined)}>
            恢复原值
          </button>
        </div>
        <input
          type="range" aria-label={'试算' + item.name} aria-valuetext={value + ' ' + unit}
          min="0" max={max} step={10 ** -precision} value={value}
          onChange={e => setTrial(e.target.valueAsNumber.toFixed(precision))}
        />
        {limit === null ? <p>即使该项降为零，实收仍不足以覆盖其余支出。</p> :
          <button type="button" className="eq-link" onClick={() => setTrial(limit)}>
            调至收支平衡　{limit} {unit}
          </button>}
        <p>试算仅调整这一项，不改变原始记录和研究判断。</p>
      </details>
    </figure>
  );
}
