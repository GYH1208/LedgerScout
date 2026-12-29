import { randomUUID } from 'node:crypto';
import { createDeepSeekRequest } from '@ledgerscout/agent-runtime';
import { EquityTransport, safeEquityCode } from '../../equity-data/src/transport.js';
import type { CompanySnapshot, SourceRef, Filing } from '../../equity-data/src/types.js';
import type { EquityJob, EquityCheckpoint } from './equity-store.js';
import type { createDiscoveryService } from './discovery-service.js';
import type { EquityAcquisition } from './equity-acquisition.js';
import { fail } from './equity-http.js';
import { EquityProvider } from '../../equity-data/src/provider.js';
import { runEquityResearch } from './equity-runtime.js';
import { retrieveChunks } from '../../equity-data/src/documents.js';

export function createResearchRunner(
  data: EquityAcquisition,
  discovery: ReturnType<typeof createDiscoveryService>,
) {
  const {
    store,
    options,
    config,
    getQuota,
    configured,
    modelConfig,
    provider,
    obtainCompany,
    safe,
    secrets,
  } = data;
  async function runResearch(
    job: EquityJob,
    refresh: boolean,
    signal: AbortSignal,
    { historical, recovery }: {
      historical?: EquityJob['queries'];
      recovery?: { cp: EquityCheckpoint; snapshot: CompanySnapshot };
    },
  ) {
    const refs: SourceRef[] = [];
    const api = provider(signal, job, refs, job.symbol);
    const startTime = performance.now(),
      initialElapsed = job.counts.elapsedMs;
    let runtimeStarted = false;
    try {
      let snapshot: CompanySnapshot | undefined = recovery?.snapshot,
        id = recovery?.cp.queryIds[0];
      const themeContext =
        job.discoveryContext && !recovery
          ? await discovery.context(job.discoveryContext, job.symbol)
          : undefined;
      if (themeContext) {
        snapshot = themeContext.company.snapshot;
        id = themeContext.company.snapshotId;
      }
      if (!snapshot && !refresh) {
        id =
          historical?.find((q) => q.source === 'company_snapshot')?.queryId ??
          job.screenContext?.snapshotId ??
          store.companyRef(job.symbol);
        if (id) {
          const proof = await store.readEvidence(id);
          if (proof.symbol !== job.symbol) fail(400, '快照与研究股票不匹配');
          snapshot = proof.data;
        }
      }
      if (!snapshot) {
        const loaded = await obtainCompany(job.symbol, api, refs);
        snapshot = loaded.snapshot;
        id = loaded.id;
      }
      if (snapshot.security.symbol !== job.symbol || snapshot.security.kind !== 'common-stock')
        fail(422, '证券身份未通过核验');
      if (!id) throw Error('Snapshot missing');
      const requested = new Set(job.question.match(/q_[A-Za-z0-9_-]+/g) ?? []);
      const prior = historical && !recovery ? store.conversation(job, historical, requested, secrets()) : undefined;
      const savedOnly = Boolean((historical || recovery) && (requested.size || /只复用|仅复用|不刷新|仅用缓存|只用缓存|离线/.test(job.question)));
      if (!recovery)
        job.queries = historical
          ? historical
          : [
              {
                queryId: id,
                symbol: job.symbol,
                source: 'company_snapshot',
                fetchedAt: snapshot.fetchedAt,
                data: { security: snapshot.security, metrics: snapshot.metrics },
              },
            ];
      if (themeContext) {
        const ref = await store.evidence(
          job.symbol,
          'AI application theme context',
          safe(themeContext.summary),
        );
        job.queries.push({
          queryId: ref.id,
          symbol: job.symbol,
          source: 'AI application theme context',
          fetchedAt: ref.fetchedAt,
          data: themeContext.summary,
        });
        for (const d of themeContext.documents) {
          if (d.symbol !== job.symbol || d.cik !== snapshot.security.cik) throw Error('Disclosure identity mismatch');
          const anchors = themeContext.anchors.filter(a => d.chunks.some(c => c.id === a.chunkId));
          const quotes = [...new Set(anchors.map(a => a.quote))].slice(0,5);
          const text = quotes.length
            ? quotes.join('\n')
            : retrieveChunks(d, job.question, { limit: 3 }).chunks.map((c) => c.text).join('\n');
          const proof = await store.evidence(
            job.symbol,
            d.sourceKind === 'sec' ? 'SEC disclosure' : 'Issuer disclosure',
            safe({
              accession: d.accession ?? d.id,
              text,
              url: d.url,
              filed: d.publishedAt,
              sourceDocumentId: d.id,
              quotes,
              document: d,
            }),
          );
          job.queries.push({
            queryId: proof.id,
            symbol: job.symbol,
            source: d.sourceKind === 'sec' ? 'SEC disclosure' : 'Issuer disclosure',
            fetchedAt: proof.fetchedAt,
            data: { accession: d.accession ?? d.id, filed: d.publishedAt },
          });
        }
      }
      if (recovery) job.queries = recovery.cp.queryIds.map((queryId) => recoverySourceQuery(queryId));
      let peers: CompanySnapshot[] = [];
      if (recovery || historical) {
        for (const q of job.queries.filter((q) => q.source === 'peer_snapshot'))
          peers.push((await store.readEvidence(q.queryId)).data);
      } else if (!themeContext) {
        const cached = await store.companies();
        peers = cached
          .filter(
            (s) =>
              s.security.symbol !== job.symbol &&
              s.security.kind === 'common-stock' &&
              Boolean(snapshot!.security.sector) &&
              s.security.sector === snapshot!.security.sector,
          )
          .slice(0, 3);
        for (const peer of peers) {
          const pid = store.companyRef(peer.security.symbol);
          if (pid)
            job.queries.push({
              queryId: pid,
              symbol: peer.security.symbol,
              source: 'peer_snapshot',
              fetchedAt: peer.fetchedAt,
              data: { security: peer.security, metrics: peer.metrics },
            });
        }
      }
      const allowedFilings = new Set(snapshot.filings.map((f) => f.accession));
      const readDisclosure = async (filing: Filing, toolSignal: AbortSignal) => {
        toolSignal.throwIfAborted();
        if (!allowedFilings.has(filing.accession)) throw Error('FILING_NOT_AUTHORIZED');
        const existing = job.queries.find(
          (q) =>
            q.source === 'SEC disclosure' &&
            (q.data as { accession?: string })?.accession === filing.accession,
        );
        if (existing) {
          const proof = await store.readEvidence(existing.queryId);
          return { queryId: existing.queryId, text: String(proof.data.text ?? ''), document: proof.data.document };
        }
        // A fresh transport must re-verify the exact original filing link through
        // the same CIK's current SEC submissions before it is allowed to fetch it.
        const transport = new EquityTransport(config(), {
          quota: getQuota(),
          fetch: options.fetch,
          signal: toolSignal,
          beforeRequest: async () => {
            toolSignal.throwIfAborted();
            if (job.counts.dataHttpRequests >= 32) throw Error('HTTP_BUDGET');
            job.counts.dataHttpRequests++;
            store.finish(safe(job));
          },
        });
        const current = (await transport.request('sec', `submissions/CIK${snapshot!.security.cik}.json`)) as {
          filings?: { recent?: { accessionNumber?: string[]; primaryDocument?: string[] } };
        };
        toolSignal.throwIfAborted();
        const index = current.filings?.recent?.accessionNumber?.indexOf(filing.accession) ?? -1;
        if (index < 0 || current.filings?.recent?.primaryDocument?.[index] !== filing.primaryDocument)
          throw Error('FILING_NO_LONGER_VERIFIABLE');
        const html = await new EquityProvider(transport).getFiling(filing);
        toolSignal.throwIfAborted();
        const { buildDocument } = await import('../../equity-data/src/documents.js');
        const document = buildDocument({
          id: `d_${randomUUID()}`,
          symbol: job.symbol,
          cik: snapshot!.security.cik,
          sourceKind: 'sec',
          url: filing.url,
          form: filing.form,
          accession: filing.accession,
          publishedAt: filing.filed,
          html,
        });
        const text = retrieveChunks(document, job.question, { limit: 3 })
          .chunks.map((c) => c.text)
          .join('\n');
        const proof = await store.evidence(
          job.symbol,
          'SEC disclosure',
          safe({
            accession: filing.accession,
            url: filing.url,
            filed: filing.filed,
            text,
            document, truncated: document.chunks.length > 3 || !!document.warnings.length,
          }),
        );
        job.queries.push({
          queryId: proof.id,
          symbol: job.symbol,
          source: 'SEC disclosure',
          fetchedAt: proof.fetchedAt,
          data: { accession: filing.accession, filed: filing.filed },
        });
        store.finish(safe(job));
        return { queryId: proof.id, text, document };
      };
      function recoverySourceQuery(queryId: string) {
        const original = store.run(job.sessionId, job.resumeOf!)!.queries.find((q) => q.queryId === queryId);
        if (!original) throw Error('Recovered query missing');
        return original;
      }
      job.counts.elapsedMs = initialElapsed + Math.ceil(performance.now() - startTime);
      const transportRequest = options.request ?? createDeepSeekRequest(modelConfig());
      const request = options.memory && !recovery
        ? options.memory.wrap(transportRequest, {domain:'us-equity',id:job.sessionId,runId:job.runId}, job.question, [job.symbol])
        : transportRequest;
      runtimeStarted = true;
      const result = await runEquityResearch({
        job,
        snapshot,
        peers,
        request,
        signal,
        checkpoint: recovery?.cp,
        ...prior,
        ...(configured().sec && !savedOnly && !job.queries.some(q=>q.source==='AI application theme context') ? { readDisclosure } : {}),
        readSavedDisclosure: async (queryId) => {
          if (
            !job.queries.some(
              (q) => q.symbol === job.symbol && q.queryId === queryId && ['SEC disclosure', 'Issuer disclosure'].includes(q.source),
            )
          )
            throw Error('UNAUTHORIZED_EVIDENCE');
          const q = await store.readEvidence(queryId);
          if (q.symbol !== job.symbol || !['SEC disclosure','Issuer disclosure'].includes(q.source))
            throw Error('UNAUTHORIZED_EVIDENCE');
          return { queryId, text: String(q.data.text ?? ''), source: q.source, document: q.data.document, quotes:q.data.quotes };
        },
        secrets: secrets(),
        saveCheckpoint: async (cp) => {
          store.checkpoint(cp);
          store.finish(safe(job));
        },
      });
      store.finish(safe(result));
    } catch (error) {
      if (runtimeStarted) throw error;
      job.status = signal.aborted ? 'cancelled' : 'failed';
      job.error = `无法取得并核验证券数据：${safeEquityCode(error)}。已保存的历史证据保留。`;
      job.counts.elapsedMs = initialElapsed + Math.ceil(performance.now() - startTime);
      job.resumable = false;
      store.finish(safe(job));
    }
  }
  return runResearch;
}
