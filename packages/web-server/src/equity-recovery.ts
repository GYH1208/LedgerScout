import type { CompanySnapshot } from '../../equity-data/src/types.js';
import type { EquityStore } from './equity-store.js';

export async function readyToResume(store: EquityStore, sessionId: string, runId: string) {
  const source = store.run(sessionId, runId),
    cp = store.loadCheckpoint(runId);
  if (
    !source ||
    !['cancelled', 'failed', 'interrupted'].includes(source.status) ||
    !cp ||
    cp.sessionId !== sessionId ||
    cp.symbol !== source.symbol
  )
    return;
  if (
    cp.counts.modelRequests >= 15 ||
    cp.counts.toolCalls >= 12 ||
    cp.counts.dataHttpRequests >= 32 ||
    cp.counts.elapsedMs + cp.reservedMs >= 300_000
  )
    return;
  if (!cp.queryIds.length) return;
  try {
    for (const id of cp.queryIds) {
      const q = await store.readEvidence(id);
      if (
        !source.queries.some((v) => v.queryId === id) ||
        (q.symbol !== source.symbol &&
          !source.queries.some((v) => v.queryId === id && v.source === 'peer_snapshot'))
      )
        return;
    }
    const first = await store.readEvidence(cp.queryIds[0]!);
    const snapshot = first.data as CompanySnapshot;
    if (first.source !== 'SEC / FMP normalized snapshot' || snapshot.security.symbol !== source.symbol)
      return;
    for (const ref of snapshot.sourceRefs) {
      const raw = await store.readEvidence(ref.id);
      if (!raw) return;
    }
    return { source, cp, snapshot };
  } catch {
    return;
  }
}
