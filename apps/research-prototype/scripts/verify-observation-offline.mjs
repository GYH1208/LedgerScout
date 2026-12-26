import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer as createVite } from 'vite';
import { parseConfig } from '../../../packages/chain-data/src/index.ts';
import { buildDocument } from '../../../packages/equity-data/src/documents.ts';
import { newDiscoveryJob } from '../../../packages/web-server/src/discovery-runtime.ts';
import { DiscoveryStore } from '../../../packages/web-server/src/discovery-store.ts';
import { EquityStore } from '../../../packages/web-server/src/equity-store.ts';
import { createWebServer } from '../../../packages/web-server/src/server.ts';
import { frame } from '../../../packages/web-server/test/observation-support.ts';
import {
  observationCases,
  offlineObservationModel,
} from '../../../packages/web-server/test/fixtures/observations.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const dir = await mkdtemp(join(tmpdir(), 'ledgerscout-observation-db-'));
const screenshots = await mkdtemp(join(tmpdir(), 'ledgerscout-observation-browser-'));
const desktop = { width: 1440, height: 1024 },
  mobile = { width: 390, height: 844 };
const question = '一个人可以同时指挥好几个 AI';
const interruptedQuestion = '刚保存的拆解能恢复吗？';
const fixture = (id) => observationCases.find((c) => c.id === id);
const paid = fixture('testing-paid'),
  idle = fixture('testing-idle'),
  restated = fixture('quarter-restated');
const checkQuery = '团队 采购 合同';
const wikiText = '本期允许使用赠额，不另收费。';
const models = [],
  wiki = [],
  writes = [],
  errors = [];
let failFrame = false,
  holdSynthesis = false,
  api,
  base,
  browser,
  page,
  vite,
  origin;

async function rejectExternal() {
  errors.push('Unexpected external request');
  throw Error('External requests are disabled for this replay');
}

async function model(request) {
  const { role } = JSON.parse(request.messages[1].content);
  models.push(role);
  if (role === 'frame') {
    const content = JSON.stringify(failFrame ? {} : frame);
    failFrame = false;
    return { content };
  }
  if (holdSynthesis && role === 'synthesis') {
    holdSynthesis = false;
    request.signal.throwIfAborted();
    await once(request.signal, 'abort');
    throw Error('CANCELLED');
  }
  return offlineObservationModel(request);
}

async function wikiFetch(input) {
  const url = new URL(input);
  if (url.origin + url.pathname !== 'https://zh.wikipedia.org/w/api.php') return rejectExternal();
  if (url.searchParams.get('srsearch') === checkQuery) {
    wiki.push('query');
    return Response.json({
      query: { search: [{ pageid: 42, title: '采购公告', snippet: '摘要声称已经实际付费。' }] },
    });
  }
  if (url.searchParams.get('pageids') === '42') {
    wiki.push('article');
    return Response.json({ query: { pages: { 42: { pageid: 42, extract: wikiText } } } });
  }
  return rejectExternal();
}

async function start(configured) {
  const config = () => ({
    key: configured ? 'offline-observation-model' : '',
    model: 'deepseek-flash',
    chain: parseConfig({}),
    outputDirectory: dir,
  });
  api = createWebServer({
    config,
    run: rejectExternal,
    runResearch: rejectExternal,
    search: { key: () => '', fetch: wikiFetch },
    equity: {
      config: () => ({
        fmpKey: '',
        secUserAgent: '',
        maxRetries: 0,
        dailyLimit: 200,
        timeoutMs: 1000,
        outputDirectory: dir,
      }),
      modelConfig: config,
      request: configured ? model : undefined,
      fetch: rejectExternal,
    },
  });
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  assert.ok(await api.ready);
  base = 'http://127.0.0.1:' + api.address().port;
}

async function stop() {
  if (!api) return;
  api.closeAllConnections();
  await new Promise((r) => api.close(r));
  await api.shutdown;
  api = null;
}

async function seedCompany() {
  const store = new DiscoveryStore(dir),
    equity = new EquityStore(dir);
  const symbol = 'TEST',
    cik = '0000001234',
    fetchedAt = '2026-12-25T08:30:00.000Z';
  try {
    store.setUniverse(
      [{ symbol, cik, name: '测试服务商', themes: ['workflow'], verification: 'verified', sources: [] }],
      store.universe().version,
    );
    await equity.saveCompany({
      security: {
        symbol,
        cik,
        name: '测试服务商',
        exchange: 'NASDAQ',
        currency: 'USD',
        country: 'US',
        kind: 'common-stock',
      },
      financials: { annual: [], quarterly: [], warnings: [] },
      metrics: {},
      filings: [],
      sourceRefs: [],
      warnings: [],
      fetchedAt,
    });
    await store.saveDocument(
      buildDocument({
        id: 'd_browser',
        symbol,
        cik,
        sourceKind: 'sec',
        url: 'https://example.org/report',
        title: '测试服务披露',
        html: '<p>' + paid.requiredQuote + '</p>',
        publishedAt: '2026-12-23',
        fetchedAt,
      }),
    );
    // Simulate a restart after the brief checkpoint, before final status was persisted.
    const observation = store.observations.create(interruptedQuestion);
    const job = newDiscoveryJob('explore', {
      question: observation.question,
      universeVersion: store.universe().version,
      members: [],
      companies: [],
      explore: { mode: 'frame', observationId: observation.id, expectedVersion: 0, notes: [] },
    });
    job.counts.modelRequests = 1;
    job.tokenUsage.unknownRequests = 1;
    job.explore.stage = 'done';
    job.explore.outcome = 'draft';
    job.explore.brief = { ...frame, decision: 'hypothesis', pro: [], contra: [] };
    store.saveJob(job);
  } finally {
    store.close();
    equity.close();
  }
}

// Real loopback API and SQLite. Guard both browser traffic and Node fetch, even on a regression.
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin !== base && url.origin !== origin) return rejectExternal();
  return realFetch(input, init);
};
async function routeLocal(route) {
  const request = route.request(),
    url = new URL(request.url());
  if (url.origin !== origin) {
    errors.push('Browser attempted to leave the offline app: ' + url.origin);
    return route.abort();
  }
  if (!url.pathname.startsWith('/api/')) return route.continue();
  const method = request.method();
  if (method === 'POST') writes.push({ path: url.pathname, body: request.postDataJSON() });
  const response = await fetch(base + url.pathname + url.search, {
    method,
    headers: { ...request.headers(), host: new URL(base).host, origin: 'http://127.0.0.1:4173' },
    body: request.postData() ?? undefined,
    redirect: 'error',
  });
  const body = await response.text();
  if (!response.ok) errors.push([url.pathname, response.status, body.slice(0, 160)]);
  await route.fulfill({ status: response.status, contentType: 'application/json', body });
}

const button = (name) => page.getByRole('button', { name, exact: true });
const label = (name) => page.getByLabel(name, { exact: true });
const heading = (name) => page.getByRole('heading', { name, exact: true });
const historyRow = (text) =>
  page.getByRole('navigation', { name: '观察历史' }).getByRole('button').filter({ hasText: text });
const brief = (text) => page.locator('.ob-brief .ob-label').filter({ hasText: text }).waitFor();
const go = () => page.goto(origin + '/?mode=live&domain=us-equity&tab=discover');
async function restart(seed = false, configured = true) {
  await page.goto('about:blank');
  await stop();
  if (seed) await seedCompany();
  await start(configured);
  await go();
}
async function capture(name) {
  assert.ok(
    await page.evaluate(
      () =>
        document.documentElement.scrollWidth <= window.innerWidth &&
        [...document.querySelectorAll('.eq-main,.ob-workspace,.ob-evidence')].every(
          (el) => el.scrollWidth <= el.clientWidth + 1,
        ),
    ),
    name + ' has horizontal overflow',
  );
  await page.screenshot({ path: join(screenshots, name + '.png') });
}

async function verify(notes) {
  await button('用材料验证').click();
  for (const [i, note] of notes.entries()) {
    if (i) await button('添加第二份材料').click();
    await label(`材料 ${i + 1} 标题`).fill(note.title);
    await label(`材料 ${i + 1} 正文`).fill(note.text);
  }
  await label('检索关键词').fill('未授权外发');
  assert.equal(await label('允许本轮联网检索').isChecked(), false);
  await button('开始验证').click();
  await page.locator('.ob-materials').waitFor({ state: 'hidden' });
  const payload = writes.at(-1).body;
  assert.deepEqual(payload.notes, notes);
  assert.equal('web' in payload, false);
  assert.equal('symbols' in payload, false);
}

async function evidence(trigger, quote, name) {
  await trigger.focus();
  await page.keyboard.press('Enter');
  const panel = page.locator('aside[aria-label="观察证据原文"]');
  const mark = panel.locator('mark');
  await mark.waitFor();
  assert.equal(await mark.textContent(), quote);
  if (name) {
    if (page.viewportSize().width === desktop.width) await trigger.scrollIntoViewIfNeeded();
    await capture(name);
  }
  await button('关闭观察证据').click();
  await panel.waitFor({ state: 'hidden' });
}

async function confirm(view, version) {
  const count = models.length;
  await button('编辑并确认').click();
  await page.getByRole('textbox', { name: '我的判断' }).fill(view);
  await page.getByRole('combobox', { name: '观察周期' }).selectOption('24');
  await button('确认保存').click();
  await page
    .locator('.ob-saved')
    .getByText('我的判断 · 已确认 v' + version, { exact: true })
    .waitFor();
  assert.equal(await page.locator('.ob-saved h2').innerText(), view);
  assert.equal(models.length, count);
}

async function saveAndFrame() {
  await go();
  await label('我的观察').fill(question);
  assert.ok(await button('先拆解').isDisabled());
  assert.ok(await button('只记下来').isEnabled());
  await capture('start-desktop');
  await page.setViewportSize(mobile);
  for (const control of [label('我的观察'), button('先拆解'), button('只记下来')]) {
    const box = await control.boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= mobile.width && box.y + box.height <= mobile.height);
  }
  await capture('start-mobile');
  await button('只记下来').click();
  await page.getByText(/已保存至本机/).waitFor();
  assert.deepEqual(
    writes.map((w) => w.body),
    [{ question }],
  );
  assert.deepEqual(models, []);
  await restart();
  await button('展开观察历史').click();
  await historyRow(question).click();
  await page.getByText(/已保存至本机/).waitFor();
  assert.equal(await label('我的观察').inputValue(), question);
  await button('先拆解').click();
  await brief('待验证假设');
  assert.deepEqual(models, ['frame']);
  assert.deepEqual(
    writes.map((w) => w.body),
    [{ question }, { mode: 'frame', expectedVersion: 0 }],
  );
  assert.equal(await page.locator('.ob-brief h2').innerText(), frame.focus);
  await capture('hypothesis-mobile');
  await page.setViewportSize(desktop);
  await button('用材料验证').click();
  await button('买方建议 · ' + frame.suggestedQueries.buyer).click();
  assert.equal(await label('检索关键词').inputValue(), frame.suggestedQueries.buyer);
  const grant = label('允许本轮联网检索');
  assert.equal(await grant.isChecked(), false);
  await grant.check();
  await label('检索关键词').fill(checkQuery);
  assert.equal(await grant.isChecked(), false);
  assert.deepEqual(wiki, []);
  await grant.check();
  await button('开始验证').click();
  await brief('暂缓');
  assert.deepEqual(wiki, ['query', 'article']);
  await evidence(button('反方原文 1'), wikiText);
}

async function compareReceipts() {
  await button('新建观察').click();
  await label('我的观察').fill(paid.question);
  const begin = models.length;
  await verify(paid.notes);
  await brief('优先调查');
  assert.deepEqual(models.slice(begin), ['industry', 'business', 'challenge', 'synthesis']);
  assert.equal(await page.getByRole('button', { name: /预填 .* 研究问题/ }).count(), 0);
  await evidence(button('支持原文 1'), paid.requiredQuote, 'paid-desktop');
  await page.getByText('三方分析与原文', { exact: true }).click();
  const objection = page.locator('.ob-role .ob-citation').filter({ hasText: paid.notes[0].text });
  await page.setViewportSize(mobile);
  await evidence(objection, paid.notes[0].text, 'counterevidence-mobile');
  await page.setViewportSize(desktop);
  const first = '先追踪测试服务商能否在同一套餐持续收费。';
  const second = '重列后先核实实际收款，暂缓判断。';
  await confirm(first, 1);
  await verify([...paid.notes].reverse());
  await heading('没有新增证据').waitFor();
  assert.equal(models.length, begin + 4);

  // Stop inside synthesis, after all three independent roles have been saved.
  const start = models.length;
  holdSynthesis = true;
  await verify(idle.notes);
  await page.getByText('观察研究 · 综合取舍', { exact: true }).waitFor();
  await button('取消本轮').click();
  await button('显式恢复此任务').waitFor();
  assert.match(await page.locator('.ob-outcome [role="alert"]').innerText(), /已取消.*保留/);
  assert.deepEqual(models.slice(start), ['industry', 'business', 'challenge', 'synthesis']);
  await restart();
  await historyRow(paid.question).click();
  await button('显式恢复此任务').click();
  await brief('暂缓');
  assert.deepEqual(models.slice(start + 4), ['synthesis']);
  const comparison = page.locator('.ob-disclosure').filter({ hasText: '对照判断与原文' });
  await comparison.locator('summary').click();
  await evidence(
    comparison.locator('.ob-citation').filter({ hasText: paid.requiredQuote }),
    paid.requiredQuote,
  );
  await evidence(
    comparison.locator('.ob-citation').filter({ hasText: idle.requiredQuote }),
    idle.requiredQuote,
    'review-desktop',
  );
  await button('拒绝建议').click();
  await page.getByText(/已拒绝建议/).waitFor();
  assert.equal(await page.locator('.ob-saved h2').innerText(), first);
  assert.equal(models.length, start + 5);

  await verify(restated.notes);
  await page.locator('.ob-result > .ob-label').filter({ hasText: '同期间重列' }).waitFor();
  await brief('暂缓');
  await confirm(second, 2);
  await historyRow(question).click();
  await heading(question).waitFor();
  await historyRow(paid.question).click();
  await heading(second).waitFor();
  await page.reload();
  await historyRow(paid.question).click();
  await heading(second).waitFor();
  await restart(true);
  await historyRow(paid.question).click();
  await heading(second).waitFor();
  const versions = page.locator('.ob-versions');
  await versions.locator('summary').click();
  assert.deepEqual(await versions.locator('.ob-prose').allTextContents(), [first, second]);
  await versions.scrollIntoViewIfNeeded();
  await capture('versions-desktop');
  await evidence(
    versions.locator('.ob-citation').filter({ hasText: paid.requiredQuote }),
    paid.requiredQuote,
  );
  await page.setViewportSize(mobile);
  await evidence(
    versions.locator('.ob-citation').filter({ hasText: restated.requiredQuote }),
    restated.requiredQuote,
    'review-mobile',
  );
  await page.setViewportSize(desktop);
  assert.equal(models.length, start + 9);
}

async function checkPrefill() {
  const original = '测试服务商的额外收入从哪里来？';
  await button('新建观察').click();
  await label('我的观察').fill(original);
  await button('用材料验证').click();
  await label('选择缓存 TEST').check();
  await button('开始验证').click();
  await brief('优先调查');
  await evidence(button('支持原文 1'), paid.requiredQuote);
  const summary = () => fetch(base + '/api/equity/state?view=summary').then((r) => r.json());
  const before = await summary(),
    count = models.length;
  await button('预填 TEST 研究问题').click();
  await label('美股研究问题').waitFor();
  assert.equal(await label('股票代码').inputValue(), 'TEST');
  assert.ok((await label('美股研究问题').inputValue()).includes(original));
  await capture('prefill-desktop');
  await button('回到原观察').click();
  await heading(original).waitFor();
  await button('将问题带到公司扫描').click();
  assert.equal(await page.getByRole('textbox', { name: /待验证的问题/ }).inputValue(), original);
  const after = await summary();
  assert.deepEqual(after.pool, before.pool);
  assert.equal(after.sessions.length, 0);
  assert.equal(after.busy, false);
  assert.equal(models.length, count);
}

async function checkFrameRecovery() {
  const start = models.length;
  // Remove a fixture from the temporary catalog. History and runs must still work.
  await rm(join(dir, 'discovery', 'documents', 'd_browser.json'));
  await restart(false, false);
  await page.getByText(/TEST 的本机缓存缺失/).waitFor();
  await historyRow(interruptedQuestion).click();
  await brief('待验证假设');
  assert.equal(await button('编辑并确认').count(), 0);
  await button('显式恢复此任务').click();
  await button('编辑并确认').waitFor();
  assert.equal(models.length, start);

  await restart();
  const original = '谁支付额外的测试费用？';
  const draft = '另一个未提交的问题';
  await button('新建观察').click();
  await label('我的观察').fill(original);
  failFrame = true;
  await button('先拆解').click();
  await button('显式恢复此任务').waitFor();
  const originalPath = writes.at(-1).path;
  assert.match(await page.locator('.ob-outcome [role="alert"]').innerText(), /拆解.*未通过校验/);
  await page.locator('.ob-result .ob-disclosure summary').click();
  await page.getByText(/错误代码.*INVALID_FRAME/).waitFor();

  await label('我的观察').fill(draft);
  assert.equal(await page.locator('.ob-result').count(), 0);
  assert.equal(await button('显式恢复此任务').count(), 0);
  await label('我的观察').fill(original);
  await button('显式恢复此任务').click();
  await brief('待验证假设');
  await heading(original).waitFor();
  const before = writes.length;
  await verify(paid.notes);
  await brief('优先调查');
  assert.deepEqual(writes.slice(before).map((w) => w.path), [originalPath]);
  assert.equal(await historyRow(draft).count(), 0);
  assert.deepEqual(models.slice(start), ['frame', 'frame', 'industry', 'business', 'challenge', 'synthesis']);
}

async function otherEntrances() {
  await page.goto(origin + '/?mode=live&domain=us-equity');
  await heading('市场与板块').waitFor();
  await page.getByRole('button', { name: /用本机财报或文字稿开展通用研究/ }).click();
  await label('研究类型').waitFor();
  assert.equal(await label('研究类型').inputValue(), 'research');
  await button('AI 应用发现').click();
  await label('我的观察').waitFor();
  await button('链上 ↗').click();
  await label('研究类型').waitFor();
  assert.equal(await label('研究类型').inputValue(), 'ethereum');
  assert.equal(new URL(page.url()).searchParams.has('tab'), false);
}

try {
  vite = await createVite({
    root,
    server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false },
    logLevel: 'error',
  });
  await vite.listen();
  origin = 'http://127.0.0.1:' + vite.httpServer.address().port;
  await start(false);
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  page = await browser.newPage({ viewport: desktop, serviceWorkers: 'block' });
  page.setDefaultTimeout(15000);
  page.on('pageerror', (e) => errors.push(e.message));
  await page.route('**/*', routeLocal);
  await saveAndFrame();
  await compareReceipts();
  await checkPrefill();
  await checkFrameRecovery();
  await otherEntrances();
  assert.deepEqual(wiki, ['query', 'article']);
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      passed: true,
      checks: [
        'no-key save, mobile and desktop, restart, one-request framing',
        'explicit Wiki consent and article-only evidence',
        'paid vs included terms, keyboard citations, unchanged material',
        'cancel before synthesis, restart, explicit resume',
        'interrupted brief and failed frame recovery, draft isolation, unavailable company cache',
        'reject, revise, compare versions and reopen historical evidence',
        'cached company prefill without starting research or editing the pool',
        'market, scan, general research and Ethereum entry points',
      ],
      screenshots,
    }),
  );
} catch (error) {
  console.error({ errors, models, wiki, screenshots });
  if (page && !page.isClosed()) {
    await page.screenshot({ path: join(screenshots, 'failure.png') }).catch(() => {});
    console.error((await page.locator('body').innerText()).slice(0, 2200));
  }
  throw error;
} finally {
  await browser?.close();
  await stop();
  await vite?.close();
  globalThis.fetch = realFetch;
  await rm(dir, { recursive: true, force: true });
}
