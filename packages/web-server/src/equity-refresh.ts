import { randomUUID } from 'node:crypto';
import { isFreshEquityData } from '../../equity-data/src/comparison.js';
import {
  currentNewYorkDate,
  TwelveDataProvider,
  TWELVE_PRICE_SOURCE,
} from '../../equity-data/src/twelve-data.js';
import { EquityDataError, safeEquityCode } from '../../equity-data/src/transport.js';
import { buildMarketSnapshot } from '../../equity-data/src/metrics.js';
import { MARKET_SYMBOLS, type SourceRef } from '../../equity-data/src/types.js';
import { validSymbol } from './equity-store.js';
import { fail, only } from './equity-http.js';
import { verifiedStockPrice, stockPriceWarning, type EquityAcquisition } from './equity-acquisition.js';
import type { EquityTasks } from './equity-tasks.js';
import { EquityProvider } from '../../equity-data/src/provider.js';
import { canReuseCompany, profileCache } from './equity-profile.js';

// Twelve Data's exclusive end_date advances at New York midnight.
function isCurrentDailySeries(fetchedAt: string, now = new Date().toISOString()) {
  return isFreshEquityData(fetchedAt, now) && currentNewYorkDate(fetchedAt) === currentNewYorkDate(now);
}

export function submitRefresh(
  body: Record<string, unknown>,
  data: EquityAcquisition,
  { start }: EquityTasks,
) {
  const { configured, store, transport, obtainCompany, refreshCachedStockPrices, safe } = data;
  only(body, ['kind', 'symbols']);
  const c = configured();
  if (body.kind !== 'market' && body.kind !== 'stocks') fail(400, '无效更新类型');
  if (body.kind === 'market' && !c.twelveData) fail(503, '请先在本地 .env 配置 TWELVE_DATA_API_KEY');
  if (body.kind === 'stocks' && !c.fmp) fail(503, '请先在本地 .env 配置 FMP_API_KEY');
  if (body.kind === 'market' && body.symbols !== undefined) fail(400, '市场代理由设计固定，请单独更新股票池');
  const symbols = body.kind === 'market' ? [...MARKET_SYMBOLS] : body.symbols;
  if (
    !Array.isArray(symbols) ||
    !symbols.length ||
    symbols.some((s) => !validSymbol(s)) ||
    new Set(symbols).size !== symbols.length
  )
    fail(400, '请选择有效且不重复的股票代码');
  if (
    body.kind === 'stocks' &&
    (!c.sec || symbols.length > 5 || symbols.some((s) => !store.pool().symbols.includes(String(s))))
  )
    fail(400, '股票更新需 SEC_USER_AGENT，且每批最多5只池内股票');
  const job: Record<string, unknown> = {
    id: `j_${randomUUID()}`,
    status: 'loading',
    kind: body.kind,
    symbols,
    completed: [],
    remaining: symbols,
    errors: [],
    httpAttempts: 0,
    createdAt: new Date().toISOString(),
  };
  store.setRefreshJob(job);
  start(String(job.id), job, async (signal) => {
    const refs: SourceRef[] = [],
      wire = transport(signal, job, refs, String(body.kind)),
      marketApi = new TwelveDataProvider(wire);
    const api = new EquityProvider(wire, { profileCache: profileCache(store, refs) });
    const completed: string[] = [],
      errors: { symbol: string; code: string }[] = [],
      series = new Map(
        store
          .marketSeries()
          .filter((s) => s.source === TWELVE_PRICE_SOURCE)
          .map((s) => [s.symbol, s]),
      );
    for (const symbol of symbols as string[]) {
      if (signal.aborted) break;
      try {
        if (body.kind === 'market') {
          const existing = series.get(symbol);
          if (!existing || !isCurrentDailySeries(existing.fetchedAt))
            series.set(symbol, await marketApi.getMarket(symbol));
        } else {
          const existing = await store.company(symbol);
          refs.length = 0;
          if (!existing || !(await canReuseCompany(store, existing))) {
            const { snapshot } = await obtainCompany(symbol, api, refs);
            const priceFailure = snapshot.warnings.find((w) => w.startsWith(stockPriceWarning));
            if (priceFailure) throw new EquityDataError(priceFailure.slice(stockPriceWarning.length));
          } else if (c.twelveData) {
            const prices = existing.prices;
            const reusable = prices && verifiedStockPrice(prices, symbol) && isCurrentDailySeries(prices.fetchedAt);
            if (!reusable) await refreshCachedStockPrices(existing, api, refs);
          }
        }
        completed.push(symbol);
      } catch (error) {
        const code = safeEquityCode(error);
        errors.push({ symbol, code });
        if (
          ['RATE_LIMIT', 'QUOTA_EXHAUSTED', 'QUOTA_STORAGE', 'HTTP_BUDGET', 'STAGE_DEADLINE'].includes(code)
        )
          break;
      }
      job.completed = [...completed];
      job.remaining = (symbols as string[]).filter((s) => !completed.includes(s));
      job.errors = [...errors];
      store.setRefreshJob(safe(job));
    }
    if (body.kind === 'market') {
      store.setMarketSeries([...series.values()]);
      const market = buildMarketSnapshot([...series.values()]);
      if (errors.length) market.warnings.push('本次部分更新失败，旧快照仍保留；请核对数据日期。');
      store.setMarket(market);
    }
    const companies = await store.companies();
    store.setCoverage({
      verifiedMarket: store.market()?.coverage ?? 0,
      verifiedStocks: companies.filter(
        (c) => c.security.kind === 'common-stock' && Boolean(c.prices?.bars.length),
      ).length,
    });
    Object.assign(job, {
      status: signal.aborted
        ? 'cancelled'
        : errors.length || completed.length !== symbols.length
        ? 'partial'
        : 'completed',
      completed,
      remaining: (symbols as string[]).filter((s) => !completed.includes(s)),
      errors,
      ...(errors.length ? { error: '部分数据未取得；已完成进度已保存，剩余部分需显式更新。' } : {}),
    });
    store.setRefreshJob(safe(job));
  });
  return { status: 202, value: { jobId: job.id } };
}
