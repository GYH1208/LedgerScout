import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { WebStore } from '../../../packages/web-server/src/storage.ts';
import { EquityStore } from '../../../packages/web-server/src/equity-store.ts';
import { researchResult } from '../../../packages/agent-runtime/test/research-support.ts';
import { post, start } from '../../../packages/web-server/test/support.ts';

const dir = await mkdtemp(join(tmpdir(), 'ledger-history-ui-'));
let browser, vite, api, oldest;
try {
  const db = new WebStore(join(dir,'web.sqlite'));
  try {
    let sessionId;
    for (let i = 0; i < 52; i++) {
      const job = db.accept({title:'研究条目'+i,question:'原始问题'+i,kind:'research',date:'2026-12-23',
        ...(i>30 ? {sessionId} : {})});
      sessionId = job.sessionId;
      if (i === 0) oldest = sessionId;
      db.finishResearch(job.jobId, researchResult(sessionId,'r_test_'+i));
    }
  } finally { db.close(); }
  const equities = new EquityStore(dir);
  let original, oldestEquity;
  try {
    equities.setPool(['AAA']);
    const fetchedAt = new Date().toISOString();
    const snapshot = {
      security:{symbol:'AAA',name:'Offline fixture',cik:'0000000001',exchange:'NASDAQ',currency:'USD',country:'US',kind:'common-stock'},
      financials:{annual:[],quarterly:[],warnings:[]}, metrics:{}, filings:[],sourceRefs:[],fetchedAt,warnings:[],
    };
    original = await equities.saveCompany(snapshot);
    const newer = await equities.saveCompany(snapshot);
    for (let i=1; i<=22; i++) {
      const job = equities.accept('AAA','较早的对话 '+i,oldestEquity);
      oldestEquity = job.sessionId;
      equities.finish({...job,status:'completed',queries:[{
        queryId:i===1 ? original : newer,source:'company_snapshot',symbol:'AAA',fetchedAt,data:{},
      }]});
    }
    for (let i=1; i<=30; i++) {
      const job = equities.accept('AAA','其他会话 '+i);
      equities.finish({...job,status:'failed'});
    }
  } finally { equities.close(); }
  let modelCalls = 0, dataCalls = 0;
  api = await start(dir, undefined, {
    config:()=>({fmpKey:'',secUserAgent:'',timeoutMs:1000,maxRetries:0,dailyLimit:200,outputDirectory:dir}),
    request:async()=>{modelCalls++; return {content:'{}'};},
    fetch:async()=>{dataCalls++; throw Error('unexpected supplier request');},
  });
  vite = await createServer({ root:fileURLToPath(new URL('../', import.meta.url)), logLevel:'error',
    server:{host:'127.0.0.1',port:0,proxy:{'/api':{target:api.base,changeOrigin:true,headers:{origin:'http://127.0.0.1:4173'}}}} });
  await vite.listen();
  browser = await chromium.launch({channel:'chrome',headless:true});
  const page = await browser.newPage({viewport:{width:1440,height:950}});
  page.setDefaultTimeout(4500);
  const requests=[], errors=[];
  page.on('request',req=>{ if(req.url().includes('/api/state'))requests.push(new URL(req.url()).searchParams.get('view')); });
  page.on('pageerror',e=>errors.push(e.message));
  const click = (name) => page.getByRole('button',{name,exact:true}).click();
  const manage = (title) => page.locator('.history-row').filter({hasText:title}).getByRole('button',{name:'管理会话'}).click();
  await page.goto('http://127.0.0.1:'+vite.httpServer.address().port+'/?mode=live');
  await page.getByRole('button',{name:/研究条目30/}).first().waitFor();
  assert.ok(requests.length && requests.every(v=>v==='summary'));
  const before=requests.length;
  await page.waitForTimeout(2200);
  assert.equal(requests.length,before,'idle pages must stop polling');
  await click('加载更多会话');
  await page.getByText('研究条目0',{exact:true}).waitFor();
  const list = page.locator('.session-browser:visible');
  const top = await list.evaluate(el => { el.scrollTop = 200; return el.scrollTop; });
  assert.ok(top > 0);
  const rename = await post(api.base, '/api/sessions/'+oldest, {action:'rename',title:'已更新的条目0'});
  assert.equal(rename.status,200);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.getByText('已更新的条目0',{exact:true}).waitFor();
  assert.equal(await list.locator('.history-row').count(),31);
  assert.equal(await list.evaluate(el=>el.scrollTop),top);
  const search=page.getByLabel('搜索会话');
  await search.fill('原始问题51');
  await page.getByText('已更新的条目0',{exact:true}).waitFor({state:'hidden'});
  await page.getByText('研究条目30',{exact:true}).click();
  await click('加载更早的对话');
  await page.getByText('原始问题30',{exact:true}).waitFor();
  const refreshed = page.waitForResponse(r => r.url().includes('/api/state?view=session'));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await refreshed;
  await page.waitForFunction(() => document.querySelectorAll('.turn').length === 22);
  await page.getByText('原始问题30',{exact:true}).waitFor();
  await search.fill('');
  await manage('研究条目30');
  await click('重命名');
  await page.getByLabel('会话标题').fill('重新命名的研究');
  await click('保存标题');
  await manage('重新命名的研究');
  await click('收藏');
  await click('已收藏');
  await page.getByText('重新命名的研究',{exact:true}).waitFor();
  await manage('重新命名的研究');
  await click('移入回收站');
  await click('回收站');
  await click('恢复会话 重新命名的研究');
  await click('全部');
  await page.getByText('重新命名的研究',{exact:true}).waitFor();
  await page.setViewportSize({width:390,height:844});
  await click('打开研究会话');
  await page.getByRole('dialog').getByText('重新命名的研究',{exact:true}).click();
  await page.getByText('原始问题51',{exact:true}).waitFor();
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
  assert.deepEqual(errors,[]);
  console.log('PASS history: idle, lazy detail, pages, search, rename, favorite, restore, mobile');

  await page.setViewportSize({width:1440,height:950});
  await page.goto('http://127.0.0.1:'+vite.httpServer.address().port+'/?mode=live&domain=us-equity');
  const sessions = page.locator('.eq-session');
  await sessions.first().waitFor();
  const evidence = page.getByLabel('美股研究证据', { exact: true });
  const marketTable = page.locator('.eq-main .eq-market-table');
  await marketTable.waitFor();
  const originalWidth = (await marketTable.boundingBox()).width;
  await click('收起证据与口径');
  await evidence.waitFor({ state: 'hidden' });
  assert.ok((await marketTable.boundingBox()).width > originalWidth);
  assert.equal(await sessions.count(),30);
  await click('加载更多会话');
  await page.getByText('AAA · 较早的对话 1',{exact:true}).click();
  await page.getByText('较早的对话 22',{exact:true}).waitFor();
  assert.equal(await page.locator('.eq-turn').count(),20);
  await click('加载更早的对话');
  await page.getByText('较早的对话 1',{exact:true}).waitFor();
  assert.equal(await page.locator('.eq-turn').count(),22);
  await page.locator('.eq-turn').first().getByRole('button',{name:/company_snapshot/}).click();
  await page.getByText(original,{exact:true}).waitFor();
  await click('收起证据与口径');
  await evidence.waitFor({ state: 'hidden' });
  await click('展开证据与口径');
  await evidence.getByText(original,{exact:true}).waitFor();
  await click('关闭证据');
  assert.equal(modelCalls,0);
  await page.getByLabel('美股研究问题').fill('请解释 '+original);
  await click('继续追问');
  await page.locator('.eq-turn .eq-answer').nth(22).getByText(original,{exact:false}).waitFor();
  assert.equal(await sessions.count(),31);
  assert.equal(await page.locator('.eq-turn').count(),23);
  assert.equal(await page.locator('.eq-question').first().innerText(),'较早的对话 1');
  assert.equal(modelCalls,1);
  assert.equal(dataCalls,0);
  await page.setViewportSize({width:390,height:844});
  await click('展开证据与口径');
  await page.getByRole('dialog', { name: '美股研究证据' }).waitFor();
  await page.keyboard.press('Escape');
  await evidence.waitFor({ state: 'hidden' });
  await click('展开研究会话');
  await page.getByText('AAA · 其他会话 30',{exact:true}).click();
  await page.getByText('其他会话 30',{exact:true}).waitFor();
  assert.equal(await page.locator('.eq-turn').count(),1);
  assert.equal(await page.getByText('较早的对话 1',{exact:true}).count(),0);
  await click('新建研究');
  const question = page.getByLabel('美股研究问题');
  const target = page.locator('.eq-research-target');
  const submit = page.getByRole('button',{name:'开始研究 →'});
  assert.equal(await page.locator('.eq-composer input').count(),0);
  await question.fill('分析一下甲骨文的长期趋势');
  assert.equal(await target.locator('strong').innerText(),'ORCL');
  await question.fill('对比微软和苹果的收入');
  assert.ok(await submit.isDisabled());
  await target.getByRole('button',{name:'MSFT'}).click();
  assert.equal(await target.locator('strong').innerText(),'MSFT');
  await click('取消指定公司');
  assert.equal(await question.inputValue(),'对比微软和苹果的收入');
  await target.getByRole('button',{name:'MSFT'}).click();
  await question.fill('甲骨文的营收怎么样？');
  assert.equal(await target.locator('strong').innerText(),'ORCL');
  await question.fill('分析一下长期趋势');
  assert.ok(await submit.isDisabled());
  await question.fill('分析一下 Offline fixture 的长期趋势');
  assert.equal(await target.locator('strong').innerText(),'AAA');
  const researchRequest = page.waitForRequest(req => new URL(req.url()).pathname === '/api/equity/research');
  await submit.click();
  assert.deepEqual((await researchRequest).postDataJSON(), {symbol:'AAA',question:'分析一下 Offline fixture 的长期趋势'});
  await page.getByText('分析一下 Offline fixture 的长期趋势',{exact:true}).waitFor();
  assert.equal(dataCalls,0);
  assert.deepEqual(errors,[]);
  console.log('PASS equity history: session pages, older turns, evidence, follow-up, mobile selection');
} finally { await browser?.close(); await vite?.close(); await api?.close(); await rm(dir,{recursive:true,force:true}); }
