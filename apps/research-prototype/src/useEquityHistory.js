import { useEffect, useState } from 'react';
import { equityApi } from './equity-api.js';

// The newest page can shift after a submission. Keep older rows only when the
// two ranges still overlap, so a missing range always has a working cursor.
function refreshSessions(previous, page) {
  const {sessions, hasMoreSessions} = page;
  const last = hasMoreSessions && sessions.at(-1);
  const index = last ? previous.sessions.findIndex(s => s.id === last.id) : -1;
  if (index < 0) return {sessions, hasMoreSessions};
  return {
    sessions: [...sessions, ...previous.sessions.slice(index + 1)],
    hasMoreSessions: previous.hasMoreSessions,
  };
}

function refreshTurns(previous, page) {
  if (previous?.id !== page.id || !page.hasMoreTurns) return page;
  const index = previous.turns.findIndex(t => t.id === page.turns[0].id);
  if (index < 0) return page;
  const resumed = new Set(page.turns.map(turn => turn.resumeOf).filter(Boolean));
  const older = previous.turns.slice(0,index).map(turn =>
    resumed.has(turn.runId) ? {...turn, resumable:false} : turn);
  return {...page, turns:[...older,...page.turns], hasMoreTurns:previous.hasMoreTurns};
}

export function useEquityHistory(active, state) {
  const [listing, setListing] = useState({sessions:[],hasMoreSessions:false});
  const [detail, setDetail] = useState(null);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [paging, setPaging] = useState('');
  const session = detail?.id === active ? detail : null;

  useEffect(() => {
    if (state) setListing(prev => refreshSessions(prev, state));
  }, [state]);

  useEffect(() => {
    setError('');
    if (!active) { setDetail(null); return; }
    const controller = new AbortController();
    equityApi.session(active, undefined, controller.signal).then(page => {
      if (!controller.signal.aborted) setDetail(prev => refreshTurns(prev, page));
    }).catch(e => {
      if (!controller.signal.aborted) setError(e.message);
    });
    return () => controller.abort();
  }, [active, state, retry]);

  async function moreSessions() {
    if (paging || !listing.hasMoreSessions) return;
    const before = listing.sessions.at(-1).id;
    setPaging('sessions');
    try {
      const page = await equityApi.sessions(before);
      setListing(prev => prev.sessions.at(-1)?.id === before
        ? {...page,sessions:[...prev.sessions,...page.sessions]} : prev);
    } catch (e) {
      setError(e.message);
    } finally { setPaging(''); }
  }

  async function earlierTurns() {
    if (paging || !session?.hasMoreTurns) return;
    const before = session.turns[0].id;
    setPaging('turns');
    try {
      const page = await equityApi.session(active, before);
      setDetail(prev => prev?.id === active && prev.turns[0]?.id === before
        ? {...prev, turns:[...page.turns,...prev.turns], hasMoreTurns:page.hasMoreTurns} : prev);
    } catch (e) {
      setError(e.message);
    } finally { setPaging(''); }
  }

  return {...listing, session, paging, error, reload:() => setRetry(n => n + 1), moreSessions, earlierTurns};
}
