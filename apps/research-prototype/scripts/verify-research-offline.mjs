import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer as createVite } from 'vite';
import { createWebServer } from '../../../packages/web-server/src/server.ts';
import { runResearch } from '../../../packages/agent-runtime/src/index.ts';
import { parseConfig } from '../../../packages/chain-data/src/index.ts';
import { textModel } from '../../../packages/agent-runtime/test/research-model.ts';
const root = fileURLToPath(new URL('../', import.meta.url)),
  dir = await mkdtemp(join(tmpdir(), 'ledger-research-browser-')),
  output = join(root, '../../.superpowers/sdd/2026-11-20-general-research-foundation/browser');
await mkdir(output, { recursive: true });
let api, base;
const errors = [];
let releasePlan;
const planReady = new Promise(resolve => { releasePlan = resolve; });
let releaseSearch;
const searchReady = new Promise(resolve => { releaseSearch = resolve; });
async function start() {
  api = createWebServer({
    search: { fetch: async url => {
      if (new URL(url).searchParams.get('pageids') === '123')
        return Response.json({query:{pages:{123:{pageid:123,extract:'已核验的网页正文'}}}});
      const keyword=new URL(url).searchParams.get('srsearch');
      assert.ok(['报价示例','正文示例'].includes(keyword));
      if(keyword==='报价示例') await searchReady;
      return Response.json({ query: { search: [{ pageid: 123, title: '示例来源', snippet: '甲方案10元。' }] } });
    } },
    config: () => ({
      key: 'offline-model-key',
      model: 'deepseek-flash',
      outputDirectory: dir,
      chain: parseConfig({}),
    }),
    runResearch: (options) =>
      runResearch({
        ...options,
        request: async (r) => {
          if (JSON.parse(r.messages.find((m) => m.role === 'user').content).goal.includes('取消'))
            await new Promise((r) => setTimeout(r, 700));
          if (JSON.parse(r.messages.find(m => m.role==='user').content).web) {
            await planReady;
            const results=r.messages.filter(m=>m.role==='tool');
            if(!results.length)return {content:'',toolCalls:[{id:'search',name:'web_search',arguments:{}}]};
            if(results.length===1)return {content:'',toolCalls:[{id:'page',name:'read_webpage',arguments:{index:1}}]};
            const record=JSON.parse(results[1].content).records[0];
            return {content:JSON.stringify({claims:[{text:record.text,evidenceIds:[record.id]}],gaps:[]})};
          }
          if(JSON.parse(r.messages.find(m=>m.role==='user').content).goal.includes('核对质保矛盾')){
            const res=r.messages.filter(m=>m.role==='tool').at(-1);
            if(!res)return {content:'',toolCalls:[{name:'find_contradictions',id:'review',arguments:{fields:['质保']}}]};
            const row=JSON.parse(res.content).records[0];
            return {content:JSON.stringify({claims:[{text:'冲突',evidenceIds:[row.id]}],gaps:[]})};
          }
          const response = await textModel(r);
          if (!response.content || JSON.parse(r.messages.find(m=>m.role==='user').content).goal !== '比较甲乙价格')
            return response;
          const [first,second] = JSON.parse(response.content).evidenceIds;
          return { ...response, content:JSON.stringify({claims:[
            { text:'甲方案报价 10 元。', evidenceIds:[first] },
            { text:'乙方案报价 20 元。', evidenceIds:[second] },
            { text:'甲方案比乙方案便宜 10 元。', evidenceIds:[first,second] },
          ],gaps:[]}) };
        },
      }),
  });
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  assert.equal(await api.ready, true);
  base = `http://127.0.0.1:${api.address().port}`;
}
async function stop() {
  api.closeAllConnections();
  await new Promise((r) => api.close(r));
  await api.shutdown;
}
const vite = await createVite({
  root,
  server: { host: '127.0.0.1', port: 4317, strictPort: true },
  logLevel: 'error',
});
await vite.listen();
await start();
const browser = await chromium.launch({ channel: 'chrome', headless: true }),
  page = await browser.newPage({ viewport: { width: 1440, height: 1024 } });
page.setDefaultTimeout(10000);
page.on('pageerror', (e) => errors.push(e.message));
await page.route('**/api/**', async (route) => {
  try {
    const req = route.request(),
      url = new URL(req.url()),
      headers = { ...req.headers(), host: new URL(base).host, origin: 'http://127.0.0.1:4173' };
    const response = await fetch(base + url.pathname + url.search, {
      method: req.method(),
      headers,
      ...(req.postData() ? { body: req.postData() } : {}),
    });
    await route.fulfill({
      status: response.status,
      contentType: 'application/json',
      body: await response.text(),
    });
  } catch {
    await route.abort();
  }
});
try {
  await page.goto('http://127.0.0.1:4317/?mode=live');
  await page.getByLabel('研究类型').selectOption('research');
  const depth = page.getByLabel('研究深度',{exact:true});
  assert.equal(await depth.count(),1);
  assert.equal(await depth.inputValue(),'standard');
  await depth.selectOption('deep');
  assert.match(await page.locator('.research-depth').innerText(),/40.*50/);
  await page.getByLabel('研究问题', { exact: true }).fill('核验网页内容');
  await page.getByText('搜索网上资料', { exact:true }).click();
  await page.getByLabel('搜索关键词').fill('正文示例');
  const grant = page.getByRole('checkbox',{name:/允许本轮自动搜索/});
  assert.equal(await grant.count(),1);
  assert.equal(await grant.isChecked(),false);
  await grant.check();
  await page.getByRole('button',{name:'开始研究',exact:true}).click();
  try {
    const stages = await page.locator('.research-stages').innerText();
    assert.match(stages, /核对网页.*核对更正线索.*校验引用/);
  } finally {
    releasePlan();
  }
  await page.locator('.research-result').waitFor();
  assert.match(await page.locator('.research-result').innerText(),/已核验的网页正文/);
  assert.match(await page.locator('.research-result').innerText(),/深度研究/);
  await page.locator('.research-plan summary').click();
  assert.match(await page.locator('.research-plan').innerText(), /工具调用 2\/40.*模型请求 3\/50/);
  assert.equal(await depth.inputValue(),'standard');
  await page.getByRole('button',{name:'新建研究',exact:true}).click();
  await page.getByLabel('研究类型').selectOption('research');
  await page.getByLabel('研究问题',{exact:true}).fill('比较甲乙价格');
  await page.getByText('搜索网上资料',{exact:true}).click();
  await page.getByLabel('搜索关键词').fill('报价示例');
  assert.equal(await grant.isChecked(),false);
  await page.getByRole('button',{name:'联网搜索',exact:true}).click();
  await page.getByRole('button',{name:'取消搜索'}).waitFor();
  const blocked = await page.getByRole('button',{name:'开始研究',exact:true}).isDisabled();
  releaseSearch();
  assert.ok(blocked,'research cannot start while an opt-in search is pending');
  await page.getByText('甲方案10元。',{exact:true}).waitFor();
  assert.equal(await page.getByLabel('材料1正文').inputValue(),'');
  await page.getByRole('button',{name:'加入材料',exact:true}).click();
  assert.match(await page.getByLabel('材料1正文').inputValue(),/curid=123/);
  await page.getByLabel('材料1标题').fill('材料1');
  await page.getByLabel('材料1正文').fill('甲方案10元。');
  await page.getByRole('button', { name: '添加材料' }).click();
  await page.getByLabel('材料2正文').fill('乙方案20元。');
  await page.getByRole('button', { name: '开始研究', exact: true }).click();
  await page.getByRole('heading', { name: '文本研究结果' }).waitFor();
  assert.equal(await page.getByText('研究完成', { exact: true }).count(), 1);
  const claims = page.locator('.research-result .live-answer-text p');
  assert.equal(await claims.count(), 3);
  assert.equal(await claims.last().getByRole('button').count(), 2);
  const firstResult = page.locator('.research-result').first();
  assert.match(await firstResult.locator('.research-assessment').innerText(), /已读 2\/2 个原文片段[\s\S]*逐条引用（3\/3 条结论）/);
  const matrix = firstResult.getByRole('table', { name: '结论与来源' });
  assert.deepEqual(await matrix.getByRole('columnheader').allTextContents(), ['结论', '材料1', '材料2']);
  assert.equal(await matrix.getByRole('rowheader').count(), 3);
  assert.equal(await matrix.getByText('未关联', { exact: true }).count(), 2);
  assert.equal(await matrix.getByRole('button').count(), 4);
  assert.doesNotMatch(await matrix.innerText(), /支持|反驳|反对/);
  const secondSource = matrix.getByRole('button', { name: '第 3 条结论，引用 [2]，材料2，段落1' });
  await secondSource.focus();
  await page.keyboard.press('Enter');
  await page.locator('.research-evidence-text').waitFor();
  assert.equal(await page.locator('.research-evidence-text').textContent(), '乙方案20元。');
  await page.keyboard.press('Escape');
  await page.locator('.research-evidence-text').waitFor({ state: 'hidden' });
  await firstResult.locator('.matrix-citation:focus').waitFor();
  assert.ok(await secondSource.evaluate((el) => document.activeElement === el));
  await claims.nth(1).getByRole('button',{name:/查看引用 2，材料2/}).click();
  await page.locator('.research-evidence-text').waitFor();
  assert.equal(await page.locator('.research-evidence-text').textContent(),'乙方案20元。');
  await page.getByRole('button', { name: '关闭证据' }).click();
  for (const [label, extension] of [['Markdown','.md'],['Word','.docx'],['HTML（可打印为 PDF）','.html']]) {
    const download = page.waitForEvent('download');
    await page.getByRole('button',{name:label,exact:true}).click();
    const file = await download;
    assert.ok(file.suggestedFilename().endsWith(extension));
    assert.equal(await file.failure(),null);
  }
  await page.getByRole('button', { name: /材料1 · 段落1/ }).click();
  await page.locator('.research-evidence-text').waitFor();
  assert.equal(await page.locator('.research-evidence-text').textContent(), '甲方案10元。');
  await page.getByText(/原始网址 .*curid=123/).waitFor();
  await firstResult.evaluate((el) => el.closest('.turn').scrollIntoView({ block: 'start' }));
  await page.screenshot({ path: join(output, 'research-desktop.png') });
  await page.getByRole('button', { name: '关闭证据' }).click();
  await page.reload();
  await page.getByRole('button', { name: /比较甲乙价格/ }).click();
  await page.getByRole('heading', { name: '文本研究结果' }).waitFor();
  await stop();
  await start();
  await page.reload();
  await page.getByRole('button', { name: /比较甲乙价格/ }).click();
  await claims.first().getByRole('button',{name:/查看引用 1，材料1/}).waitFor();
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    assert.ok(await matrix.evaluate((table) =>
      table.scrollWidth <= table.parentElement.clientWidth &&
      [...table.querySelectorAll('th, td')].every((cell) => cell.scrollWidth <= cell.clientWidth + 1)
    ), 'two-source matrix labels must fit each cell at ' + width + 'px');
  }
  await firstResult.locator('.research-assessment').evaluate((el) => el.scrollIntoView({ block: 'start' }));
  const targets = await firstResult.locator('.matrix-citation, .citation').evaluateAll((buttons) =>
    buttons.map((button) => [button.offsetWidth, button.offsetHeight]));
  assert.equal(targets.length, 8);
  assert.ok(targets.every(([width, height]) => width >= 44 && height >= 44));
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  await page.screenshot({ path: join(output, 'research-matrix-mobile.png') });
  await secondSource.click();
  await page.locator('.research-evidence-text').waitFor();
  assert.equal(await page.locator('.research-evidence-text').textContent(), '乙方案20元。');
  await page.getByRole('button', { name: '关闭真实证据' }).click();
  await page.setViewportSize({ width: 1440, height: 1024 });
  await page.getByLabel('继续提问').fill('沿用这些材料解释');
  await page.getByRole('button', { name: '继续研究', exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll('.research-result').length === 2);
  await page.setViewportSize({ width: 390, height: 844 });
  const followUp = page.locator('.research-result').last();
  assert.match(await followUp.innerText(), /已读 2\/2 个原文片段[\s\S]*整篇引用[\s\S]*未逐条关联结论/);
  assert.doesNotMatch(await followUp.innerText(), /引用依据齐全|问题已解决|逐条引用/);
  assert.equal(await followUp.locator('table, .citation').count(), 0);
  await followUp.evaluate((el) => el.closest('.turn').scrollIntoView({ block: 'start' }));
  await page.screenshot({ path: join(output, 'research-mobile.png') });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  await page.getByLabel('继续提问').fill('取消这轮研究');
  await page.getByRole('button', { name: '继续研究', exact: true }).click();
  await page.getByRole('button', { name: '取消查询', exact: true }).click();
  await page.getByText('研究已取消', { exact: true }).waitFor();
  await page.getByRole('button', { name: '恢复本轮研究', exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll('.research-result').length === 4);
  await page.setViewportSize({ width: 1440, height: 1024 });
  await page.getByRole('button', { name: '新建研究', exact: true }).click();
  await page.getByLabel('研究类型').selectOption('research');
  await page.getByLabel('研究问题', { exact: true }).fill('总结材料');
  await page.getByRole('button', { name: '开始研究', exact: true }).click();
  await page.getByText('需要补充材料', { exact: true }).waitFor();
  await page.getByLabel('材料1正文').fill('甲方案10元。');
  await page.getByLabel('继续提问').fill('材料已补充，请总结');
  await page.getByRole('button', { name: '继续研究', exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll('.research-result').length === 2);
  await page.getByText('研究完成', { exact: true }).waitFor();
  assert.deepEqual(errors, []);
  await page.getByRole('button', { name: '新建研究', exact: true }).click();
  await page.getByLabel('研究类型').selectOption('research');
  await page.getByLabel('选择本地文件').setInputFiles([
    { name: '甲方案.md', mimeType: 'text/markdown', buffer: Buffer.from('甲方案10元。') },
    { name: '乙方案.txt', mimeType: 'text/plain', buffer: Buffer.from('乙方案20元。') },
  ]);
  await page.getByLabel('研究问题', { exact: true }).fill('对比上传文件');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: join(output, 'upload-mobile.png') });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  await page.getByRole('button', { name: '开始研究', exact: true }).click();
  await page.getByRole('button', { name: /甲方案.md · 段落1/ }).click();
  await page.locator('.research-evidence-text').waitFor();
  assert.equal(await page.locator('.research-evidence-text').textContent(), '甲方案10元。');
  await page.getByRole('button',{name:'关闭真实证据'}).click();
  await page.setViewportSize({width:1440,height:1024});
  await page.getByRole('button',{name:'新建研究',exact:true}).click();
  await page.getByLabel('研究类型').selectOption('research');
  await page.getByLabel('研究问题',{exact:true}).fill('核对质保矛盾，列出双方原值');
  await page.getByLabel('材料1正文').fill('质保：24个月。');
  await page.getByRole('button',{name:'添加材料'}).click();
  await page.getByLabel('材料2正文').fill('质保：30个月。');
  await page.getByRole('button',{name:'开始研究',exact:true}).click();
  assert.match(await page.locator('.research-assessment').innerText(),/已读 0\/2 个原文片段[\s\S]*1 项分析结果[\s\S]*逐条引用[\s\S]*字段核对 · 冲突/);
  assert.equal(await matrix.getByRole('columnheader').count(), 2);
  assert.match(await matrix.innerText(), /材料1、材料2[\s\S]*联合分析/);
  assert.match(await page.locator('.research-result').innerText(),/24个月[\s\S]*30个月/);
  await page.setViewportSize({width:390,height:844});
  await page.getByRole('button',{name:/查看引用 1，材料1、材料2，矛盾核对/}).first().click();
  assert.match(await page.locator('.analysis-rows').innerText(),/24个月[\s\S]*30个月/);
  const rowWidths=await page.locator('.analysis-rows > div').evaluateAll(nodes=>nodes.map(n=>n.getBoundingClientRect().width));
  assert.equal(rowWidths.length,2);
  assert.ok(rowWidths.every(width=>width>=260));
  await page.screenshot({path:join(output,'review-mobile.png')});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),true);
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      passed: true,
      checks: [
        'cross-source evidence, field values, coverage and mobile review',
        'explicit research depth, budget and follow-up reset',
        'scoped automated web search and reset',
        'opt-in search and preview',
        'Markdown, Word and printable HTML downloads',
        'file uploads',
        'text comparison',
        'per-claim evidence and restored citations',
        'citation matrix, keyboard return, mobile targets and exact evidence',
        'whole-answer attribution separate from reading progress',
        'reload',
        'restart',
        'follow-up snapshot',
        'mobile',
        'cancel/resume',
        'provide missing materials in same session',
      ],
      screenshots: output,
    }),
  );
} finally {
  await browser.close();
  await stop();
  await vite.close();
  await rm(dir, { recursive: true, force: true });
}
