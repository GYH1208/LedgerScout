import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { WebStore } from '../../../packages/web-server/src/storage.ts';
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
  api = await start(dir);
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
} finally { await browser?.close(); await vite?.close(); await api?.close(); await rm(dir,{recursive:true,force:true}); }
