import { isFreshEquityData } from '../../equity-data/src/comparison.js';
import { normalizeProfile } from '../../equity-data/src/provider.js';
import type { CompanySnapshot, SourceRef } from '../../equity-data/src/types.js';
import type { EquityStore } from './equity-store.js';

// The response can predate both its evidence file and the company snapshot.
// Use the same time window as valuation, including for batch responses.
async function freshProfile(store: EquityStore, snapshot: CompanySnapshot, ref: SourceRef) {
  const { symbol, cik, exchange } = snapshot.security;
  if (ref.source !== 'fmp:profile' || !isFreshEquityData(ref.fetchedAt)) return;
  const proof = await store.readEvidence(ref.id, ref).catch(() => undefined);
  if (!proof) return;
  const raw = proof.data;
  if (
    // The envelope of a pooled refresh uses "stocks". The response itself
    // must still name the exact ticker and match the snapshot's SEC identity.
    (proof.symbol !== symbol && proof.symbol !== 'stocks') ||
    proof.source !== ref.source ||
    proof.fetchedAt !== ref.fetchedAt ||
    raw?.provider !== 'fmp' ||
    raw.endpoint !== 'profile' ||
    raw.status !== 200 ||
    raw.symbol !== symbol ||
    typeof raw.fetchedAt !== 'string' ||
    !isFreshEquityData(raw.fetchedAt) ||
    Date.parse(raw.fetchedAt) > Date.parse(ref.fetchedAt)
  )
    return;
  try {
    const issuer = normalizeProfile(raw.body, symbol);
    if (issuer.cik === cik && issuer.exchange === exchange) return raw.body;
  } catch {
    /* An invalid legacy response is not reusable. */
  }
}

export function pinnedProfile(snapshot: CompanySnapshot) {
  return snapshot.sourceRefs.filter((ref) => ref.source === 'fmp:profile').at(-1);
}

export async function discoveryProfile(store: EquityStore, snapshot: CompanySnapshot) {
  // Some older snapshots kept the pointer only in the cache. Never let that
  // mutable pointer override a response pinned to the company's evidence.
  const ref = pinnedProfile(snapshot) ?? store.profileRef(snapshot.security.symbol);
  if (!ref) return;
  const body = await freshProfile(store, snapshot, ref);
  return body?.[0];
}

export function profileCache(store: EquityStore, refs: SourceRef[]) {
  return {
    async get(symbol: string) {
      // Older versions also indexed failed attempts. Only trust a pinned profile.
      const snapshot = await store.company(symbol);
      if (!snapshot || snapshot.security.symbol !== symbol) return;
      const ref = pinnedProfile(snapshot);
      if (!ref) return;
      const body = await freshProfile(store, snapshot, ref);
      if (body != null) refs.push(ref);
      return body;
    },
  };
}

export async function canReuseCompany(store: EquityStore, snapshot: CompanySnapshot) {
  if (snapshot.financials.requiresRefresh || !isFreshEquityData(snapshot.fetchedAt)) return false;
  const pinned = pinnedProfile(snapshot);
  // Legacy snapshots without a pinned profile still support price-only refresh.
  return !pinned || (await freshProfile(store, snapshot, pinned)) != null;
}
