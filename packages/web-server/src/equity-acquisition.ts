import { join } from 'node:path';
import { redact } from '@ledgerscout/chain-data';
import { deepSeekSettings, loadRuntimeConfig } from '@ledgerscout/agent-runtime';
import { loadEquityConfig } from '../../equity-data/src/config.js';
import { DailyQuota } from '../../equity-data/src/quota.js';
import { TwelveDataQuota } from '../../equity-data/src/twelve-quota.js';
import { TWELVE_STOCK_PRICE_SOURCE } from '../../equity-data/src/twelve-data.js';
import { EquityTransport } from '../../equity-data/src/transport.js';
import { EquityProvider } from '../../equity-data/src/provider.js';
import { companyReceipts, financialSnapshot } from './equity-financials.js';
import { deriveMetrics, derivePriceReturns } from '../../equity-data/src/metrics.js';
import type { CompanySnapshot, PriceSeries, SourceRef } from '../../equity-data/src/types.js';
import type { EquityJob, EquityStore } from './equity-store.js';
import type { EquityServiceOptions } from './equity-service.js';
import { fail } from './equity-http.js';
import { profileCache } from './equity-profile.js';
import { providerSecrets } from './provider-secrets.js';
export const verifiedStockPrice = (prices: PriceSeries | undefined, symbol: string) =>
  prices?.source === TWELVE_STOCK_PRICE_SOURCE &&
  prices.symbol === symbol &&
  prices.adjustment === 'split-adjusted' &&
  prices.bars.length > 0;
export const stockPriceWarning = 'twelve-data-prices:';

export type EquityAcquisition = ReturnType<typeof createEquityAcquisition>;
export function createEquityAcquisition(options: EquityServiceOptions, store: EquityStore) {
  let quota: DailyQuota | undefined;
  let twelveQuota: TwelveDataQuota | undefined;
  const config = options.config ?? loadEquityConfig;
  const modelConfig = options.modelConfig ?? loadRuntimeConfig;
  const configured = () => {
    const result = { twelveData: false, fmp: false, sec: false, deepseek: Boolean(options.request),
      modelSettings: undefined as ReturnType<typeof deepSeekSettings> | undefined };
    try {
      const c = config();
      result.twelveData = Boolean(c.twelveDataKey);
      result.fmp = Boolean(c.fmpKey);
      result.sec = Boolean(c.secUserAgent);
    } catch { /* Model configuration is independent of data suppliers. */ }
    if (options.request) return result;
    try {
      const model = modelConfig();
      if (model.key) return { ...result, deepseek: true, modelSettings: deepSeekSettings(model) };
    } catch { /* Keep the availability of the data sources above. */ }
    return result;
  };
  const secrets = options.secrets ?? (() => providerSecrets([options.modelConfig], options.config));
  const safe = <T>(value: T) => redact(value, secrets()) as T;
  const getQuota = () =>
    (quota ??= new DailyQuota(join(config().outputDirectory, 'equity-quota.sqlite'), config().dailyLimit));
  const getTwelveQuota = () =>
    (twelveQuota ??= new TwelveDataQuota(
      join(config().outputDirectory, 'twelve-data-quota.sqlite'),
      config().twelveDataDailyLimit ?? 600,
    ));
  function transport(
    signal: AbortSignal,
    job: EquityJob | Record<string, unknown>,
    refs: SourceRef[],
    symbol: string,
  ) {
    const c = config();
    let http = 0;
    const recordRef = companyReceipts(refs);
    const began = performance.now(),
      previous = 'researchDomain' in job ? (job as EquityJob).counts.elapsedMs : 0;
    return new EquityTransport(c, {
      ...('kind' in job && job.kind === 'market' ? {} : { quota: getQuota() }),
      ...(c.twelveDataKey ? { twelveQuota: getTwelveQuota() } : {}),
      fetch: options.fetch,
      signal,
      beforeRequest: async () => {
        signal.throwIfAborted();
        if ('researchDomain' in job) {
          const j = job as EquityJob;
          if (j.counts.dataHttpRequests >= 32 || previous + performance.now() - began >= 300_000)
            throw Error('HTTP_BUDGET');
          j.counts.dataHttpRequests++;
          j.counts.elapsedMs = Math.ceil(previous + performance.now() - began);
          store.finish(safe(j));
        } else {
          http++;
          job.httpAttempts = http;
          store.setRefreshJob(safe(job));
        }
      },
      record: async (record) => {
        const r = record as {
          provider?: string;
          status?: number;
          endpoint?: string;
          fetchedAt?: string;
          symbol?: string;
          body?: unknown;
        };
        const ref = await store.evidence(
          symbol,
          `${r.provider ?? 'provider'}:${r.endpoint ?? 'response'}`,
          safe(record),
        );
        recordRef(ref, r.status);
      },
    });
  }
  function provider(
    signal: AbortSignal,
    job: EquityJob | Record<string, unknown>,
    refs: SourceRef[],
    symbol: string,
  ) {
    return new EquityProvider(transport(signal, job, refs, symbol), {
      profileCache: profileCache(store, refs),
    });
  }
  async function obtainCompany(
    symbol: string,
    source: EquityProvider,
    refs: SourceRef[],
  ): Promise<{ snapshot: CompanySnapshot; id: string }> {
    const raw = await source.getCompany(symbol);
    if (raw.security.kind !== 'common-stock') fail(422, '本版只支持已核验的美国上市普通股');
    const stocksUnavailable = raw.warnings.some((w) => w.startsWith(stockPriceWarning));
    const old = stocksUnavailable ? await store.company(symbol) : undefined;
    const cached =
      old &&
      old.security.cik === raw.security.cik &&
      old.security.exchange === raw.security.exchange &&
      verifiedStockPrice(old.prices, symbol)
        ? old
        : undefined;
    const prices = raw.prices ?? cached?.prices;
    const retained = cached?.sourceRefs
      .filter((ref) => ref.source === 'twelve-data:stock_time_series')
      .at(-1);
    const sourceRefs = retained ? [...refs, retained] : [...refs];
    const snapshot = safe(financialSnapshot({
      security: raw.security,
      ...(prices ? { prices } : {}),
      filings: raw.filings.slice(0, 30),
      sourceRefs,
      fetchedAt: new Date().toISOString(),
      warnings: cached ? [...raw.warnings, '保留上一份拆股复权日线，请核对实际行情日期。'] : raw.warnings,
    }, raw.companyFacts));
    const id = await store.saveCompany(safe(snapshot));
    return { snapshot, id };
  }
  async function refreshCachedStockPrices(
    snapshot: CompanySnapshot,
    source: EquityProvider,
    refs: SourceRef[],
  ) {
    const prices = await source.getStockPrices(snapshot.security);
    const sourceRefs = [
      ...snapshot.sourceRefs.filter((ref) => ref.source !== 'twelve-data:stock_time_series'),
      ...refs,
    ];
    const returns = derivePriceReturns(
      prices,
      refs.map((ref) => ref.id),
    );
    const pe = deriveMetrics(
      snapshot.security,
      snapshot.financials,
      prices,
      sourceRefs.map((ref) => ref.id),
    ).pe!;
    const warnings = snapshot.warnings.filter(
      (w) =>
        !w.startsWith(stockPriceWarning) &&
        !w.startsWith('prices:') &&
        w !== '保留上一份拆股复权日线，请核对实际行情日期。',
    );
    await store.saveCompany(
      safe({ ...snapshot, prices, metrics: { ...snapshot.metrics, ...returns, pe }, sourceRefs, warnings }),
    );
  }

  return {
    store,
    options,
    config,
    modelConfig,
    configured,
    secrets,
    safe,
    getQuota,
    getTwelveQuota,
    transport,
    provider,
    obtainCompany,
    refreshCachedStockPrices,
    close() {
      quota?.close();
      twelveQuota?.close();
    },
  };
}
