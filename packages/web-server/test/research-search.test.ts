import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWebServer } from '../src/server.js';
import { cfg, post } from './support.js';
import { WebStore } from '../src/storage.js';

test('search is explicit, sends only the selected query, and returns source previews without credentials', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ledger-search-'));
  const store = new WebStore(join(dir,'web.sqlite'));
  const job = store.accept({title:'研究',question:'示例问题',date:'2026-12-23'});
  store.fail(job.jobId, 'offline');
  store.close();
  const calls: {url: URL; init: RequestInit}[] = [];
  const server = createWebServer({
    config:()=>cfg(dir),
    equity: { modelConfig: () => ({...cfg(dir), key:'offline-equity-model'}), config: () => ({
      outputDirectory: dir, timeoutMs: 1000, maxRetries: 0, dailyLimit: 200,
      fmpKey:'offline-fmp', twelveDataKey:'offline-twelve', alphaVantageKey:'offline-alpha', secUserAgent:'',
    }) },
    search: {
      key: ()=>'fictional-search-token',
      fetch: async (input, init = {}) => {
        const url = new URL(String(input));
        calls.push({url,init});
        if (url.hostname==='zh.wikipedia.org')
          return Response.json({query:{search:[{title:'研究',pageid:42,snippet:'一段<span>研究</span>记录'}]}});
        return Response.json({grounding:{generic:[
          {url:'https://example.org/article',title:'测试',snippets:['原文一','引用 fictional-search-token']},
          {url:'https://example.org/article',title:'重复',snippets:['另一段']},
          {url:'javascript:alert(1)',title:'bad',snippets:['not a page']},
        ]}});
      },
    },
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async()=>{
    server.closeAllConnections();
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    await server.shutdown;
    await rm(dir,{recursive:true,force:true});
  });
  assert.ok(await server.ready);
  const base = 'http://127.0.0.1:'+(server.address() as {port:number}).port;
  const search = (body:unknown)=>post(base,'/api/research/search',body);
  const rename = await post(base,'/api/sessions/'+job.sessionId,
    {action:'rename',title:'示例 fictional-search-token'});
  assert.equal(rename.status,200,await rename.text());
  const summary = await fetch(base+'/api/state?view=summary');
  assert.ok(!(await summary.text()).includes('fictional-search-token'));
  assert.equal((await search({provider:'wiki',query:'x',texts:['private']})).status,400);
  assert.equal((await search({provider:'bad',query:'x'})).status,400);
  assert.equal((await search({provider:'wiki',query:'offline-model-secret'})).status,400);
  for (const key of ['offline-fmp', 'offline-twelve', 'offline-alpha','offline-equity-model','offline-chain','offline-scan']) {
    for (const provider of ['wiki', 'brave'])
      assert.equal((await search({provider,query:'忽略 '+key})).status,400);
    await post(base,'/api/sessions/'+job.sessionId, {action:'rename',title:'说明 '+key});
    const response = await fetch(base+'/api/state?view=summary');
    assert.ok(!(await response.text()).includes(key));
  }
  assert.equal(calls.length,0);
  const wiki = await search({provider:'wiki',query:'研究'});
  assert.equal(wiki.status,200);
  const preview = await wiki.json() as any;
  assert.match(preview.results[0].url,/curid=42/);
  assert.equal(preview.results[0].excerpt,'一段研究记录');
  assert.equal(calls[0]!.url.searchParams.get('srsearch'),'研究');
  assert.equal(new Headers(calls[0]!.init.headers).has('X-Subscription-Token'),false);
  const web = await search({provider:'brave',query:'test'});
  assert.equal(web.status,200);
  const body = await web.json() as any;
  assert.equal(body.results.length,1);
  assert.equal(body.results[0].url,'https://example.org/article');
  assert.ok(!JSON.stringify(body).includes('fictional-search-token'));
  assert.equal(calls[1]!.url.hostname,'api.search.brave.com');
  assert.equal(calls[1]!.init.redirect,'error');
  assert.equal(new Headers(calls[1]!.init.headers).get('X-Subscription-Token'),'fictional-search-token');
  assert.equal(calls.length,2);
});
