import { compareEquity, type MarketCap } from '../../equity-data/src/comparison.js';
import type { CompanySnapshot } from '../../equity-data/src/types.js';
import type { EquityStore } from './equity-store.js';

/** Only use the profile referenced by this immutable snapshot. The per-symbol cache may have changed. */
async function readMarketCap(store: EquityStore, snapshot: CompanySnapshot): Promise<MarketCap | undefined> {
  const ref = snapshot.sourceRefs.filter(r => r.source === 'fmp:profile').at(-1);
  if (!ref) return;
  try {
    const proof = await store.readEvidence(ref.id);
    const raw = proof.data, security = snapshot.security;
    // A batch has the envelope symbol "stocks". Each transport record carries the actual ticker.
    if (proof.source !== ref.source || proof.fetchedAt !== ref.fetchedAt || raw?.provider !== 'fmp'
      || raw.endpoint !== 'profile' || raw.symbol !== security.symbol || raw.status !== 200
      || !Array.isArray(raw.body) || raw.body.length !== 1) return;
    const profile = raw.body[0];
    if (profile?.symbol !== security.symbol || profile.currency !== 'USD' || profile.country !== 'US'
      || !/^\d{1,10}$/.test(String(profile.cik)) || String(profile.cik).padStart(10, '0') !== security.cik
      || !Number.isFinite(profile.marketCap) || profile.marketCap <= 0
      || typeof raw.fetchedAt !== 'string' || !(Date.parse(raw.fetchedAt) <= Date.parse(proof.fetchedAt))
      || !(Date.parse(proof.fetchedAt) <= Date.parse(snapshot.fetchedAt))) return;
    return { value: profile.marketCap, fetchedAt: raw.fetchedAt, sourceId: ref.id };
  } catch {
    // An unreadable profile must not suppress independently verified SEC history.
    return;
  }
}

export async function readEquityComparison(store: EquityStore, symbol: string, peers: string[], frequency: 'annual' | 'quarterly', assumption?: number) {
  // Capture all references before the first asynchronous read, including while a refresh is in flight.
  const inputs = [symbol, ...peers].map(symbol => ({ symbol, snapshotId: store.companyRef(symbol) }));
  const [target, ...others] = await Promise.all(inputs.map(async input => {
    const proof = input.snapshotId && await store.readEvidence(input.snapshotId);
    const snapshot: CompanySnapshot | undefined = proof && proof.source === 'SEC / FMP normalized snapshot'
      && proof.symbol === input.symbol ? proof.data : undefined;
    return { ...input, snapshot };
  }));
  const cap = target!.snapshot && await readMarketCap(store, target!.snapshot);
  return compareEquity(target!, others, frequency, new Date().toISOString(), cap, assumption);
}
