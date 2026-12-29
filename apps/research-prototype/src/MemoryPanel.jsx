import { useEffect, useRef, useState } from 'react';
import {
  ArrowClockwise, ChartBar, ClockCounterClockwise, Gear, Graph, MagnifyingGlass, Notebook, Tray, X,
} from '@phosphor-icons/react';
import { getMemory, updateMemory } from './live-api.js';
import { savedAsPending } from './memory-model.js';
import { MemoryLibrary } from './MemoryList.jsx';
import { MemoryForm } from './MemoryForm.jsx';
import { MemoryPreview, MemoryRelations, MemoryReviews, MemorySettings, MemoryTimeline } from './MemoryViews.jsx';
import './memory.css';

const pages = [
  ['library', '我的记忆', Notebook],
  ['pending', '待确认', Tray],
  ['preview', '关联预览', MagnifyingGlass],
  ['timeline', '时间线', ClockCounterClockwise],
  ['relations', '主题关系', Graph],
  ['reviews', '判断复盘', ChartBar],
];
const formTitles = { create: '添加记忆', edit: '编辑记忆', delete: '删除记忆', supersede: '取代旧记忆', review: '记录复盘' };
const notices = {
  create: '已保存记忆', edit: '已更新记忆', delete: '已移除记录', confirm: '已确认记忆',
  supersede: '已替换旧记忆', review: '已保存复盘', block: '已更新来源设置', settings: '已更新设置',
};

function keepDialogFocus(event) {
  // The mobile drawer's keyboard handlers must leave the top dialog in control.
  if (event.key === 'Escape') event.stopPropagation();
  if (event.key !== 'Tab') return;
  event.stopPropagation();
  const controls = [...event.currentTarget.querySelectorAll(
    'button:enabled, input:enabled, select:enabled, textarea:enabled, [tabindex="0"]'
  )].filter(el => el.getClientRects().length);
  const first = controls[0], last = controls.at(-1);
  if (event.target === event.currentTarget || event.target === (event.shiftKey ? first : last)) {
    event.preventDefault();
    (event.shiftKey ? last : first)?.focus();
  }
}

function Dialog({ title, close, busy, compact, toolbar, children }) {
  const ref = useRef(null);
  useEffect(() => {
    const dialog = ref.current;
    const previous = document.activeElement;
    const parent = previous?.closest('dialog');
    dialog.showModal();
    dialog.querySelector('[data-initial]')?.focus();
    return () => {
      dialog.close();
      const target = previous?.isConnected ? previous : parent?.querySelector('button[aria-current]');
      target?.focus({ preventScroll: true });
    };
  }, []);
  return (
    <dialog ref={ref} className={'mem-dialog' + (compact ? ' mem-compact' : '')} aria-label={title}
      onKeyDown={keepDialogFocus}
      onCancel={e => { e.stopPropagation(); e.preventDefault(); if (!busy) close(); }}>
      <header className="mem-header">
        <h2>{title}</h2>
        {toolbar}
        <button className="mem-icon" aria-label={'关闭' + title} disabled={busy} onClick={close}>
          <X size={20} aria-hidden="true" />
        </button>
      </header>
      {children}
    </dialog>
  );
}

export function MemoryNavigation({ state, page, select, busy }) {
  const count = state.items.filter(item => item.status === 'pending').length;
  return (
    <nav className="mem-nav" aria-label="记忆管理">
      {pages.map(([key, title, Icon]) => (
        <button key={key} aria-current={page === key ? 'page' : undefined} aria-label={title}
          onClick={() => select(key)} disabled={busy}>
          <Icon size={17} aria-hidden="true" />{title}
          {key === 'pending' && count > 0 && <span>{count}</span>}
        </button>
      ))}
    </nav>
  );
}

export default function MemoryPanel({ context, close }) {
  const [state, setState] = useState(null);
  const [page, setPage] = useState('library');
  const [form, setForm] = useState(null);
  const [busy, setBusy] = useState(false);
  const [reloadCount, setReloadCount] = useState(0);
  const [viewKey, setViewKey] = useState(0);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    getMemory(controller.signal).then(data => {
      if (!controller.signal.aborted) setState(data);
    }).catch(e => { if (!controller.signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, [reloadCount]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(''), 4000);
    return () => clearTimeout(timer);
  }, [notice]);
  function refresh() {
    setNotice('');
    setError('');
    setState(null);
    setReloadCount(n => n + 1);
  }
  function select(key) {
    setNotice('');
    setError('');
    setPage(key);
  }
  function openForm(mode, item, previous) {
    setNotice('');
    setError('');
    setForm({ mode, item, previous });
  }
  function dismiss() {
    setError('');
    setForm(null);
  }
  async function commit(command) {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const next = await updateMemory(command);
      setState(next);
      setForm(null);
      if (savedAsPending(command, state, next)) {
        setPage('pending');
        setViewKey(n => n + 1);
        setNotice('已保存，确认后才会用于研究。');
      } else {
        if (command.action === 'create') {
          setPage('library');
          setViewKey(n => n + 1);
        }
        setNotice(notices[command.action] || (command.pinned ? '已置顶' : '已取消置顶'));
      }
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }
  const tools = { state, busy, commit, openForm };
  const toolbar = <>
    {state && <span className="mem-status">{state.enabled ? '本机' : '已停用'}</span>}
    <button className="mem-icon" aria-label="刷新记忆" title="刷新记忆" disabled={busy}
      onClick={refresh}><ArrowClockwise size={18} aria-hidden="true" /></button>
    {state && <button className="mem-icon" aria-label="设置" title="设置" aria-pressed={page === 'settings'}
      disabled={busy} onClick={() => select(page === 'settings' ? 'library' : 'settings')}>
      <Gear size={19} aria-hidden="true" />
    </button>}
  </>;
  return <>
    <Dialog title="研究记忆" {...{ close, busy, toolbar }}>
      {!state ? (
        error ? <div className="mem-empty">
          <p className="mem-error" role="alert">{error}</p>
          <button className="mem-link" onClick={refresh}>重试</button>
        </div> : <p className="mem-empty" role="status">正在读取本机记忆…</p>
      ) : (
        <div className="mem-workspace">
          <MemoryNavigation {...{ state, page, select, busy }} />
          <section key={page + viewKey} className="mem-content" aria-busy={busy}>
            {error && !form && <p className="mem-error" role="alert">{error}</p>}
            {notice && <p role="status" className="mem-notice">{notice}</p>}
            {['library', 'pending'].includes(page) && <MemoryLibrary tools={tools} pending={page === 'pending'} />}
            {page === 'preview' && <MemoryPreview {...{ context, state }} />}
            {page === 'settings' && <MemorySettings {...{ context, tools }} />}
            {page === 'timeline' && <MemoryTimeline state={state} />}
            {page === 'relations' && <MemoryRelations tools={tools} />}
            {page === 'reviews' && <MemoryReviews tools={tools} />}
          </section>
        </div>
      )}
    </Dialog>
    {form && (
      <Dialog title={form.mode === 'delete' && form.item.status === 'pending' ? '拒绝建议' : formTitles[form.mode]}
        compact busy={busy} close={dismiss}>
        <MemoryForm {...form} {...{ commit, busy, error }} close={dismiss} />
      </Dialog>
    )}
  </>;
}
