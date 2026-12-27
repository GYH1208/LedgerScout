import { normalizeFinancials } from '../../equity-data/src/financials.js';
import { deriveMetrics } from '../../equity-data/src/metrics.js';
import { currentNewYorkDate } from '../../equity-data/src/twelve-data.js';
import type { CompanySnapshot, SourceRef } from '../../equity-data/src/types.js';
import type { EquityStore } from './equity-store.js';

type Inputs = Omit<CompanySnapshot, 'financials' | 'metrics'>;

/** The provider loads one directory per batch, while each issuer has its own proof list. */
export function companyReceipts(refs: SourceRef[]) {
  let directory: SourceRef | undefined;
  return (ref: SourceRef, status?: number) => {
    if (ref.source === 'sec:tickers' && status === 200) directory = ref;
    if (directory && ref.source.startsWith('sec:submissions/') && !refs.includes(directory)) refs.push(directory);
    refs.push(ref);
  };
}

/** Batch refresh, discovery and local upgrades share one reporting cutoff. */
export function financialSnapshot(input: Inputs, facts: unknown, unavailable = false): CompanySnapshot {
  const { security, prices, sourceRefs, filings, fetchedAt } = input;
  const asOf = currentNewYorkDate(fetchedAt);
  const financials = normalizeFinancials(facts, security.industry, asOf);
  if (!security.industry?.trim()) {
    financials.industryExclusion = 'unclassified';
    financials.warnings.push('证券行业分类尚未核验，不提供普通公司比率比较。');
  }
  if (unavailable) {
    financials.requiresRefresh = true;
    financials.warnings.push('旧快照的 SEC 财报原件缺失或校验失败，请显式更新公司资料。');
  }
  const metrics = deriveMetrics(security, financials, prices, sourceRefs.map(r => r.id), { asOf, filings });
  return { ...input, financials, metrics };
}

/** Only the successful companyfacts receipt pinned to this issuer can rebuild its data. */
export async function rebuildFinancials(store: EquityStore, previous: CompanySnapshot, ref?: SourceRef) {
  if (!ref) return financialSnapshot(previous, undefined, true);
  const { symbol, cik } = previous.security;
  const endpoint = `api/xbrl/companyfacts/CIK${cik}.json`;
  const proof = await store.readEvidence(ref.id, ref).catch(() => undefined);
  const raw = proof?.data;
  const verified = proof && (proof.symbol === symbol || proof.symbol === 'stocks')
    && ref.source === 'sec:' + endpoint && raw?.provider === 'sec' && raw.endpoint === endpoint
    && raw.symbol === symbol && raw.status === 200 && raw.body?.facts
    && String(raw.body.cik).padStart(10, '0') === cik
    && Date.parse(raw.fetchedAt) <= Date.parse(ref.fetchedAt)
    && Date.parse(ref.fetchedAt) <= Date.parse(previous.fetchedAt);
  return financialSnapshot(previous, verified ? raw.body : undefined, !verified);
}
