import { useId, useState } from 'react';
import { CaretDown, MagnifyingGlass, Plus, PushPin, Trash } from '@phosphor-icons/react';
import { domains, filterMemories, isBlocked, kinds, memoryTime, outcomes } from './memory-model.js';

export function MemorySource({ source }) {
  if (!source) return <>手动添加</>;
  return <>{domains[source.domain]} · {source.label || source.id}</>;
}

export function MemoryDetails({ item, tools, reviewing }) {
  const { state, commit, openForm, busy } = tools;
  const { source, id, revision } = item;
  const blocked = isBlocked(state, source);
  const active = item.status === 'active';
  const newer = state.items.find(other => other.replaces === id);
  const older = item.replaces && state.items.find(other => other.id === item.replaces);
  return (
    <div className="mem-details">
      <dl>
        <dt>来源</dt><dd><MemorySource source={source} /></dd>
        {source && <>
          <dt>来源编号</dt><dd>{source.id}</dd>
          {source.runId && <><dt>任务编号</dt><dd>{source.runId}</dd></>}
        </>}
        <dt>创建时间</dt><dd>{memoryTime(item.createdAt)}</dd>
        <dt>最近更新</dt><dd>{memoryTime(item.updatedAt)}</dd>
        <dt>到期日</dt><dd>{item.expiresAt || '未设置'}</dd>
        {item.replaces && <><dt>已取代</dt><dd>{older?.text || '原记忆已不可用'}</dd></>}
        {item.status === 'superseded' && <><dt>后续记忆</dt><dd>{newer?.text || '后续记忆已不可用'}</dd></>}
      </dl>
      {item.reviews.length > 0 && <div className="mem-log">
        <strong>复盘记录 · {item.reviews.length}</strong>
        {[...item.reviews].reverse().map((review, index) => (
          <div key={index}>
            <span>{outcomes[review.outcome]}</span> <time>{memoryTime(review.at)}</time>
            {review.note && <p>{review.note}</p>}
          </div>
        ))}
      </div>}
      {source && item.status !== 'superseded' && (
        <div className="mem-source-action">
          <span>停用后，此来源不会读取记忆或生成建议，其记忆也不会用于其他研究。</span>
          <button className="mem-link" disabled={busy}
            onClick={() => commit({ action: 'block', domain: source.domain, id: source.id, blocked: !blocked })}>
            {blocked ? '恢复此来源' : '停用此来源'}
          </button>
        </div>
      )}
      {item.status !== 'pending' && <div className="mem-actions">
        {active && <>
          {!item.expired && <button className="mem-btn" disabled={busy}
            onClick={() => commit({ action: 'pin', id, revision, pinned: !item.pinned })}>
            {item.pinned ? '取消置顶' : '置顶'}
          </button>}
          <button className="mem-btn" disabled={busy} onClick={() => openForm('edit', item)}>编辑</button>
          {!item.expired && !reviewing && (
            <button className="mem-btn" disabled={busy} onClick={() => openForm('review', item)}>记录复盘</button>
          )}
        </>}
        <button className="mem-link mem-danger" disabled={busy} onClick={() => openForm('delete', item)}>
          <Trash size={15} aria-hidden="true" />删除
        </button>
      </div>}
    </div>
  );
}

export function MemoryRow({ item, tools, reviewing = false }) {
  const { state, commit, openForm, busy } = tools;
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  const pending = item.status === 'pending';
  const conflicts = pending ? item.conflicts.map(id => state.items.find(other => other.id === id)) : [];
  const previous = !item.replaces && conflicts.length === 1 && conflicts[0]?.status === 'active' ? conflicts[0] : null;
  const latest = item.reviews.at(-1);
  return (
    <article className="mem-record" data-memory-id={item.id}>
      <div className="mem-meta">
        <strong>{kinds[item.kind]}</strong>
        {item.pinned && <span className="mem-pin"><PushPin size={13} weight="fill" aria-hidden="true" />置顶</span>}
        {pending && <span className="mem-caution">{conflicts.length ? '存在冲突' : '待确认'}</span>}
        {item.status === 'superseded' && <span>已被取代</span>}
        {isBlocked(state, item.source) && <span>来源已停用</span>}
        {item.expired && <span className="mem-caution">已过期</span>}
        <time dateTime={item.updatedAt}>{memoryTime(item.updatedAt)}</time>
      </div>
      <p className={'mem-text' + (!expanded && !pending ? ' mem-clamp' : '')}>{item.text}</p>
      {item.tags.length > 0 && <div className="mem-tags">
        {item.tags.map(tag => <span key={tag}>{tag}</span>)}
      </div>}
      {conflicts.length > 0 && <div className="mem-conflict">
        <strong>与已有记忆冲突</strong>
        {conflicts.map((old, i) => <p key={item.conflicts[i]}>{old?.text || '未找到冲突条目，请刷新。'}</p>)}
        <span>{previous && !item.expired ? '可编辑新内容，或用它取代上方旧记忆。' : '请编辑新内容或先处理冲突的旧记忆。'}</span>
      </div>}
      {item.expired && item.status !== 'superseded' && (
        <p className="mem-hint">到期后不再关联。编辑到期日可以延长或取消期限。</p>
      )}
      {reviewing && latest && !expanded && (
        <p className="mem-last-review">上次复盘 · {outcomes[latest.outcome]}{latest.note && ' · ' + latest.note}</p>
      )}
      <div className="mem-row-footer">
        <span><MemorySource source={item.source} /></span>
        <button className="mem-link" aria-expanded={expanded} aria-controls={detailsId}
          onClick={() => setExpanded(!expanded)}>
          {expanded ? '收起详情' : '查看详情'}<CaretDown size={14} aria-hidden="true" />
        </button>
      </div>
      {pending && <div className="mem-actions">
        {!item.expired && !conflicts.length && (
          <button className="mem-btn mem-primary" disabled={busy}
            onClick={() => commit({ action: 'confirm', id: item.id, revision: item.revision })}>确认记忆</button>
        )}
        {!item.expired && previous && (
          <button className="mem-btn mem-primary" disabled={busy}
            onClick={() => openForm('supersede', item, previous)}>取代旧记忆</button>
        )}
        <button className="mem-btn" disabled={busy} onClick={() => openForm('edit', item)}>编辑</button>
        <button className="mem-link mem-danger" disabled={busy} onClick={() => openForm('delete', item)}>拒绝</button>
      </div>}
      {reviewing && item.status === 'active' && !item.expired && (
        <button className="mem-btn" disabled={busy} onClick={() => openForm('review', item)}>记录复盘</button>
      )}
      <div id={detailsId} hidden={!expanded}>
        {expanded && <MemoryDetails {...{ item, tools, reviewing }} />}
      </div>
    </article>
  );
}

export function MemoryRows({ items, tools, reviewing, empty }) {
  const [limit, setLimit] = useState(20);
  if (!items.length) return <p className="mem-empty">{empty}</p>;
  return <>
    {items.slice(0, limit).map(item => <MemoryRow key={item.id} {...{ item, tools, reviewing }} />)}
    {items.length > limit && (
      <button className="mem-link mem-more" onClick={() => setLimit(limit + 20)}>加载更多记忆（剩余 {items.length - limit}）</button>
    )}
  </>;
}

export function MemoryLibrary({ tools, pending }) {
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState('');
  const [status, setStatus] = useState(pending ? 'pending' : 'active');
  const items = filterMemories(tools.state, { query, kind, status });
  const filterOptions = pending ? { pending: '全部建议', conflict: '有冲突' } :
    { active: '已保存', pinned: '已置顶', expired: '已过期', superseded: '已被取代', blocked: '来源已停用' };
  const empty = query || kind || !['pending', 'active'].includes(status)
    ? '没有符合条件的记忆，请调整搜索或筛选条件。'
    : pending ? '暂无待确认的记忆。' : '还没有保存的记忆。可添加研究偏好、判断或下一步要核对的事项。';
  return <>
    <div className="mem-section-title">
      <h3>{pending ? '待确认' : '我的记忆'} <small>{items.length}</small></h3>
      {!pending && (
        <button className="mem-btn mem-primary" disabled={tools.busy} onClick={() => tools.openForm('create')}>
          <Plus size={15} weight="bold" aria-hidden="true" />添加记忆
        </button>
      )}
    </div>
    <p className="mem-hint">{pending
      ? '确认前不会用于研究。请先核对内容和来源，拒绝会移除这条建议。'
      : '记忆保存在本机。研究时，相关记忆可能随问题发给模型，仅作背景参考。'}</p>
    <div className="mem-filters">
      <label className="mem-search">
        <MagnifyingGlass size={17} aria-hidden="true" />
        <input type="search" aria-label="搜索记忆" placeholder="搜索内容、标签或来源" value={query}
          onChange={event => setQuery(event.target.value)} />
      </label>
      <select aria-label="按类型筛选" value={kind} onChange={e => setKind(e.target.value)}>
        <option value="">全部类型</option>
        {Object.entries(kinds).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select>
      <select aria-label="按状态筛选" value={status} onChange={e => setStatus(e.target.value)}>
        {Object.entries(filterOptions).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select>
    </div>
    <MemoryRows key={JSON.stringify([query, kind, status])} {...{ items, tools, empty }} />
  </>;
}
