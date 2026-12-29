import { isDeepStrictEqual } from 'node:util';
import type { DiscoveryJob, FrozenCompany } from '../../equity-data/src/discovery-types.js';
import {
  fields,
  parseExplore,
  type Passage,
  type Ref,
  type ExploreInput,
  type ExploreState,
} from '../../equity-data/src/observation-types.js';
import type { DiscoveryStore } from './discovery-store.js';
import type { EquityStore } from './equity-store.js';
import { newDiscoveryJob } from './discovery-runtime.js';
import { assertBaseline, compareEvidence, localPaymentCheck } from './observation-comparison.js';
import { contribution, withholdCalculation } from './observation-economics.js';
import { checkRefs, checkStoredRefs, locateQuote } from './observation-evidence.js';
import { searchKey, type SearchOptions } from './research-search.js';

import type { MemoryService } from './memory-service.js';
type Options = {
  memory?: MemoryService;
  store: DiscoveryStore;
  equity: EquityStore;
  search?: SearchOptions;
  ready: () => boolean;
  safe: <T>(data: T) => T;
  fail: (status: number, message: string) => never;
  symbols: (raw: unknown, max: number) => string[];
  freeze: (symbols: string[], question: string) => Promise<FrozenCompany[]>;
  start: (job: DiscoveryJob) => void;
  canResume: (job: DiscoveryJob) => boolean;
};

function locatedRef(ref: Ref, passages: Passage[]) {
  const passage = passages.find((p) => p.id === ref.passageId);
  if (!passage) throw Error('Invalid observation reference');
  const { index } = locateQuote(ref.quote, passage.text);
  return { ...ref, offset: index };
}

// Older snapshots predate charts. Reproduce a result only from the exact
// stored citations, without changing the snapshot or widening evidence access.
function verifiedChart<T>(derive: () => T) {
  try {
    return derive();
  } catch (error) {
    // A legacy excerpt may be readable but fail today's stricter quote checks.
    if (!(error instanceof Error && ['INVALID_REFERENCE', 'INVALID_BASELINE'].includes(error.message))) throw error;
  }
}

export function projection(job: DiscoveryJob, store: DiscoveryStore) {
  const { input, explore, ...rest } = job;
  if (!explore || !input.explore) return rest;
  const { passages, collection, roles, ...result } = explore;
  const locate = (ref: Ref) => locatedRef(ref, passages);
  const located = Object.fromEntries(
    Object.entries(roles).map(([role, response]) => [
      role,
      {
        ...response,
        findings: response.findings.map((finding) => ({
          ...finding,
          refs: finding.refs.map(locate),
        })),
      },
    ])
  );
  const { mode, expectedVersion, observationId, priorJobId, strategy = 'roles' } = input.explore;
  const findings = Object.values(roles).flatMap(r => r.findings);
  if (result.context) result.context = result.context.map(locate);
  if (result.brief?.calculation) {
    const { calculation, pro } = result.brief;
    const support = findings.filter(f => pro.includes(f.id)).flatMap(f => f.refs);
    const checked = verifiedChart(() => contribution(job, checkRefs(calculation.refs, passages), support));
    const verified = checked?.calculation;
    result.brief = { ...result.brief };
    if (verified?.expression === calculation.expression && isDeepStrictEqual(verified.refs, calculation.refs))
      result.brief.calculation = { ...verified, refs: verified.refs.map(locate) };
    else withholdCalculation(result.brief, checked?.reason ?? '原算式或引文无法复核，请核对原始账单。');
  }
  if (result.comparison) {
    const { previous, current, conflict } = result.comparison;
    const prior = previous && priorJobId ? store.job(priorJobId) : undefined;
    if (previous && prior?.input.explore?.observationId !== observationId)
      throw Error('Invalid observation history');
    const original = result.comparison;
    const checked = verifiedChart(() => {
      if (!previous || !current || conflict || original.conflictPeriod || !prior ||
          !['supports', 'weakens', 'flat'].includes(original.direction)) return;
      const version = store.observations.version(observationId, expectedVersion);
      if (!version || version.jobId !== prior.id) return;
      assertBaseline(input.explore!, prior);
      checkRefs([current], passages);
      if (!explore.brief) return explore.localCheck ? localPaymentCheck(job, version, prior) : undefined;
      return compareEvidence(job, version, explore.brief, findings, prior);
    });
    const matched = checked?.amounts && checked.direction === original.direction &&
      isDeepStrictEqual(checked.previous, previous) && isDeepStrictEqual(checked.current, current);
    // Recheck saved as well as legacy amounts. New vetoes may hide a stale
    // direction, but never grant access to an uncited historical passage.
    if (['supports', 'weakens', 'flat'].includes(original.direction) && !matched) {
      const reason = checked?.conflictPeriod ? checked.reason : '原比较无法复核，请核对最终结算单。';
      result.comparison = { direction: 'insufficient', reason,
        ...(checked?.conflictPeriod ? { conflictPeriod: checked.conflictPeriod } : {}) };
      if (result.brief) result.brief = { ...result.brief, decision: 'defer', focus: '暂缓判断，先核实最终结算单',
        claim: '两期结算记录仍需核实，暂不判断实付增减。', rationale: reason,
        reviewNote: '本机复核未通过，已暂停展示原比较结果。' };
    }
    const { amounts: _cachedAmounts, ...comparison } = result.comparison;
    result.comparison = {
      ...comparison,
      ...(matched ? { amounts: checked.amounts } : {}),
      ...(previous ? { previous: locatedRef(previous, prior?.explore?.passages ?? []) } : {}),
      ...(current ? { current: locate(current) } : {}),
      ...(conflict ? { conflict: locate(conflict) } : {}),
    };
  }
  return {
    ...rest,
    mode,
    expectedVersion,
    observationId,
    ...(mode === 'verify' ? { strategy } : {}),
    explore: { ...result, roles: located },
  };
}

function cited(job: DiscoveryJob, purpose: 'prefill' | 'evidence') {
  const state = job.explore;
  if (!state) return [];
  const refs = [...Object.values(state.roles).flatMap((r) => r.findings.flatMap((f) => f.refs)), ...(state.context ?? [])];
  // A conflicting record can be inspected without making its company a research candidate.
  if (purpose === 'evidence' && state.comparison?.conflict) refs.push(state.comparison.conflict);
  if (!refs.length) return [];
  const ids = new Set(checkStoredRefs(refs, state.passages).map((r) => r.passageId));
  return state.passages.filter((p) => ids.has(p.id));
}

export function observationRoutes(o: Options) {
  const { store, equity, safe, fail } = o,
    db = store.observations;
  function requireClean(value: unknown) {
    if (!isDeepStrictEqual(value, safe(value))) o.fail(400, '请移除密钥或敏感参数后重试');
  }
  function checkRun(input: ExploreInput, progress?: ExploreState) {
    if (progress?.stage !== 'done' && !o.ready()) o.fail(503, '请先配置 DeepSeek，原话已保存在本机');
    if (input.web && /(?:[a-z]+:\/\/|www\.)/i.test(input.web.query)) o.fail(400, '搜索只接受独立关键词');
    // A saved search attempt consumes the grant even if no response arrived.
    // Reading saved hits or completing analysis never dispatches a second search.
    const receipt = progress?.collection;
    const needsSearch =
      (!progress || progress.stage === 'collect') &&
      !receipt?.frozen &&
      !receipt?.hits &&
      !receipt?.attempts?.includes(-1) &&
      !receipt?.failed.includes(-1);
    if (input.web?.provider === 'brave' && needsSearch && !(o.search?.key ?? searchKey)())
      o.fail(503, '请配置 Brave Search 或选用中文维基百科');
    if (db.get(input.observationId)?.version !== input.expectedVersion)
      o.fail(409, '原判断已有新版本，请重新打开');
  }
  async function original(job: DiscoveryJob, p: Passage) {
    if (p.kind !== 'filing') return true;
    const company = job.input.companies.find(
      (c) => c.symbol === p.symbol && c.documentIds.includes(p.sourceId)
    );
    if (!company) return false;
    try {
      const doc = await store.document(p.sourceId),
        chunk = doc?.chunks.find((c) => c.id === p.chunkId);
      return Boolean(
        doc &&
          chunk &&
          doc.symbol === p.symbol &&
          doc.cik === company.snapshot.security.cik &&
          doc.hash === p.hash &&
          p.start >= chunk.start &&
          p.start + p.text.length <= chunk.end &&
          doc.text.slice(p.start, p.start + p.text.length) === p.text
      );
    } catch {
      return false;
    }
  }
  async function candidates(job: DiscoveryJob) {
    if (job.explore?.outcome !== 'draft' || !['completed', 'partial'].includes(job.status)) return [];
    const result: string[] = [];
    const references = cited(job, 'prefill');
    for (const c of job.input.companies) {
      const claims = references.filter((p) => p.kind === 'filing' && p.symbol === c.symbol);
      if (!claims.length) continue;
      const member = store.universe().members.find((m) => m.symbol === c.symbol);
      if (member?.verification !== 'verified' || member.cik !== c.snapshot.security.cik) continue;
      try {
        const frozen = await equity.readEvidence(c.snapshotId),
          current = await equity.company(c.symbol);
        if (
          !isDeepStrictEqual(frozen.data, c.snapshot) ||
          current?.security.cik !== member.cik ||
          current?.security.symbol !== c.symbol ||
          current.security.kind !== 'common-stock'
        )
          continue;
        if ((await Promise.all(claims.map((p) => original(job, p)))).every(Boolean)) result.push(c.symbol);
      } catch {
        /* Keep the user's history readable when the original cache is unavailable. */
      }
    }
    return result;
  }
  async function route(
    method: string,
    path: string,
    body: Record<string, unknown>,
    params: URLSearchParams
  ): Promise<{ status: number; value: unknown }> {
    if (path === '/observations') {
      if (method === 'GET') {
        const cursor = params.get('before');
        const filter = params.get('filter') ?? 'all';
        if (cursor !== null && (!/^[1-9]\d{0,15}$/.test(cursor) || !Number.isSafeInteger(Number(cursor))))
          return fail(400, '无效观察分页');
        if (filter !== 'all' && filter !== 'due' && filter !== 'pending' && filter !== 'conflict')
          return fail(400, '无效观察筛选');
        return { status: 200, value: safe(db.list(cursor === null ? undefined : Number(cursor), filter)) };
      }
      if (method === 'POST') {
        fields(body, ['question']);
        requireClean(body);
        const value = db.create(body.question as string);
        o.memory?.capture({domain:'observation',id:value.id,label:'观察问题'},value.question);
        return { status: 201, value };
      }
    }
    const match =
      /^\/observations\/(obs_[\w-]{1,80})(?:\/(run|decisions|checks|prefill|jobs\/(j_[\w-]+)\/passages\/([\w-]+)))?$/.exec(
        path
      );
    const observation = match && db.get(match[1]!);
    if (!observation || !match) return fail(404, '未找到这条观察');
    const { id, question, version } = observation;
    const action = match[2];
    if (method === 'GET' && !action) {
      const jobs = [];
      for (const jobId of db.jobsFor(id)) {
        const job = store.job(jobId);
        if (!job || job.input.explore?.observationId !== id) throw Error('Invalid observation history');
        jobs.push({
          ...projection(job, store),
          resumable: o.canResume(job),
          candidates: await candidates(job),
        });
      }
      return {
        status: 200,
        value: safe({
          observation,
          jobs,
          versions: db.versions(id),
          decisions: db.decisions(id),
          checks: db.checks(id),
        }),
      };
    }
    if (method === 'GET' && match[3]) {
      const job = store.job(match[3]);
      const passage = job?.input.explore?.observationId === id && cited(job, 'evidence').find((p) => p.id === match[4]);
      if (!job || !passage || !(await original(job, passage)))
        return fail(404, '这轮研究没有可核对的对应引文');
      return { status: 200, value: safe(passage) };
    }
    if (method !== 'POST') return fail(404, '观察接口不存在');
    requireClean(body);
    if (action === 'run') {
      fields(
        body,
        body.mode === 'frame'
          ? ['mode', 'expectedVersion']
          : ['mode', 'expectedVersion', 'symbols', 'notes', 'web', 'strategy', 'baseline', 'rerun']
      );
      if (body.rerun !== undefined && typeof body.rerun !== 'boolean') return fail(400, '请明确是否重新验证');
      if (Number.isSafeInteger(body.expectedVersion) && body.expectedVersion !== version)
        return fail(409, '原判断已有新版本，请重新打开');
      const prior = db.version(id, version);
      const input = parseExplore({
        mode: body.mode,
        expectedVersion: body.expectedVersion,
        observationId: id,
        notes: body.notes === undefined ? [] : body.notes,
        web: body.web,
        strategy: body.strategy,
        baseline: body.baseline,
        ...(prior ? { priorJobId: prior.jobId } : {}),
      });
      const selected = body.symbols === undefined ? [] : o.symbols(body.symbols, 3);
      if (input.mode === 'verify' && !selected.length && !input.notes.length && !input.web)
        return fail(400, '请选择本轮要验证的材料');
      if (input.baseline) {
        const previous = prior && store.job(prior.jobId);
        assertBaseline(input, previous);
        const passage = previous?.explore?.passages.find((p) => p.id === input.baseline!.passageId);
        if (!previous || !passage || !(await original(previous, passage)))
          return fail(400, '上版引文已无法核对，请重新选择对照材料');
      }
      if (!selected.length && !body.rerun) {
        const jobId = db.reusableDraft(input);
        if (jobId) return { status: 202, value: { jobId, reused: true } };
      }
      checkRun(input);
      const u = store.universe();
      const companies = selected.length ? await o.freeze(selected, question) : [];
      const job = newDiscoveryJob('explore', {
        universeVersion: u.version,
        members: u.members.filter((m) => selected.includes(m.symbol)),
        companies,
        question,
        explore: input,
      });
      o.start(job);
      return { status: 202, value: { jobId: job.id } };
    }
    if (action === 'decisions') {
      const confirmed = db.decide(id, body);
      if (confirmed && confirmed.version > version && o.memory) {
        const tags = store.job(confirmed.jobId)?.symbols.slice(0, 8);
        o.memory.capture({domain:'observation',id,runId:confirmed.jobId,label:'确认的观察观点'},
          question,{kind:'judgment',text:confirmed.view,tags});
      }
      return { status: 200, value: safe({ version: confirmed }) };
    }
    if (action === 'checks') {
      return { status: 200, value: safe({ check: db.check(id, body) }) };
    }
    if (action === 'prefill') {
      fields(body, ['jobId', 'symbol']);
      const job = typeof body.jobId === 'string' ? store.job(body.jobId) : undefined;
      if (
        !job ||
        job.input.explore?.observationId !== id ||
        typeof body.symbol !== 'string' ||
        !(await candidates(job)).includes(body.symbol)
      )
        return fail(422, '公司或引用无法核实，请先检查本轮原文及证券身份');
      const brief = job.explore!.brief!,
        symbol = body.symbol;
      const gaps = [...new Set([...job.gaps, ...brief.gaps])];
      const prompt = [
        '请核实 ' + symbol + ' 的相关披露，区分用量、付款与成本。',
        '优先检查 ' + brief.focus,
        '同时考虑 ' + brief.alternative,
        '原始观察 ' + question,
      ].join('\n');
      return { status: 200, value: safe({ symbol, question: prompt.slice(0, 4000), gaps }) };
    }
    return fail(404, '观察接口不存在');
  }
  return { route, checkRun };
}
