import { useEffect, useRef, useState } from 'react';
import { MemoryRows, MemorySource } from './MemoryList.jsx';
import { recallMemory } from './live-api.js';
import {
  domains, isBlocked, kinds, memoryTime, outcomes, reviewCounts, tagLinks, timeline,
} from './memory-model.js';

function Setting({ title, checked, command, tools, disabled, children }) {
  return (
    <div className="mem-option">
      <div><strong>{title}</strong><p className="mem-hint">{children}</p></div>
      <button type="button" role="switch" aria-label={title} aria-checked={checked}
        disabled={tools.busy || disabled} onClick={() => tools.commit(command)} />
    </div>
  );
}

export function MemorySettings({ context, tools }) {
  const { state } = tools;
  const { domain, id } = context;
  const blocked = isBlocked(state, context);
  return <>
    <h3>设置</h3>
    <Setting title="使用研究记忆" checked={state.enabled} tools={tools}
      command={{ action: 'settings', enabled: !state.enabled }}>
      开启后，相关记忆可能随问题发给模型。关闭后，所有研究都会暂停关联和自动建议。本机记忆保留，不影响原有会话历史。
    </Setting>
    <Setting title="自动建议记忆" checked={state.enabled && state.autoCapture} disabled={!state.enabled} tools={tools}
      command={{ action: 'settings', autoCapture: !state.autoCapture }}>
      仅从新任务的问题和你确认的观点中提取建议，不扫描历史记录或原始材料。确认后才会用于研究。
      {!state.enabled && '重新开启研究记忆后，将沿用之前的设置。'}
    </Setting>
    {id && <Setting title="允许当前来源" checked={!blocked} tools={tools}
      command={{ action: 'block', domain, id, blocked: !blocked }}>
      <MemorySource source={context} />
      <br />关闭后，当前{domain === 'observation' ? '观察' : '会话'}不再读取记忆或生成建议，其他研究也不再关联来自这里的记忆。原记录保留。
    </Setting>}
    <h4>已停用的来源 · {state.blocked.length}</h4>
    {!state.blocked.length && <p className="mem-hint">暂无。打开会话或观察后，可以单独停用该来源。</p>}
    {state.blocked.map(entry => {
      const source = state.items.find(item =>
        entry.domain === item.source?.domain && entry.id === item.source.id && item.source.label)?.source || entry;
      return (
        <div key={entry.domain + entry.id} className="mem-option">
          <div>{domains[entry.domain]}{source.label && ' · ' + source.label}<p className="mem-hint">{entry.id}</p></div>
          <button className="mem-link" disabled={tools.busy}
            onClick={() => tools.commit({ action: 'block', domain: entry.domain, id: entry.id, blocked: false })}>
            恢复来源
          </button>
        </div>
      );
    })}
  </>;
}

export function RecallResults({ matches }) {
  if (!matches.length) return <p className="mem-empty">没有匹配的可用记忆。</p>;
  return <div>
    <h4>预计关联 {matches.length} 条记忆</h4>
    {matches.map(({ item, reasons }) => (
      <article key={item.id} className="mem-record">
        <div className="mem-meta"><strong>{kinds[item.kind]}</strong><MemorySource source={item.source} /></div>
        <p className="mem-text">{item.text}</p>
        <p className="mem-why">关联原因 · {reasons.join('、') || '服务未提供原因'}</p>
      </article>
    ))}
  </div>;
}

export function MemoryPreview({ context, state }) {
  const [question, setQuestion] = useState(context.question);
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const request = useRef(null);
  useEffect(() => () => request.current?.abort(), []);
  const pause = !state.enabled ? '研究记忆已关闭。' : isBlocked(state, context) ? '当前来源已停用。' : '';
  const overLimit = question.length > 4000;
  async function preview(event) {
    event.preventDefault();
    if (overLimit || loading) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setResult(null);
    setError('');
    try {
      const data = await recallMemory(question.trim(), context, controller.signal);
      if (!controller.signal.aborted) setResult(data);
    } catch (e) {
      if (!controller.signal.aborted) setError(e.message);
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }
  return <>
    <h3>关联预览</h3>
    <p className="mem-hint">仅在本机匹配，不调用模型，也不保存预览。按相关度最多选 4 条，实际发送还受输入空间限制。</p>
    {pause ? <p className="mem-empty">{pause}可在设置中恢复。</p> : <>
      <form className="mem-preview" onSubmit={preview}>
        <label>研究问题
          <textarea rows={3} maxLength={4000} value={question} aria-label="研究问题" placeholder="输入想研究的问题，查看哪些记忆相关"
            onChange={e => {
              request.current?.abort();
              setLoading(false);
              setQuestion(e.target.value);
              setResult(null);
              setError('');
            }} />
        </label>
        {overLimit && <p className="mem-error" role="alert">请把预览问题精简至 4000 字以内，原问题不会改变。</p>}
        <div className="mem-actions">
          <span className="mem-hint">{domains[context.domain]}{context.id && ' · 当前来源'}</span>
          <button className="mem-btn mem-primary" disabled={loading || overLimit}>{loading ? '匹配中…' : '预览关联'}</button>
        </div>
      </form>
      {error && <p className="mem-error" role="alert">{error}</p>}
      <div aria-live="polite">{result && <RecallResults matches={result.matches} />}</div>
    </>}
  </>;
}

export function MemoryTimeline({ state }) {
  const [limit, setLimit] = useState(30);
  const events = timeline(state.items);
  return <>
    <h3>时间线</h3>
    <p className="mem-hint">按北京时间展示创建、最近一次更新和每次复盘。正文显示当前版本。</p>
    {!events.length && <p className="mem-empty">保存记忆后，可在这里回看变化。</p>}
    <ol className="mem-timeline">
      {events.slice(0, limit).map(({ at, item, type, review }, i) => (
        <li key={item.id + type + i}>
          <div className="mem-meta">
            <strong>{review ? '复盘 · ' + outcomes[review.outcome] : type === 'created' ? '创建' : '最近更新'}</strong>
            <span>{kinds[item.kind]}</span><time dateTime={at}>{memoryTime(at)}</time>
          </div>
          <p className="mem-text">{item.text}</p>
          {review?.note && <p className="mem-last-review">{review.note}</p>}
          <p className="mem-hint"><MemorySource source={item.source} /></p>
        </li>
      ))}
    </ol>
    {events.length > limit && <button className="mem-link mem-more" onClick={() => setLimit(limit + 30)}>加载更早的记录</button>}
  </>;
}

export function MemoryRelations({ tools }) {
  const graph = tagLinks(tools.state);
  const [selected, select] = useState('');
  const [pair, setPair] = useState('');
  const tags = [...graph].sort(([, a], [, b]) => b.items.length - a.items.length);
  const focus = graph.has(selected) ? selected : tags[0]?.[0];
  const node = graph.get(focus);
  const links = node && [...node.related].sort(([, a], [, b]) => b.length - a.length);
  const paired = node?.related.has(pair);
  return <>
    <h3>主题关系</h3>
    <p className="mem-hint">可用股票代码标记公司。连线仅表示两个标签出现在同一条记忆中，不能据此推断业务关系。</p>
    {!node ? <p className="mem-empty">给已确认的记忆添加主题或公司标签后，可查看关联。过期和来源停用的记录不参与。</p> : <>
      <label className="mem-tag-select">主题或公司标签
        <select value={focus} onChange={event => { select(event.target.value); setPair(''); }}>
          {tags.map(([tag, entry]) => <option key={tag} value={tag}>{tag}（{entry.items.length}）</option>)}
        </select>
      </label>
      {links.length ? <div className="mem-graph">
        <button className="mem-node" aria-pressed={!paired} onClick={() => setPair('')}>{focus}</button>
        <div className="mem-branches">
          {links.map(([tag, items]) => (
            <button key={tag} aria-pressed={pair === tag} onClick={() => setPair(pair === tag ? '' : tag)}>
              <span>{tag}</span><small>{items.length} 条</small>
            </button>
          ))}
        </div>
      </div> : <p className="mem-hint">这个标签还没有与其他标签共同出现。</p>}
      <p className="mem-hint">仅使用已确认、未过期且来源未停用的记忆。选择标签可核对下方原文。</p>
      <h4>{focus}{paired && ' 与 ' + pair} · {paired ? node.related.get(pair).length : node.items.length} 条</h4>
      <MemoryRows key={JSON.stringify([focus, pair])} items={paired ? node.related.get(pair) : node.items} tools={tools} />
    </>}
  </>;
}

export function MemoryReviews({ tools }) {
  const { items } = tools.state;
  const counts = reviewCounts(items);
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  const records = items.filter(item => item.reviews.length || (item.status === 'active' && !item.expired));
  return <>
    <h3>判断复盘</h3>
    <p className="mem-hint">记录新信息对原判断的影响。统计按复盘次数计算，同一条记忆可以多次复盘。</p>
    <div className="mem-statistics">
      {Object.entries(outcomes).map(([key, label]) => (
        <div key={key}>
          <strong>{label} {counts[key]}</strong>
          <div aria-hidden="true"><i style={{ width: (total ? counts[key] / total * 100 : 0) + '%' }} /></div>
        </div>
      ))}
    </div>
    <MemoryRows items={records} tools={tools} reviewing empty="还没有可以复盘的记忆。请先保存或确认一条记忆。" />
  </>;
}
