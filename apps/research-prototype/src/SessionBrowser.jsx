import { useState } from 'react';
import { ArrowCounterClockwise, DotsThree, MagnifyingGlass, Star } from '@phosphor-icons/react';
import { editSession } from './live-api.js';
import './history.css';

export function SessionBrowser({ history, active, choose, notify }) {
  const { state, query, setQuery, filter, setFilter, more, paging, filtering, refresh } = history;
  const [menu,setMenu] = useState(null);
  const [editing,setEditing] = useState(null);
  const [title,setTitle] = useState('');
  const [pending,setPending] = useState(false);
  async function change(s,action) {
    setPending(true);
    try {
      await editSession(s.id,action,action==='rename'?title.trim():undefined);
      if (action==='trash' && s.id===active) choose(null);
      setMenu(null);
      setEditing(null);
      if (action==='trash') notify('已移入回收站，可随时恢复');
      if (action==='restore') notify('已恢复会话');
      refresh();
    } catch (e) {notify(e.message);}
    finally {setPending(false);}
  }
  return <>
    <div className="history-heading history-tools">
      <strong>研究会话</strong>
      <button className="icon-button" aria-label="刷新会话" onClick={refresh}><ArrowCounterClockwise size={15}/></button>
    </div>
    <label className="history-search"><MagnifyingGlass size={16}/>
      <input type="search" aria-label="搜索会话" placeholder="搜索标题、问题和回答" value={query} maxLength={100}
        onChange={e=>{setQuery(e.target.value);setMenu(null);setEditing(null);}}/>
    </label>
    <div className="history-tabs">
      {Object.entries({all:'全部',starred:'已收藏',trash:'回收站'}).map(([key,label])=>
        <button key={key} aria-pressed={filter===key}
          onClick={()=>{setFilter(key);setMenu(null);setEditing(null);}}>{label}</button>)}
    </div>
    <nav className="session-browser" aria-label="真实研究会话" aria-busy={filtering}>
      {filtering ? <p className="muted">{history.error || '正在读取会话…'}</p> : <>
      {state.sessions.map(s=><div className="history-row" key={s.id}>
        {editing===s.id ? <form onSubmit={e=>{e.preventDefault();change(s,'rename');}}>
          <input autoFocus aria-label="会话标题" value={title} maxLength={100} onChange={e=>setTitle(e.target.value)}/>
          <button disabled={!title.trim()||pending}>保存标题</button>
          <button type="button" onClick={()=>setEditing(null)}>取消</button>
        </form> : <>
          <button className={'session-item'+(s.id===active?' selected':'')} title={s.title}
            aria-current={s.id===active?'page':undefined} disabled={filter==='trash'}
            onClick={()=>{setMenu(null);choose(s.id);}}>
            <span>{s.title}</span>
            <time>{s.starred && <Star size={12} weight="fill"/>} {s.date} · {s.kind==='research'?'材料':'链上'}{s.turnCount?' · '+s.turnCount+' 轮':''}</time>
          </button>
          {filter==='trash' ?
            <button className="icon-button history-more" aria-label={'恢复会话 '+s.title} disabled={pending}
              onClick={()=>change(s,'restore')}><ArrowCounterClockwise size={17}/></button> :
            <button className="icon-button history-more" aria-expanded={menu===s.id} aria-label="管理会话" aria-description={s.title}
              onClick={()=>setMenu(menu===s.id?null:s.id)}><DotsThree weight="bold" size={20}/></button>}
          {menu===s.id && <div className="session-actions">
            <button disabled={pending} onClick={()=>{setTitle(s.title);setEditing(s.id);setMenu(null);}}>重命名</button>
            <button disabled={pending} onClick={()=>change(s,s.starred?'unstar':'star')}>{s.starred?'取消收藏':'收藏'}</button>
            <button disabled={pending} onClick={()=>change(s,'trash')}>移入回收站</button>
          </div>}
        </>}
      </div>)}
      {!state.sessions.length && <p className="muted">{query?'没有匹配的会话':filter==='trash'?'回收站为空':filter==='starred'?'还没有收藏':'还没有真实查询'}</p>}
      {state.hasMoreSessions && <button className="text-action" onClick={()=>more(false)} disabled={paging}>加载更多会话</button>}
      </>}
    </nav>
  </>;
}
