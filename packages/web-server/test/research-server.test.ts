import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { ResearchStore, runResearch } from '@ledgerscout/agent-runtime';
import { createWebServer } from '../src/server.js';
import { cfg, post, state, done } from './support.js';
import { textModel } from '../../agent-runtime/test/research-model.js';
async function service(dir: string) {
  const config = cfg(dir);
  config.chain.alchemyKey = '';
  config.chain.etherscanKey = '';
  const server = createWebServer({
    config: () => config,
    runResearch: (o) => runResearch({ ...o, request: textModel }),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  await server.ready;
  return {
    base: `http://127.0.0.1:${(server.address() as any).port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      await server.shutdown;
    },
  };
}
test('research needs only model configuration and preserves real history and scoped citations', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'research-http-'));
  let app = await service(dir);
  try {
    const available = await state(app.base);
    assert.equal(available.body.capabilities.research.ready, true);
    assert.equal(available.body.capabilities.ethereum.ready, false);
    assert.equal((await post(app.base, '/api/runs', { question: '链上' })).status, 503);
    for (const invalid of [
      { kind: 'research', depth: 'unbounded' },
      { kind: 'research', depth: null },
      { kind: 'ethereum', depth: 'deep' },
      { kind: 'research', depth: 'deep', resumeRunId: 'r_invalid' },
    ]) assert.equal((await post(app.base, '/api/runs', { ...invalid, question: '测试' })).status, 400);
    const response = await post(app.base, '/api/runs', {
      kind: 'research',
      question: '比较价格',
      depth: 'quick',
      texts: [
        { title: '甲', text: '甲方案10元。' },
        { title: '乙', text: '乙方案20元。' },
      ],
    });
    assert.equal(response.status, 202);
    const ids: any = await response.json();
    const final = await done(app.base);
    const turn = final.sessions[0].turns[0];
    assert.equal(turn.status, 'completed');
    assert.equal(turn.run.kind, 'research');
    assert.ok(turn.progress.length <= 12);
    assert.ok(turn.progress.some((e: {type:string}) => e.type === 'research_plan'));
    assert.equal(turn.run.task.depth, 'quick');
    assert.equal(turn.run.task.limits.maxToolCalls, 6);
    assert.equal('queries' in turn.run, false);
    assert.equal('address' in turn.run, false);
    const citation = turn.run.citedEvidenceIds[0];
    const e = await fetch(`${app.base}/api/research-evidence/${ids.jobId}/${citation}`);
    assert.equal(e.status, 200);
    assert.equal(((await e.json()) as any).evidence.text, '甲方案10元。');
    assert.equal((await fetch(`${app.base}/api/research-evidence/${ids.jobId}/e_foreign`)).status, 404);
    assert.equal(
      (await post(app.base, '/api/runs', { question: '混用', sessionId: ids.sessionId })).status,
      409,
    );
    assert.equal((await post(app.base, '/api/runs', { kind: 'unknown', question: '测试' })).status, 400);
    await app.close();
    app = await service(dir);
    assert.equal((await state(app.base)).body.sessions[0].turns[0].run.answer, turn.run.answer);
    assert.equal(
      (await post(app.base, '/api/runs', { kind: 'research', question: '再解释', sessionId: ids.sessionId }))
        .status,
      202,
    );
    const follow = await done(app.base);
    assert.equal(follow.sessions[0].turns[1].run.sources[0].id, turn.run.sources[0].id);
    assert.equal(follow.sessions[0].turns[1].run.task.depth, 'standard');
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});
test('web metadata remains bound to a late citation after restart, and invalid provenance is rejected', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ledger-web-source-'));
  let app = await service(dir);
  try {
    const web = { url:'https://example.org/report', provider:'brave', retrievedAt:'2026-09-01T10:00:00.000Z' };
    const submit = (origin: unknown) => post(app.base, '/api/runs', {
      kind:'research', question:'报价', texts:[{title:'报告',text:'文'.repeat(510)+'报价',web:origin}],
    });
    for (const invalid of [{...web,url:'file:///local'}, {...web,url:'https://name@example.org/'},
      {...web,provider:'unknown'}, {...web,retrievedAt:'wrong'}, {...web,extra:true}])
      assert.equal((await submit(invalid)).status,400);
    const accepted = await submit(web);
    assert.equal(accepted.status,202);
    const { jobId, sessionId } = await accepted.json() as any;
    const run = (await done(app.base)).sessions[0].turns[0].run;
    const second = run.evidence[1];
    assert.ok(second.locator.charStart > 0);
    assert.deepEqual(run.sources[0].web,web);
    await app.close();
    app = await service(dir);
    const res = await fetch(app.base+'/api/research-evidence/'+jobId+'/'+second.id);
    assert.equal(res.status,200);
    assert.deepEqual((await res.json() as any).source.web,web);
    const store = new ResearchStore(dir,sessionId);
    const snapshot = await store.loadLatest();
    Object.assign(snapshot!.sources[0]!,{web:{...web,url:'https://example.org/changed'}});
    await assert.rejects(store.finish(snapshot!));
  } finally { await app.close(); await rm(dir, {recursive:true,force:true}); }
});

test('uncited fragments stay in the local snapshot but cannot be opened as citations', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'research-citations-'));
  let app = await service(dir);
  try {
    const response = await post(app.base, '/api/runs', {
      kind: 'research', question: '比较价格',
      texts: [{ title: '报价', text: '甲方案10元。\n\n乙方案20元。\n\n附件条款。' }],
    });
    assert.equal(response.status, 202);
    const {jobId,sessionId} = await response.json() as {jobId:string;sessionId:string};
    const turn = (await done(app.base)).sessions[0].turns[0];
    const snapshot = await new ResearchStore(dir,sessionId).loadSummary(turn.run.runId);
    const omitted = snapshot.evidence.find(e => !turn.run.citedEvidenceIds.includes(e.id));
    assert.ok(omitted);
    const lookup = (id:string) => fetch(`${app.base}/api/research-evidence/${jobId}/${id}`);
    assert.equal((await lookup(turn.run.citedEvidenceIds[0])).status,200);
    assert.equal((await lookup(omitted.id)).status,404);
    await app.close();
    app = await service(dir);
    assert.equal((await lookup(omitted.id)).status,404);
    assert.equal((await lookup(turn.run.citedEvidenceIds[0])).status,200);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});
test('research rejects excessive material payloads and invalid input before accepting a job', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'research-size-'));
  const app = await service(dir);
  try {
    assert.equal(
      (
        await post(app.base, '/api/runs', {
          kind: 'research',
          question: 'test',
          texts: [{ title: 'big', text: '甲'.repeat(9000) }],
        })
      ).status,
      413,
    );
    assert.equal(
      (
        await post(app.base, '/api/runs', {
          kind: 'research',
          question: 'test',
          texts: [{ title: 'empty', text: '' }],
        })
      ).status,
      400,
    );
    assert.equal((await state(app.base)).body.sessions.length, 0);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});
function textPdf(): Buffer {
  const contents = 'BT /F1 12 Tf 35 70 Td (Official transcript: AI customer adoption.) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 100] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${contents.length} >>\nstream\n${contents}\nendstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Root 1 0 R /Size 6 >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf);
}

const upload = (name: string, bytes: string | Buffer) => ({
  name,
  data: Buffer.from(bytes).toString('base64'),
});
test('a model-only workspace reads a PDF, Markdown and TXT, cites page and restores the same file snapshot', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'research-files-'));
  let app = await service(dir);
  try {
    const response = await post(app.base, '/api/runs', {
      kind: 'research',
      question: '比较',
      files: [
        upload('报告.pdf', textPdf()),
        upload('notes.md', '# 成本\n\n乙方案20元。'),
        upload('price.txt', '甲方案10元。'),
      ],
    });
    assert.equal(response.status, 202);
    const ids: any = await response.json();
    const final = await done(app.base);
    const turn = final.sessions[0].turns[0];
    assert.equal(turn.status, 'completed');
    assert.equal(turn.run.counts.http, 0);
    assert.deepEqual(
      turn.run.sources.map((s: any) => s.kind),
      ['pdf', 'markdown', 'txt'],
    );
    assert.match(turn.run.sources[0].fileHash, /^[a-f0-9]{64}$/);
    const citation = turn.run.citedEvidenceIds[0];
    const result: any = await (
      await fetch(app.base + '/api/research-evidence/' + ids.jobId + '/' + citation)
    ).json();
    assert.equal(result.evidence.locator.page, 1);
    assert.match(result.evidence.text, /AI customer adoption/);
    await app.close();
    app = await service(dir);
    assert.equal(
      (await post(app.base, '/api/runs', { kind: 'research', question: '追问', sessionId: ids.sessionId }))
        .status,
      202,
    );
    const next = await done(app.base);
    assert.equal(next.sessions[0].turns[1].run.sources[0].id, turn.run.sources[0].id);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});
test('invalid, binary, forged, unsupported, and oversized uploads never start a job', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'research-files-bad-'));
  const app = await service(dir);
  try {
    for (const file of [
      upload('x.pdf', 'bad'),
      upload('x.txt', Buffer.from([255])),
      upload('x.md', 'x\0y'),
      upload('../foo.txt', 'abc'),
      upload('x.html', 'abc'),
      upload('empty.txt', '  '),
      { name: 'a.txt', data: '!?' },
      upload('x.pdf', '%PDF-1.4\ncorrupt'),
      upload('x.txt', Buffer.alloc(2 * 1024 * 1024 + 1)),
    ]) {
      const r = await post(app.base, '/api/runs', { kind: 'research', question: '阅读', files: [file] });
      assert.ok([400, 413, 422].includes(r.status));
    }
    const forged = await post(app.base, '/api/runs', {
      kind: 'research',
      question: '伪造',
      texts: [{ title: 'x', text: 'a', kind: 'pdf' }],
    });
    assert.equal(forged.status, 400);
    assert.equal((await state(app.base)).body.sessions.length, 0);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});
test('long document supports local keyword lookup without sending entire file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'research-search-'));
  const config = cfg(dir);
  let round = 0;
  const server = createWebServer({
    config: () => config,
    runResearch: (o) =>
      runResearch({
        ...o,
        request: async (req) => {
          assert.ok(!JSON.stringify(req.messages).includes('DO_NOT_SEND'));
          const sourceId = JSON.parse(req.messages.find((m) => m.role === 'user')!.content).sources[0].id;
          if (++round === 1)
            return {
              content: '',
              toolCalls: [
                { id: 'search', name: 'research_read_evidence', arguments: { sourceId, query: '续约率' } },
              ],
            };
          const rows = JSON.parse(req.messages.at(-1)!.content).records;
          assert.equal(rows.length, 1);
          assert.match(rows[0].text, /续约率为92%/);
          return { content: JSON.stringify({ answer: '续约率为92%', evidenceIds: [rows[0].id], gaps: [] }) };
        },
      }),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  await server.ready;
  const base = 'http://127.0.0.1:' + (server.address() as any).port;
  try {
    const r = await post(base, '/api/runs', {
      kind: 'research',
      question: '续约率',
      files: [upload('文档.md', 'DO_NOT_SEND\n\n' + '背景材料'.repeat(3000) + '\n\n续约率为92%')],
    });
    assert.equal(r.status, 202);
    const turn = (await done(base)).sessions[0].turns[0];
    assert.equal(turn.run.answer, '续约率为92%');
    assert.equal(turn.status, 'partial');
    assert.match(turn.run.warnings.join(''), /片段/);
    assert.ok(!JSON.stringify(turn).includes('DO_NOT_SEND'));
  } finally {
    server.closeAllConnections();
    server.close();
    await server.shutdown;
    await rm(dir, { recursive: true, force: true });
  }
});

test('Alchemy alone enables deterministic balance queries without sending a model request', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'research-fast-'));
  const { offlineRun, question } = await import('./support.js');
  const config = cfg(dir);
  config.key = '';
  config.chain.etherscanKey = '';
  let modelCalls = 0;
  const server = createWebServer({
    config: () => config,
    run: offlineRun({
      onModel: async () => {
        modelCalls++;
      },
    }),
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  await server.ready;
  const base = 'http://127.0.0.1:' + (server.address() as any).port;
  try {
    const s = (await state(base)).body;
    assert.equal(s.capabilities.ethereum.balance, true);
    assert.equal(s.capabilities.research.ready, false);
    assert.equal((await post(base, '/api/runs', { question })).status, 202);
    const turn = (await done(base)).sessions[0].turns[0];
    assert.equal(turn.status, 'completed');
    assert.equal(modelCalls, 0);
    assert.equal(turn.run.counts.models, 0);
    assert.equal((await post(base, '/api/runs', { question: question + '，并分析资金流' })).status, 503);
    assert.equal((await post(base, '/api/runs', { kind: 'research', question: '测试' })).status, 503);
  } finally {
    server.closeAllConnections();
    server.close();
    await server.shutdown;
    await rm(dir, { recursive: true, force: true });
  }
});

test('denied access never appears as a zero count in history', async () => {
  const { publicQuery } = await import('../src/views.js');
  for (const kind of ['list_asset_transfers', 'list_normal_transactions'] as const) {
    const q = publicQuery({
      kind,
      status: 'error',
      data: {},
      error: { code: 'AUTH_ERROR', message: 'denied' },
    } as any);
    assert.equal(q.count, undefined);
    assert.equal(q.counts, undefined);
  }
});
