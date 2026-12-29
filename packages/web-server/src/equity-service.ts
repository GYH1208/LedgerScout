import type { SearchOptions } from './research-search.js';
import type { loadRuntimeConfig, RequestModel } from '@ledgerscout/agent-runtime';
import type { EquityConfig } from '../../equity-data/src/config.js';
import type { CompanySnapshot } from '../../equity-data/src/types.js';
import { TWELVE_PRICE_SOURCE } from '../../equity-data/src/twelve-data.js';
import { EquityStore, validSymbol, type EquityJob, type EquitySession } from './equity-store.js';
import { createEquityAcquisition } from './equity-acquisition.js';
import { createEquityTasks } from './equity-tasks.js';
import { createResearchRunner } from './equity-research.js';
import { readyToResume } from './equity-recovery.js';
import { submitRefresh } from './equity-refresh.js';
import { EquityHttpError, fail, only } from './equity-http.js';
import { screenCompanies, validateFilters } from '../../equity-data/src/screening.js';
import { readEquityComparison } from './equity-comparison.js';
import { createDiscoveryService, DiscoveryHttpError } from './discovery-service.js';

import type { MemoryService } from './memory-service.js';

export { EquityHttpError };
export type EquityServiceOptions = {
  memory?: MemoryService;
  directory: string;
  search?: SearchOptions;
  config?: () => EquityConfig;
  request?: RequestModel;
  fetch?: typeof fetch;
  modelConfig?: typeof loadRuntimeConfig;
  externalBusy?: () => boolean;
  secrets?: () => string[];
};
type RouteResult = { status: number; value: unknown };
export function createEquityService(options: EquityServiceOptions) {
  const store = new EquityStore(options.directory);

  const data = createEquityAcquisition(options, store);
  const { configured, config, safe, getQuota, getTwelveQuota } = data;
  const tasks = createEquityTasks(data);
  const { start } = tasks;
  const discovery = createDiscoveryService({ ...options, equity: store, externalBusy: tasks.busy });
  const isBusy = () => tasks.busy() || discovery.busy;
  const runResearch = createResearchRunner(data, discovery);

  async function checkRecovery(session: EquitySession) {
    for (const turn of session.turns) {
      turn.resumable = ['cancelled', 'failed', 'interrupted'].includes(turn.status)
        && Boolean(await readyToResume(store, session.id, turn.runId));
    }
  }

  async function route(
    method: string,
    path: string,
    body: Record<string, unknown>,
    params: URLSearchParams,
  ): Promise<RouteResult> {
    if (tasks.closed) fail(503, '研究服务正在关闭');
    if (path.startsWith('/discovery/')) {
      try {
        return await discovery.route(method, path.slice('/discovery'.length), body, params);
      } catch (error) {
        if (error instanceof DiscoveryHttpError) throw new EquityHttpError(error.status, error.message);
        throw error;
      }
    }
    if (method === 'GET' && path === '/comparison') {
      const symbol = params.get('symbol'),
        peers = params.getAll('peer'),
        frequency = params.get('frequency');
      const pool = store.pool().symbols;
      const assumption = params.get('assumedCap');
      if (
        assumption !== null &&
        (params.getAll('assumedCap').length !== 1 ||
          !/^[1-9]\d{0,15}$/.test(assumption) ||
          !Number.isSafeInteger(Number(assumption)))
      )
        fail(400, '假设总市值需要正整数美元');
      if (
        Array.from(params.keys()).some(
          (key) => !['symbol', 'peer', 'frequency', 'assumedCap'].includes(key),
        ) ||
        params.getAll('symbol').length !== 1 ||
        params.getAll('frequency').length !== 1 ||
        !validSymbol(symbol) ||
        !pool.includes(symbol) ||
        (frequency !== 'annual' && frequency !== 'quarterly') ||
        peers.length > 3 ||
        new Set(peers).size !== peers.length ||
        peers.some((peer) => peer === symbol || !validSymbol(peer) || !pool.includes(peer))
      ) {
        fail(400, '请指定报告期、一家池内公司和最多三家不重复的池内对比公司');
      }
      return {
        status: 200,
        value: safe(
          await readEquityComparison(
            store,
            symbol,
            peers,
            frequency,
            assumption == null ? undefined : Number(assumption),
          ),
        ),
      };
    }
    const history = /^\/sessions(?:\/(s_[A-Za-z0-9_-]{1,78}))?$/.exec(path);
    if (method === 'GET' && history) {
      const id = history[1], before = params.get('before') ?? undefined;
      const cursor = id ? /^j_[A-Za-z0-9_-]{1,78}$/ : /^s_[A-Za-z0-9_-]{1,78}$/;
      if (Array.from(params.keys()).some(key => key !== 'before') || params.getAll('before').length > 1 ||
          (before !== undefined && !cursor.test(before)))
        fail(400, '无效的历史分页位置');
      if (!id) {
        const page = store.sessionPage(before);
        if (!page) fail(404, '未找到分页对应的美股会话');
        return { status: 200, value: safe(page) };
      }
      const session = store.session(id, before);
      if (!session) fail(404, '未找到美股会话或对应对话');
      await checkRecovery(session);
      return { status: 200, value: safe(session) };
    }
    if (method === 'GET' && path === '/state') {
      const c = configured();
      const page = store.sessionPage()!;
      // The original state endpoint includes recent turns for existing clients.
      const detailed = params.get('view') === 'summary' ? undefined : store.sessions(page.sessions);
      if (detailed) for (const session of detailed) await checkRecovery(session);
      const companies = await store.companies();
      let used = 0,
        marketUsed = 0,
        quotaError = '';
      try {
        used = getQuota().usage();
        marketUsed = getTwelveQuota().usage();
      } catch {
        quotaError = '行情额度记录无法读取；已停止供应商更新。';
      }
      return {
        status: 200,
        value: safe({
          configured: { twelveData: c.twelveData, fmp: c.fmp, sec: c.sec, deepseek: c.deepseek },
          capabilities: {
            ...c.modelSettings,
            market: c.twelveData,
            research: c.deepseek && ((c.fmp && c.sec) || companies.length > 0),
            secReports: c.sec,
          },
          busy: isBusy(),
          pool: store.pool(),
          market:
            store.marketSeries().length && store.marketSeries().every((s) => s.source === TWELVE_PRICE_SOURCE)
              ? store.market()
              : null,
          companies,
          sessions: detailed ?? page.sessions,
          hasMoreSessions: page.hasMoreSessions,
          activeJob: tasks.activeJob ?? discovery.activeJob ?? store.refreshJob(),
          quota: { used, limit: config().dailyLimit },
          marketQuota: {
            used: marketUsed,
            limit: config().twelveDataDailyLimit ?? 600,
            provider: 'twelve-data',
          },
          coverage: store.coverage(),
          ...(quotaError ? { error: quotaError } : {}),
        }),
      };
    }
    const evidence = /^\/evidence\/(j_[A-Za-z0-9_-]+)\/(q_[A-Za-z0-9_-]+)$/.exec(path);
    if (method === 'GET' && evidence) {
      const job = store.job(evidence[1]!);
      if (!job || !job.queries.some((q) => q.queryId === evidence[2])) fail(404, '本轮未引用此证据');
      const raw = params.get('offset') ?? '0';
      if (!/^\d{1,6}$/.test(raw)) fail(400, '无效证据分页');
      const proof = await store.readEvidence(evidence[2]!);
      const offset = Number(raw);
      const company = proof.data as CompanySnapshot;
      const rows =
        proof.source === 'SEC / FMP normalized snapshot'
          ? [...company.financials.annual, ...company.financials.quarterly]
          : Array.isArray(proof.data)
          ? proof.data
          : proof.data?.document && ['SEC disclosure','Issuer disclosure'].includes(proof.source)
          ? [{...proof.data, document:undefined, passages:job.answer?.passages?.filter(p=>p.queryId===proof.queryId)}]
          : [proof.data];
      return {
        status: 200,
        value: safe({
          query: {
            queryId: proof.queryId,
            symbol: proof.symbol,
            source: proof.source,
            fetchedAt: proof.fetchedAt,
          },
          data:
            proof.source === 'SEC / FMP normalized snapshot'
              ? {
                  security: company.security,
                  metrics: company.metrics,
                  filings: company.filings,
                  rows: rows.slice(offset, offset + 10),
                  sourceRefs: company.sourceRefs,
                }
              : rows.slice(offset, offset + 10),
          offset,
          total: rows.length,
          nextOffset: offset + 10 < rows.length ? offset + 10 : null,
        }),
      };
    }
    if (method !== 'POST') fail(404, '美股接口不存在');
    if (path === '/cancel') {
      only(body, ['jobId']);
      if (discovery.activeJob?.id === body.jobId)
        return discovery.route('POST', '/cancel', body, new URLSearchParams());
      if (typeof body.jobId !== 'string') fail(400, '缺少运行ID');
      return { status: 200, value: { requested: tasks.cancel(body.jobId) } };
    }
    if (path === '/pool') {
      only(body, ['symbols']);
      if (isBusy()) fail(409, '请等待本轮结束后修改股票池');
      if (!Array.isArray(body.symbols) || body.symbols.some((s) => !validSymbol(s)))
        fail(400, '请输入有效的股票代码');
      try {
        return { status: 200, value: store.setPool(body.symbols as string[]) };
      } catch {
        fail(400, '股票池最多10只，代码不可重复');
      }
    }
    if (path === '/screen') {
      only(body, ['filters', 'sortBy', 'descending']);
      try {
        const filters = validateFilters(body.filters);
        if (
          (body.sortBy !== undefined && typeof body.sortBy !== 'string') ||
          (body.descending !== undefined && typeof body.descending !== 'boolean')
        )
          fail(400, '无效排序条件');
        const symbols = store.pool().symbols;
        const entries = await Promise.all(symbols.map(symbol => store.companyEntry(symbol)));
        const companies = entries.flatMap(entry => entry ? [entry.snapshot] : []);
        const ids = new Map(entries.flatMap(entry => entry ? [[entry.snapshot.security.symbol,entry.id] as const] : []));
        const benchmark = store
          .marketSeries()
          .find((series) => series.symbol === 'SPY' && series.source === TWELVE_PRICE_SOURCE);
        const result = screenCompanies(companies, filters, {
          sortBy: body.sortBy as string | undefined,
          descending: body.descending as boolean | undefined,
          benchmark,
        });
        const missing = symbols.filter((s) => !ids.has(s));
        result.total = symbols.length;
        result.missing += missing.length;
        result.excluded.push(...missing.map((symbol) => ({ symbol, reason: '尚未取得并核验本机数据' })));
        for (const match of result.matches) match.snapshotId = ids.get(match.symbol);
        return { status: 200, value: safe(result) };
      } catch (error) {
        if (error instanceof EquityHttpError) throw error;
        fail(400, '筛选条件不支持；请选择已支持字段和数值条件');
      }
    }
    if (path === '/refresh') return submitRefresh(body, data, tasks);
    if (path === '/research') {
      only(body, ['symbol', 'question', 'sessionId', 'screenContext', 'refresh', 'discoveryContext']);
      if (
        !validSymbol(body.symbol) ||
        typeof body.question !== 'string' ||
        !body.question.trim() ||
        body.question.length > 4000 ||
        (body.refresh !== undefined && typeof body.refresh !== 'boolean') ||
        (body.sessionId !== undefined && typeof body.sessionId !== 'string')
      )
        fail(400, '请提供准确的股票代码和1–4000字符的研究问题');
      const symbol = body.symbol as string,
        question = String(safe(body.question));
      if (body.discoveryContext) {
        if (body.sessionId || body.refresh) fail(400, '主题研究请使用独立的新会话及已保存快照');
        await discovery.context(body.discoveryContext, symbol);
      }
      if (body.sessionId) {
        const session = store.sessionInfo(String(body.sessionId));
        if (!session) fail(404, '未找到美股会话');
        if (session.symbol !== symbol) fail(400, '会话股票固定，请新建研究');
      }
      const c = configured();
      if (!c.deepseek) fail(503, '请先在本地 .env 配置 DeepSeek');
      const requested = question.match(/q_[A-Za-z0-9_-]+/g) ?? [];
      const historical = body.sessionId && !body.refresh
        ? store.historicalQueries(String(body.sessionId), requested)
        : undefined;
      if (requested.length && !historical)
        fail(400, '历史证据需对应本会话的同一公司快照。请附上对应的公司快照 ID，刷新时请移除旧证据 ID。');
      const reusable = historical || body.discoveryContext || (await store.company(symbol));
      if ((body.refresh || !reusable) && (!c.fmp || !c.sec))
        fail(503, '首次或刷新研究需配置 FMP_API_KEY 和 SEC_USER_AGENT。也可以到通用研究上传本地财报。');
      let screenContext: EquityJob['screenContext'];
      if (body.screenContext !== undefined) {
        const v = body.screenContext as Record<string, unknown>;
        if (!v || typeof v !== 'object' || Array.isArray(v)) fail(400, '无效筛选背景');
        only(v, ['filters', 'snapshotId']);
        try {
          screenContext = {
            filters: validateFilters(v.filters),
            ...(typeof v.snapshotId === 'string' ? { snapshotId: v.snapshotId } : {}),
          };
          if (screenContext.snapshotId) {
            const p = await store.readEvidence(screenContext.snapshotId);
            if (p.symbol !== symbol || p.source !== 'SEC / FMP normalized snapshot')
              fail(400, '筛选快照与股票不匹配');
          }
        } catch {
          fail(400, '无效筛选背景或快照引用');
        }
      }
      const job = store.accept(symbol, question, body.sessionId as string | undefined, screenContext);
      if (body.discoveryContext) {
        job.discoveryContext = body.discoveryContext as EquityJob['discoveryContext'];
        store.finish(job);
      }
      if (!job.discoveryContext) options.memory?.capture(
        { domain:'us-equity',id:job.sessionId,runId:job.runId,label:job.symbol }, job.question,{tags:[job.symbol]}
      );
      start(job.id, job, (signal) => runResearch(job, body.refresh === true, signal, { historical }));
      return { status: 202, value: { jobId: job.id, sessionId: job.sessionId } };
    }
    if (path === '/resume') {
      only(body, ['sessionId', 'runId']);
      if (typeof body.sessionId !== 'string' || typeof body.runId !== 'string')
        fail(400, '缺少源会话或运行ID');
      const recovered = await readyToResume(store, String(body.sessionId), String(body.runId));
      if (!recovered) fail(409, '源运行不可恢复、已恢复、预算耗尽或证据校验失败');
      if (!configured().deepseek) fail(503, '请配置 DeepSeek 后恢复');
      const job = store.accept(
        recovered.source.symbol,
        recovered.source.question,
        recovered.source.sessionId,
        recovered.source.screenContext,
      );
      job.resumeOf = recovered.source.runId;
      job.counts = { ...recovered.cp.counts };
      job.tokenUsage = { ...recovered.cp.tokenUsage };
      job.queries = [...recovered.source.queries];
      store.activateResume(recovered.source.runId, job, recovered.cp);
      start(job.id, job, (signal) =>
        runResearch(job, false, signal, { recovery: recovered }),
      );
      return { status: 202, value: { jobId: job.id, sessionId: job.sessionId } };
    }
    fail(404, '美股接口不存在');
  }
  async function guardedRoute(
    method: string,
    path: string,
    body: Record<string, unknown>,
    params: URLSearchParams,
  ) {
    if (method !== 'POST' || !['/research', '/refresh', '/resume'].includes(path))
      return route(method, path, body, params);

    if (discovery.busy) fail(409, '已有研究或更新正在准备或执行');
    return tasks.admit(() => route(method, path, body, params));
  }
  return {
    route: guardedRoute,
    get busy() {
      return isBusy();
    },
    async wait() {
      await tasks.wait();
      await discovery.wait();
    },
    async close() {
      await tasks.close();
      await discovery.close();
      data.close();
      store.close();
    },
  };
}
