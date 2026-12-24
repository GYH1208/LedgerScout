import { useCallback, useEffect, useRef, useState } from 'react';
import { getState } from './live-api.js';

function mergePage(current, next) {
  const ids = new Set(current.map(row => row.id));
  return [...current, ...next.filter(row => !ids.has(row.id))];
}

// Refresh the latest page without discarding older turns the reader opened.
// A non-overlapping page means we cannot assume the two ranges are contiguous.
function refreshDetail(current, next) {
  if (current?.id !== next.id || !next.hasMoreTurns || !next.turns.length ||
      current.turns.length <= next.turns.length) return next;
  const overlap = current.turns.findIndex(turn => turn.id === next.turns[0].id);
  if (overlap <= 0) return next;
  const turns = [...current.turns.slice(0, overlap), ...next.turns];
  return { ...next, turns, hasMoreTurns: turns.length < next.turnCount };
}

export function useLiveHistory(active) {
  const [state, setState] = useState({ sessions: [], ready: false, busy: false });
  const [detail, setDetail] = useState(null);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('all');
  const [error, setError] = useState('');
  const [paging, setPaging] = useState(false);
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision(n => n + 1), []);
  const session = detail?.id === active ? detail : null;
  const listing = useRef(0);
  const loadedPages = useRef(1);
  const scope = useRef(null);
  const selection = useRef(0);
  const [summaryError, setSummaryError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    const ticket = ++listing.current;
    const nextScope = JSON.stringify([query,filter]);
    if (scope.current !== nextScope) {
      scope.current = nextScope;
      loadedPages.current = 1;
    }
    const timer = setTimeout(async () => {
      try {
        const params = {view:'summary', q:query.trim(), filter};
        const data = await getState(params, controller.signal);
        // Refresh the entire visible range before replacing the list, so a
        // focus event never briefly unmounts the older rows or clamps scrollTop.
        let pages = 1;
        while (pages < loadedPages.current && data.hasMoreSessions && !controller.signal.aborted) {
          const page = await getState({...params, offset:data.sessions.length}, controller.signal);
          data.sessions = mergePage(data.sessions, page.sessions);
          data.hasMoreSessions = page.hasMoreSessions;
          pages++;
        }
        if (ticket !== listing.current) return;
        loadedPages.current = pages;
        setState({ ...data, query, filter });
        setSummaryError('');
      } catch (e) {
        if (!controller.signal.aborted) setSummaryError(e.message);
      }
    }, query ? 230 : 0);
    return () => {clearTimeout(timer); controller.abort();};
  }, [query, filter, revision]);

  useEffect(() => {
    const ticket = ++selection.current;
    setPaging(false);
    setError('');
    if (!active) { setDetail(null); return; }
    const controller = new AbortController();
    getState({ view:'session', id:active }, controller.signal).then(data => {
      if (ticket !== selection.current || controller.signal.aborted) return;
      const row = data.sessions.find(s => s.id === active);
      if (!row) { setDetail(null); setError('会话已移入回收站或无法读取，请切换会话。'); return; }
      setDetail(prev => refreshDetail(prev,row));
      if (data.busy || row.turns.some(t => t.status === 'loading')) setState(s=>({...s,busy:true}));
    }).catch(e => { if (!controller.signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, [active, revision]);

  const running = state.busy || session?.turns.some(t => t.status === 'loading');
  // Fetch only the running job while work is in progress. The next full read
  // is triggered by completion, a local action or returning to the tab.
  useEffect(() => {
    const controller = new AbortController();
    let timer;
    const poll = async () => {
      if (document.hidden || controller.signal.aborted) return;
      try {
        const status = await getState({view:'progress'}, controller.signal);
        if (controller.signal.aborted) return;
        if (!status.busy) { refresh(); return; }
        const job = status.running;
        if (job) setDetail(prev => prev?.id !== job.sessionId ? prev : {
          ...prev, turns: prev.turns.map(t => t.id === job.id ? {...t, progress:job.progress} : t)
        });
        timer = setTimeout(poll, 1000);
      } catch (e) {
        if (!controller.signal.aborted) { setError(e.message); timer = setTimeout(refresh,3000); }
      }
    };
    const wake = () => {if (!document.hidden) refresh();};
    window.addEventListener('focus',wake);
    document.addEventListener('visibilitychange',wake);
    if (running) timer = setTimeout(poll, 800);
    else if (summaryError) timer = setTimeout(refresh, 4000);
    return () => {
      controller.abort();
      clearTimeout(timer);
      window.removeEventListener('focus',wake);
      document.removeEventListener('visibilitychange',wake);
    };
  }, [running, revision, summaryError, refresh]);

  async function more(older) {
    if (paging) return;
    const ticket = older ? selection.current : listing.current;
    setPaging(true);
    try {
      if (older) {
        const data = await getState({view:'session',id:active,offset:session.turns.length});
        const page = data.sessions[0];
        if (ticket === selection.current && page?.id === active) {
          setDetail(prev => ({...prev, turns: mergePage(page.turns, prev.turns), hasMoreTurns:page.hasMoreTurns}));
        }
      } else {
        const data = await getState({view:'summary',q:query.trim(),filter,offset:state.sessions.length});
        if (ticket === listing.current) {
          loadedPages.current++;
          setState(s=>({...s, sessions:mergePage(s.sessions,data.sessions), hasMoreSessions:data.hasMoreSessions}));
        }
      }
    } catch (e) {setError(e.message);}
    finally {setPaging(false);}
  }
  const filtering = state.filter !== filter || state.query !== query;
  return {state, session, refresh, error:error || summaryError, more, paging, filtering, query, setQuery, filter, setFilter};
}
