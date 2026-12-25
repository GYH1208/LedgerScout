import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { ResearchStore, runResearch, type RequestModel } from '@ledgerscout/agent-runtime';
import { importMaterials } from '../src/research-files.js';
import { createWebServer } from '../src/server.js';
import { researchWeb } from '../src/research-web.js';
import { cfg, post, done } from './support.js';

async function temporary(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'ls-tools-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
function sequential(steps: [string, Record<string, unknown>][], seen: any[]): RequestModel {
  return async (req) => {
    const pages = req.messages.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content));
    const step = steps[pages.length];
    if (pages.length) seen.push(pages.at(-1));
    if (step && !req.finalOnly) {
      const [name, args] = step,
        sourceId = JSON.parse(req.messages.find((m) => m.role === 'user')!.content).sources[0]?.id;
      return {
        content: '',
        toolCalls: [
          {
            name,
            id: 'c' + pages.length,
            arguments: { ...args, ...(name.endsWith('_table') ? { sourceId } : {}) },
          },
        ],
      };
    }
    return {
      content: JSON.stringify({
        claims: [{ text: 'result', evidenceIds: pages.flatMap((p) => p.records?.map((r: any) => r.id) ?? []) }],
        gaps: [],
      }),
    };
  };
}
test('search_documents returns separately citable hits across materials', () =>
  temporary(async (dir) => {
    const seen: any[] = [];
    const r = await runResearch({
      input: '对比',
      texts: [
        { title: 'A', text: 'abc target' },
        { title: 'B', text: 'TARGET xyz' },
      ],
      outputDirectory: dir,
      request: sequential([['search_documents', { query: 'target' }]], seen),
    });
    assert.equal(r.citedEvidenceIds.length, 2);
    assert.equal(r.task.status, 'completed');
    assert.equal(new Set(seen[0].records.map((r: any) => r.sourceId)).size, 2);
  }));
const table = () =>
  importMaterials(
    [],
    [{ name: 'sample.csv', data: Buffer.from('region,amount\nA,0.1\nB,2\nA,0.2\nC,\n').toString('base64') }],
    new AbortController().signal,
  );
test('table queries operate on persisted rows and return precise grouped, filtered and sorted evidence', () =>
  temporary(async (dir) => {
    const seen: any[] = [];
    const r = await runResearch({
      input: '列出字段',
      texts: await table(),
      outputDirectory: dir,
      request: sequential([['inspect_table', {}]], seen),
    });
    assert.match(seen[0]?.records?.[0].text ?? '', /amount/);
    const follow = await runResearch({
      sessionId: r.sessionId,
      input: '分组',
      outputDirectory: dir,
      request: sequential(
        [
          [
            'query_table',
            {
              sheet: 'CSV',
              groupBy: 'A',
              column: 'B',
              aggregate: 'sum',
              filter: { column: 'B', op: 'gt', value: '0' },
              sort: 'desc',
            },
          ],
        ],
        seen,
      ),
    });
    const text = seen.at(-1)?.records?.[0]?.text ?? '';
    assert.deepEqual(JSON.parse(text).rows, [
      { group: 'B', rows: 1, numeric: 1, value: '2' },
      { group: 'A', rows: 2, numeric: 2, value: '0.3' },
    ]);
    assert.equal(follow.citedEvidenceIds.length, 1);
    assert.equal(follow.task.budget.http, 0);
    const store = new ResearchStore(dir, r.sessionId);
    const saved = await store.loadLatest();
    assert.equal(saved?.evidence.find((e) => e.id === follow.citedEvidenceIds[0])?.text, text);
    const fake = structuredClone(saved!);
    fake.evidence.find((e) => e.id === follow.citedEvidenceIds[0])!.text = '999';
    await assert.rejects(store.finish(fake));
  }));
test('a long web search leaves capacity to query a local table after reading the page', () =>
  temporary(async (dir) => {
    const seen: any[] = [];
    const result = await runResearch({
      input: '查阅网页对比本地数据',
      texts: await table(),
      outputDirectory: dir,
      web: { provider: 'wiki', query: '新闻' },
      webReader: {
        search: async () =>
          Array.from({ length: 5 }, (_, i) => ({
            title: '新闻'.repeat(30),
            excerpt: '摘要'.repeat(45),
            url: 'https://zh.wikipedia.org/?curid=' + (12 + i),
          })),
        read: async () => ({
          text: '正文'.repeat(2500),
          fetchedAt: new Date().toISOString(),
          truncated: false,
        }),
      },
      request: sequential(
        [
          ['web_search', {}],
          ['read_webpage', { index: 1 }],
          ['query_table', { column: 'B', aggregate: 'sum' }],
        ],
        seen,
      ),
    });
    assert.equal(result.task.budget.tools, 3);
    assert.match(result.evidence.find((e) => e.calculation)?.text ?? '', /2\.3/);
  }));
test('unauthorized web tools stay hidden and table tools require structured data', () =>
  temporary(async (dir) => {
    let names: string[] = [];
    await runResearch({
      input: 'lookup',
      texts: [{ title: 'local', text: 'secret' }],
      outputDirectory: dir,
      request: async (r) => {
        names = r.tools.map((t) => t.name);
        return { content: '{}' };
      },
    });
    assert.ok(names.includes('research_read_evidence'));
    assert.ok(!names.some((n) => /web|table/.test(n)));
  }));
test('resume restores exact web scope, cached search, and table evidence without another search', () =>
  temporary(async (dir) => {
    let searches = 0;
    const reader = {
      search: async () => {
        searches++;
        return [{ title: 'public', excerpt: 'summary', url: 'https://example.org/a' }];
      },
      read: async () => ({ text: 'body', fetchedAt: new Date().toISOString(), truncated: false }),
    };
    const steps: [string, Record<string, unknown>][] = [
      ['web_search', {}],
      ['read_webpage', { index: 1 }],
      ['query_table', { column: 'B', aggregate: 'sum' }],
    ];
    const controller = new AbortController();
    const interrupted = await runResearch({
      input: 'review',
      texts: await table(),
      outputDirectory: dir,
      web: { provider: 'brave', query: 'public' },
      webReader: reader,
      request: sequential(steps, []),
      signal: controller.signal,
      onEvent: (e) => {
        if (e.type === 'tool_finished') controller.abort();
      },
    });
    assert.equal(interrupted.resumable, true);
    const resumed = await runResearch({
      input: '',
      outputDirectory: dir,
      webReader: reader,
      resumeRunId: interrupted.runId,
      sessionId: interrupted.sessionId,
      request: sequential(steps, []),
    });
    assert.equal(searches, 1);
    assert.equal(resumed.task.budget.http, 2);
    assert.equal(resumed.citedEvidenceIds.length, 2);
    assert.ok(!resumed.warnings.some((w) => w.includes('恢复链')));
    const result = await new ResearchStore(dir, resumed.sessionId).loadLatest();
    assert.equal(result?.sources.length, 2);
    let names: string[] = [];
    await runResearch({
      input: 'follow up',
      outputDirectory: dir,
      sessionId: resumed.sessionId,
      webReader: reader,
      request: async (req) => {
        names = req.tools.map((t) => t.name);
        return { content: '{}' };
      },
    });
    assert.ok(!names.includes('web_search'));
    assert.ok(names.includes('query_table'));
  }));
test('Brave pages reject local URLs, redirects and scripts, and never receive search credentials', async () => {
  const destinations: string[] = [];
  const reader = researchWeb(
    {
      key: () => 'private-test',
      fetch: async (url, init) => {
        assert.ok(!JSON.stringify(init?.headers).includes('private-test'));
        destinations.push(String(url));
        if (String(url).includes('/redirect')) return new Response(null, { status: 302 });
        return new Response('<script>hidden secret</script><p>Evidence</p>', {
          headers: { 'content-type': 'text/html' },
        });
      },
    },
    [],
  );
  const signal = new AbortController().signal;
  await assert.rejects(reader.read('https://localhost/hidden', signal));
  await assert.rejects(reader.read('https://127.0.0.1/hidden', signal));
  await assert.rejects(reader.read('https://example.org/redirect', signal));
  const page = await reader.read('https://example.org/report', signal);
  assert.deepEqual(destinations, ['https://example.org/redirect', 'https://example.org/report']);
  assert.equal(page.text, 'Evidence');
});
test('web grant sends only exact keywords and reads indexed public pages with citable provenance', () =>
  temporary(async (dir) => {
    const seen: any[] = [],
      calls: string[] = [];
    const app = createWebServer({
      config: () => cfg(dir),
      search: {
        fetch: async (url) => {
          calls.push(String(url));
          if (String(url).includes('pageids=123'))
            return Response.json({ query: { pages: { 123: { pageid: 123, extract: 'full page verified' } } } });
          if (String(url).includes('/w/api.php'))
            return Response.json({ query: { search: [{ pageid: 123, title: 'Title', snippet: 'snippet' }] } });
          return new Response(null, { status: 302 });
        },
      },
      runResearch: (o) =>
        runResearch({
          ...o,
          request: sequential(
            [
              ['web_search', {}],
              ['read_webpage', { index: 1 }],
            ],
            seen,
          ),
        }),
    });
    app.listen(0, '127.0.0.1');
    await once(app, 'listening');
    await app.ready;
    const base = 'http://127.0.0.1:' + (app.address() as any).port;
    try {
      const body = {
        kind: 'research',
        question: 'private question',
        web: { provider: 'wiki', query: 'public' },
      };
      assert.equal(
        (await post(base, '/api/runs', { ...body, web: { ...body.web, url: 'https://example.org' } })).status,
        400,
      );
      const response = await post(base, '/api/runs', body);
      assert.equal(response.status, 202);
      const final = await done(base),
        run = final.sessions[0].turns[0].run;
      assert.equal(calls.length, 2);
      assert.equal(new URL(calls[0]!).searchParams.get('srsearch'), 'public');
      assert.doesNotMatch(calls.join(''), /private/);
      assert.equal(run.counts.http, 2);
      assert.equal(run.sources[0].web.url, 'https://zh.wikipedia.org/?curid=123');
      assert.equal(run.evidence[0].text, 'full page verified');
      assert.equal(run.citedEvidenceIds.length, 1);
    } finally {
      app.closeAllConnections();
      await new Promise<void>((r) => app.close(() => r()));
      await app.shutdown;
    }
  }));
