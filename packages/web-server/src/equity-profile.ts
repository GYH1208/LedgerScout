import { isFreshEquityData } from '../../equity-data/src/comparison.js';
import type { CompanySnapshot, SourceRef } from '../../equity-data/src/types.js';
import type { EquityStore } from './equity-store.js';

// The response can predate both its evidence file and the company snapshot.
// Use the same time window as valuation, including for batch responses.
async function freshProfile(store: EquityStore, symbol: string, ref: SourceRef) {
  if (ref.source !== 'fmp:profile' || !isFreshEquityData(ref.fetchedAt)) return;
  const proof = await store.readEvidence(ref.id);
  const raw = proof.data;
  if (proof.source !== ref.source || proof.fetchedAt !== ref.fetchedAt ||
      raw?.provider !== 'fmp' || raw.endpoint !== 'profile' || raw.status !== 200 ||
      raw.symbol !== symbol || typeof raw.fetchedAt !== 'string' ||
      !isFreshEquityData(raw.fetchedAt) || Date.parse(raw.fetchedAt) > Date.parse(ref.fetchedAt)) return;
  return raw.body;
}

export function profileCache(store: EquityStore, refs: SourceRef[]) {
  return {
    async get(symbol: string) {
      const ref = store.profileRef(symbol);
      if (!ref) return;
      const body = await freshProfile(store, symbol, ref);
      if (body != null) refs.push(ref);
      return body;
    },
  };
}

export async function canReuseCompany(store: EquityStore, snapshot: CompanySnapshot) {
  if (!isFreshEquityData(snapshot.fetchedAt)) return false;
  const pinned = snapshot.sourceRefs.filter(ref => ref.source === 'fmp:profile').at(-1);
  // Legacy snapshots without a pinned profile still support price-only refresh.
  return !pinned || (await freshProfile(store, snapshot.security.symbol, pinned)) != null;
}
