import test from 'node:test';
import assert from 'node:assert/strict';
import { observationServer, root } from './observation-support.js';
import { observationCases, offlineObservationModel } from './fixtures/observations.js';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWebServer } from '../src/server.js';
import { cfg, done, post } from './support.js';
import { createDiscoveryService } from '../src/discovery-service.js';
import { EquityStore } from '../src/equity-store.js';
import { DiscoveryStore } from '../src/discovery-store.js';
import { buildDocument } from '../../equity-data/src/documents.js';

test('missing company documents do not block local observations or misstate coverage', async (t) => {
  const server = await observationServer(t, offlineObservationModel, async (dir) => {
    const store = new DiscoveryStore(dir);
    try {
      const members = ['AAA', 'BBB'].map((symbol, i) => ({
        symbol,
        cik: '000000000' + (i + 1),
        themes: ['workflow' as const],
        verification: 'verified' as const,
        sources: [],
      }));
      store.setUniverse(members, 0);
      for (const { symbol, cik } of members)
        await store.saveDocument(
          buildDocument({
            id: 'd_' + symbol,
            symbol,
            cik,
            sourceKind: 'sec',
            url: 'https://example.org/' + symbol,
            html: '<p>AI customers paid additional fees for testing.</p>',
          })
        );
    } finally {
      store.close();
    }
    rmSync(join(dir, 'discovery', 'documents', 'd_AAA.json'));
  });
  const p = await server.create('本季测试服务费用变化');
  const state = await server.get('/state');
  assert.equal(state.configured.deepseek, true);
  assert.equal(state.coverage.prepared, false);
  assert.match(state.coverage.warning, /AAA/);
  assert.deepEqual(state.companies.find((c: any) => c.symbol === 'AAA').documents, []);
  assert.equal(state.companies.find((c: any) => c.symbol === 'BBB').documents.length, 1);
  const job = await server.run(p, {
    mode: 'verify',
    expectedVersion: 0,
    notes: observationCases[2]!.notes,
  });
  assert.equal(job.explore.brief.decision, 'investigate');
  assert.equal((await server.get('/state')).busy, false);
  assert.equal((await server.get('/observations')).items[0].latestJobId, job.id);
});

test('a frozen Brave search survives loss of the key without allowing another search', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'obs-brave-'));
  const equity = new EquityStore(directory);
  let key = 'offline-brave-key';
  let searches = 0;
  const roles: string[] = [];
  const service = createDiscoveryService({
    directory,
    equity,
    search: {
      key: () => key,
      fetch: async () => {
        searches++;
        return Response.json({ grounding: { generic: [] } });
      },
    },
    request: async (r) => {
      const { role } = JSON.parse(r.messages[1]!.content);
      roles.push(role);
      if (role === 'synthesis' && roles.length === 4) throw Error('interrupted');
      return offlineObservationModel(r);
    },
  });
  t.after(async () => {
    await service.close();
    equity.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const send = async (path: string, body: Record<string, unknown>) =>
    (await service.route('POST', path, body, new URLSearchParams())).value as any;
  const item = await send('/observations', { question: '本季测试服务费用变化' });
  const path = '/observations/' + item.id;
  const body = {
    mode: 'verify',
    expectedVersion: 0,
    notes: observationCases[2]!.notes,
    web: { provider: 'brave', query: '测试服务价格' },
  };
  const { jobId } = await send(path + '/run', body);
  await service.wait();
  key = '';
  await assert.rejects(send(path + '/run', body), { status: 503 });
  await send('/resume', { jobId });
  await service.wait();
  const detail = (await service.route('GET', path, {}, new URLSearchParams())).value as any;
  assert.equal(detail.jobs[0].explore.brief.decision, 'investigate');
  assert.equal(searches, 1);
  assert.deepEqual(roles, ['industry', 'business', 'challenge', 'synthesis', 'synthesis']);
});

test('one changed customer receipt reverses the offline replay, only exact cited passages can be opened', async (t) => {
  let calls = 0;
  const s = await observationServer(t, (r) => {
    calls++;
    return offlineObservationModel(r);
  });
  const p = await s.create(observationCases[2]!.question),
    other = await s.create('另一个问题');
  for (const fixture of observationCases.slice(2, 4)) {
    const job = await s.run(p, { mode: 'verify', expectedVersion: 0, notes: fixture.notes });
    assert.equal(job.counts.modelRequests, 4, JSON.stringify(job));
    assert.equal(job.explore.brief.decision, fixture.expectedDecision);
    assert.equal(job.explore.collection, undefined);
    assert.equal(job.explore.passages, undefined);
    const refs = Object.values<any>(job.explore.roles).flatMap((r) => r.findings.flatMap((f: any) => f.refs));
    const ref = refs.find((r) => r.quote.includes(fixture.requiredQuote));
    assert.ok(ref, JSON.stringify(refs));
    const url = '/jobs/' + job.id + '/passages/';
    assert.ok((await s.get(p + url + ref.passageId)).text.includes(ref.quote));
    await s.get(p + url + 'unread', 404);
    await s.get(other + url + ref.passageId, 404);
  }
  assert.equal(calls, 8);
  for (const extra of [
    {},
    { notes: [{ title: '材料', text: '字'.repeat(5334) }] },
    { web: { provider: 'wiki', query: 'offline-model-secret' } },
    { web: { provider: 'wiki', query: '关键词', url: 'https://example.org' } },
  ])
    await s.send(p + '/run', { mode: 'verify', expectedVersion: 0, ...extra }, 400);
});

test('only approved Wiki keywords reach search, interrupted synthesis resumes without new reads and hides private input', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'obs-wiki-'));
  const calls: string[] = [],
    visits: string[] = [];
  let fail = false;
  const server = createWebServer({
    config: () => cfg(dir),
    search: {
      key: () => '',
      fetch: async (url) => {
        const u = new URL(String(url));
        visits.push(u.href);
        if (fail) throw Error('Offline');
        if (u.searchParams.get('pageids') === '71')
          return Response.json({
            query: { pages: { 71: { pageid: 71, extract: '本季同一团队为额外测试分钟实际付费。' } } },
          });
        return Response.json({
          query: { search: [{ pageid: 71, title: '测试费用', snippet: '未读摘要不能当作文字依据。' }] },
        });
      },
    },
    equity: {
      request: async (r) => {
        const payload = JSON.parse(r.messages[1]!.content);
        calls.push(payload.role);
        if (payload.role === 'synthesis' && calls.length === 4) throw Error('simulated interruption');
        assert.ok(!r.messages[1]!.content.includes('未读摘要'));
        return offlineObservationModel(r);
      },
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  await server.ready;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await server.shutdown;
    rmSync(dir, { recursive: true, force: true });
  });
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  const send = async (path: string, body: unknown, status = 202) => {
    const r = await post(base, root + path, body);
    assert.equal(r.status, status);
    return (await r.json()) as any;
  };
  const p =
    '/observations/' + (await send('/observations', { question: '自动化测试服务的研究私问' }, 201)).id;
  const web = { provider: 'wiki', query: '费用口径' };
  const job = await send(p + '/run', {
    mode: 'verify',
    expectedVersion: 0,
    web,
    notes: [{ title: '笔记', text: '未公开私人记录' }],
  });
  await done(base);
  assert.equal(visits.length, 2);
  assert.equal(new URL(visits[0]!).searchParams.get('srsearch'), web.query);
  for (const v of visits) assert.doesNotMatch(decodeURIComponent(v), /未公开|研究私问/);
  const read = async (path: string) => (await (await fetch(base + root + path)).json()) as any;
  for (const path of ['/state', p, '/jobs/' + job.jobId])
    assert.doesNotMatch(
      JSON.stringify(await read(path)),
      /未公开私人记录|未读摘要|"collection"|"passages"|"input"/
    );
  const failed = (await read(p)).jobs[0];
  assert.equal(failed.status, 'failed');
  assert.equal(failed.explore.stage, 'synthesis');
  await send('/resume', { jobId: job.jobId });
  await done(base);
  const child = (await read(p)).jobs[0];
  assert.equal(child.counts.modelRequests, 5);
  assert.equal(child.counts.dataHttpRequests, 2);
  assert.equal(child.explore.brief.decision, 'investigate');
  assert.deepEqual(calls, ['industry', 'business', 'challenge', 'synthesis', 'synthesis']);
  assert.equal(visits.length, 2);
  fail = true;
  await send(p + '/run', { mode: 'verify', expectedVersion: 0, web });
  await done(base);
  const missing = (await read(p)).jobs[0];
  assert.equal(missing.status, 'partial');
  assert.equal(missing.counts.modelRequests, 0);
  assert.equal(missing.explore.outcome, 'insufficient');
});

test('newly protected frozen input blocks recovery before consuming a parent', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'obs-key-change-')),
    equity = new EquityStore(directory);
  const marker = 'local-secret-added-after-interruption';
  let secrets: string[] = [];
  const options = {
    directory,
    equity,
    secrets: () => secrets,
    request: async () => {
      throw Error('offline');
    },
  };
  let service = createDiscoveryService(options);
  const send = async (path: string, body: Record<string, unknown>) =>
    (await service.route('POST', path, body, new URLSearchParams())).value as any;
  t.after(async () => {
    try {
      await service.close();
    } finally {
      equity.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
  const item = await send('/observations', { question: '测试费用' });
  const { jobId } = await send('/observations/' + item.id + '/run', {
    mode: 'verify',
    expectedVersion: 0,
    notes: [{ title: '客户', text: '测试费用 ' + marker }],
  });
  await service.wait();
  await service.close();
  secrets = [marker];
  service = createDiscoveryService(options);
  await assert.rejects(send('/resume', { jobId }), { status: 409 });
  const detail = (await service.route('GET', '/observations/' + item.id, {}, new URLSearchParams()))
    .value as any;
  assert.equal(detail.jobs.length, 1);
  assert.equal(detail.jobs[0].resumedBy, undefined);
  assert.doesNotMatch(JSON.stringify(detail), new RegExp(marker));
});
test('a shorter number only highlights the standalone match at its exact original position', async (t) => {
  const text = '  无关\r\n费用原为 112 元，现为 12 元。';
  const s = await observationServer(t, async (request) => {
    const reply = await offlineObservationModel(request);
    const input = JSON.parse(request.messages[1]!.content),
      data = JSON.parse(reply.content);
    if (input.role === 'business')
      data.findings = [
        {
          attribution: 'unknown',
          inference: '核实费用口径',
          refs: [{ passageId: input.passages.find((p: any) => p.text.includes('费用')).id, quote: '12 元' }],
        },
      ];
    return { content: JSON.stringify(data) };
  });
  const p = await s.create('费用是否增加？');
  const job = await s.run(p, { mode: 'verify', expectedVersion: 0, notes: [{ title: '报价', text }] });
  const ref = job.explore.roles.business.findings[0].refs[0];
  const passage = await s.get(p + '/jobs/' + job.id + '/passages/' + ref.passageId);
  assert.equal(passage.start, text.indexOf('费用'));
  assert.equal(ref.offset + passage.start, text.lastIndexOf('12 元'));
});
