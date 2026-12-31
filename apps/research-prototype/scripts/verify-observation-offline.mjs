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
const singleQuestion = '这家测试服务商能持续获得额外付费吗？';
const quarterQuestion = '核对甲团队的季度实际付款';
const costQuestion = '分拣业务本季新增实收能覆盖对应支出吗？';
const claim = '同一团队下季还会为额外测试分钟付费。';
const fixture = (id) => observationCases.find((c) => c.id === id);
const paid = fixture('testing-paid'),
  idle = fixture('testing-idle'),
  restated = fixture('quarter-restated');
const checkQuery = '团队 采购 合同';
const wikiText = '本期允许使用赠额，不另收费。';
const materialDraft = {
  title: '试用客户 · 本季结算单（虚构）',
  text: '本季甲团队为额外测试分钟实际付款 100 元。合同规定下季度恢复原价。',
};
const models = [],
  wiki = [],
  writes = [],
  errors = [];
let failFrame = false,
  failBusiness = false,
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
  const { role, question, prior } = JSON.parse(request.messages[1].content);
  models.push(role);
  if (role === 'frame') {
    const content = JSON.stringify(failFrame ? {} : frame);
    failFrame = false;
    return { content };
  }
  if (failBusiness && role === 'business') {
    failBusiness = false;
    return { content: '{}' };
  }
  if (holdSynthesis && role === 'synthesis') {
    holdSynthesis = false;
    request.signal.throwIfAborted();
    await once(request.signal, 'abort');
    throw Error('CANCELLED');
  }
  if (role === 'single' && question === costQuestion) {
    const reply = JSON.parse((await offlineObservationModel(request)).content);
    reply.decision = 'investigate';
    reply.pro = [1, 2].map(sentence => ({
      attribution: 'customer', inference: '核对同批客户的结算与成本。', refs: [{ passageId: 'p_1', sentence }],
    }));
    return { content: JSON.stringify(reply) };
  }
  if (role === 'single' && question.startsWith(quarterQuestion)) {
    return { content: JSON.stringify({
      decision: 'investigate', focus: '先查下一次结算', alternative: '也可能是临时需求',
      rationale: '待查合同原件', gaps: [], contra: [],
      signal: {
        subject: '甲团队', basis: '同一合同和席位下的季度实际付款', period: '下季度',
        supports: '实际付款环比上升', weakens: '实际付款环比下降', ifMissing: '暂缓',
      },
      pro: [{ attribution: 'unknown', inference: '核对实付记录', refs: [{ passageId: 'p_1', sentence: 1 }] }],
    }) };
  }
  const result = await offlineObservationModel(request);
  if (role === 'single' && question === singleQuestion && !prior)
    return { ...result, content: JSON.stringify({ ...JSON.parse(result.content), claim }) };
  return result;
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
const strategy = (name) => page.getByRole('radio', { name, exact: true });
const webSettings = () => page.locator('.ob-web summary');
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

async function verify(notes, { deep = true, baseline } = {}) {
  await button('用材料验证').click();
  assert.ok(await strategy('单次验证').isChecked());
  if (deep) await strategy('三方深查').check();
  for (const [i, note] of notes.entries()) {
    if (i) await button('添加第二份材料').click();
    await label(`材料 ${i + 1} 标题`).fill(note.title);
    await label(`材料 ${i + 1} 正文`).fill(note.text);
  }
  if (baseline) {
    await page.getByText(/对照 v1 原文/).click();
    const prior = page.locator('.ob-baseline').filter({ hasText: baseline }).getByRole('radio');
    await prior.check();
    await button('用材料验证').click();
    await button('用材料验证').click();
    assert.equal(await prior.isChecked(), false);
    await prior.check();
  }
  await webSettings().click();
  await label('检索关键词').fill('未授权外发');
  assert.equal(await label('允许本轮联网检索').isChecked(), false);
  await button('开始验证').click();
  await page.locator('.ob-materials').waitFor({ state: 'hidden' });
  const payload = writes.at(-1).body;
  assert.deepEqual(payload.notes, notes);
  assert.equal(payload.strategy, deep ? 'roles' : 'single');
  if (baseline) {
    assert.deepEqual(Object.keys(payload.baseline).sort(), ['passageId', 'quote']);
    assert.equal(payload.baseline.quote, baseline);
  } else assert.equal('baseline' in payload, false);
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
  if (name === 'counterevidence-mobile') {
    await page.keyboard.press('Tab');
    const summary = panel.locator('summary');
    assert.equal(await summary.evaluate((el) => document.activeElement === el), true);
    await page.keyboard.press('Enter');
    await panel.locator('details[open] p').first().waitFor();
    await page.keyboard.press('Escape');
    await panel.waitFor({ state: 'hidden' });
    assert.equal(await trigger.evaluate((el) => document.activeElement === el), true);
  } else await button('关闭观察证据').click();
  await panel.waitFor({ state: 'hidden' });
}

async function confirm(view, version) {
  const count = models.length;
  await button('编辑并确认').click();
  assert.equal(await label('我的判断').evaluate((el) => document.activeElement === el), true);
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

async function leaveDraft(action, discard, expected = 'confirm') {
  const [type] = await Promise.all([
    page.waitForEvent('dialog').then(async (dialog) => {
      if (discard) await dialog.accept();
      else await dialog.dismiss();
      return dialog.type();
    }),
    action(),
  ]);
  assert.equal(type, expected);
}

async function addDraft() {
  await button('用材料验证').click();
  await label('材料 1 标题').fill(materialDraft.title);
  await label('材料 1 正文').fill(materialDraft.text);
  await webSettings().click();
  await label('检索关键词').fill('仅本轮授权');
  await label('允许本轮联网检索').check();
}

async function checkDraft() {
  if ((await button('用材料验证').getAttribute('aria-expanded')) === 'false')
    await button('用材料验证').click();
  assert.equal(await label('材料 1 标题').inputValue(), materialDraft.title);
  assert.equal(await label('材料 1 正文').inputValue(), materialDraft.text);
  assert.equal(await label('允许本轮联网检索').isChecked(), false);
  const storage = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
  assert.ok(!storage.includes(materialDraft.title) && !storage.includes(materialDraft.text));
}

async function saveAndFrame() {
  const grant = label('允许本轮联网检索');
  await go();
  await label('我的观察').fill(question);
  assert.ok(await button('先拆解').isDisabled());
  assert.ok(await button('只存原话').isEnabled());
  await capture('start-desktop');
  await page.setViewportSize(mobile);
  for (const control of [label('我的观察'), button('先拆解'), button('只存原话')]) {
    const box = await control.boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= mobile.width && box.y + box.height <= mobile.height);
  }
  await capture('start-mobile');
  await addDraft();
  await button('只存原话').click();
  await page.getByText(/已保存至本机/).waitFor();
  await page.locator('.ob-history-item').filter({ hasText: question }).waitFor({ state: 'attached' });
  assert.deepEqual(
    writes.map((w) => w.body),
    [{ question }],
  );
  assert.deepEqual(models, []);
  assert.deepEqual(wiki, []);
  await checkDraft();
  await capture('saved-draft-mobile');
  await leaveDraft(() => restart(), true, 'beforeunload');
  await button('展开观察历史').click();
  await historyRow(question).click();
  await page.getByText(/已保存至本机/).waitFor();
  assert.equal(await label('我的观察').inputValue(), question);
  await button('用材料验证').click();
  assert.equal(await label('材料 1 标题').inputValue(), '');
  assert.equal(await label('材料 1 正文').inputValue(), '');
  await button('用材料验证').click();
  await addDraft();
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
  await checkDraft();
  await label('材料 1 标题').clear();
  await label('材料 1 正文').clear();
  await strategy('三方深查').check();
  if (!(await grant.isVisible())) await webSettings().click();
  await button('买方建议 · ' + frame.suggestedQueries.buyer).click();
  assert.equal(await label('检索关键词').inputValue(), frame.suggestedQueries.buyer);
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

async function checkSingleRun() {
  const start = models.length;
  await button('新建观察').click();
  await label('我的观察').fill(singleQuestion);
  await button('用材料验证').click();
  await label('材料 1 正文').fill('仅属于草稿的正文');
  await webSettings().click();
  await label('检索关键词').fill('一次授权');
  await label('允许本轮联网检索').check();
  await button('用材料验证').click();
  await button('用材料验证').click();
  assert.equal(await label('材料 1 正文').inputValue(), '仅属于草稿的正文');
  assert.equal(await label('允许本轮联网检索').isChecked(), false);
  for (const trigger of [button('新建观察'), button('市场概览'), button('链上 ↗'), historyRow(question)])
    await leaveDraft(() => trigger.click(), false);
  assert.equal(await label('材料 1 正文').inputValue(), '仅属于草稿的正文');
  assert.equal(await label('我的观察').inputValue(), singleQuestion);
  await leaveDraft(() => historyRow(question).click(), true);
  await heading(question).waitFor();
  await button('用材料验证').click();
  assert.equal(await label('材料 1 正文').inputValue(), '');
  await button('新建观察').click();
  await label('我的观察').fill(singleQuestion);
  await verify(paid.notes, { deep: false });
  await brief('单次验证');
  assert.deepEqual(models.slice(start), ['single']);
  assert.equal(await page.getByText('三方分析与原文', { exact: true }).count(), 0);
  assert.equal(await page.locator('.ob-brief').getByText(claim, { exact: false }).count(), 1);
  await page.setViewportSize(mobile);
  // The assistant's free allowance does not refute the separate testing charge.
  assert.equal(await button('反方原文 1').count(), 0);
  const counter = page.locator('.ob-brief').getByText('本轮未找到直接反证', { exact: true });
  for (const control of [counter, page.locator('.ob-next h3'), page.locator('.ob-gap')]) {
    const box = await control.boundingBox();
    assert.ok(box && box.y > 0 && box.y + box.height <= mobile.height, 'counter and next check fit on mobile');
  }
  await capture('single-mobile');
  await button('编辑并确认').focus();
  await page.keyboard.press('Enter');
  assert.equal(await label('我的判断').inputValue(), claim);
  assert.equal(await label('我的判断').evaluate((el) => document.activeElement === el), true);
  await capture('editor-mobile');
  await button('取消编辑').click();
  await page.setViewportSize(desktop);

  const firstPayload = writes.at(-1).body;
  await verify(paid.notes, { deep: false });
  await button('重新验证').waitFor();
  assert.deepEqual(models.slice(start), ['single']);
  await button('重新验证').click();
  await page.locator('.ob-job-choice option').nth(1).waitFor({ state: 'attached' });
  await brief('单次验证');
  assert.deepEqual(writes.at(-1).body, { ...firstPayload, rerun: true });
  assert.deepEqual(models.slice(start), ['single', 'single']);
  await confirm(claim, 1);
  const path = writes.at(-1).path.replace(/\/decisions$/, '');
  const detail = () => fetch(base + path).then((r) => r.json());
  const original = (await detail()).versions;
  await verify([idle.notes[1]], { deep: false, baseline: paid.requiredQuote });
  await brief('暂缓');
  const comparison = page.locator('.ob-comparison');
  await evidence(comparison.locator('.ob-citation').filter({ hasText: paid.requiredQuote }), paid.requiredQuote);
  await evidence(comparison.locator('.ob-citation').filter({ hasText: idle.requiredQuote }), idle.requiredQuote);
  await button('拒绝建议').click();
  await page.getByText(/已拒绝建议/).waitFor();
  const nextCheck = new Date(Date.now() + 120 * 86400000).toISOString().slice(0, 10);
  const result = page.locator('.ob-check-result');
  assert.equal(await result.innerText(), 'v1 尚未登记检查');
  await button('登记检查').click();
  const form = page.getByRole('form', { name: '登记检查' });
  await form.getByLabel('下次检查日期').fill(nextCheck);
  await form.locator('summary').click();
  const gap = original[0].gaps[0];
  await form.getByRole('checkbox', { name: gap }).check();
  await button('确认登记').click();
  await result.filter({ hasText: /最近检查.*维持 v1 原判/ }).waitFor();
  assert.deepEqual(writes.at(-1), {
    path: path + '/checks',
    body: { expectedVersion: 1, nextCheck, resolvedGaps: [gap] },
  });
  await restart();
  await historyRow(singleQuestion).click();
  await page.locator('.ob-saved .ob-date').filter({ hasText: nextCheck }).waitFor();
  assert.ok((await historyRow(singleQuestion).innerText()).includes(nextCheck));
  assert.deepEqual((await detail()).versions, original);
  assert.equal((await detail()).checks.length, 1);
  await page.locator('.ob-checks > summary').click();
  await page.locator('.ob-checks').getByText(gap, { exact: true }).waitFor();
  assert.deepEqual(await page.locator('.ob-timeline > li:not(.ob-research-event) strong').allTextContents(), [
    '保存观察', '确认判断 v1', '维持 v1 原判', '下次检查',
  ]);
  assert.equal(await page.locator('.ob-scheduled time').getAttribute('datetime'), nextCheck);
  assert.match(await result.innerText(), /维持 v1 原判/);
  await capture('check-desktop');
  assert.deepEqual(models.slice(start), ['single', 'single', 'single']);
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
  const tick = await page.waitForResponse((r) => new URL(r.url()).pathname === '/api/equity/discovery/state');
  assert.equal(new URL(tick.url()).searchParams.get('view'), 'progress');
  const progress = await tick.json();
  assert.deepEqual(Object.keys(progress).sort(), ['activeJob', 'busy']);
  assert.equal(progress.activeJob.explore.stage, 'synthesis');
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
  await versions.locator(':scope > summary').click();
  const pair = versions.locator('[data-field="view"]');
  const changesOnly = versions.getByRole('checkbox', { name: '只看变化' });
  assert.equal(await changesOnly.isChecked(), true);
  assert.deepEqual(await pair.locator('.ob-prose').allTextContents(), [first, second]);
  assert.equal(await versions.locator('[data-changed=false]').count(), 0);
  const top = () => pair.locator('dd').evaluateAll((cells) => cells.map((c) => c.getBoundingClientRect().top));
  const [a, b] = await top();
  assert.equal(a, b);
  await changesOnly.uncheck();
  assert.equal(await versions.locator('[data-field="horizonMonths"][data-changed=false]').count(), 1);
  await changesOnly.check();
  const picker = versions.getByRole('combobox', { name: '对照版本 B' });
  await picker.selectOption('0');
  await versions.getByText('已选择同一版本').waitFor();
  await picker.selectOption('1');
  async function captureVersions(size) {
    await versions.evaluate((el) => {
      const main = el.closest('.eq-main');
      main.scrollBy({
        top: el.getBoundingClientRect().top - main.getBoundingClientRect().top - 10,
        behavior: 'instant',
      });
    });
    await capture('versions-' + size);
  }
  await captureVersions('desktop');
  await versions.getByText(/^v1 原文 · /).click();
  await evidence(
    versions.locator('.ob-citation').filter({ hasText: paid.requiredQuote }),
    paid.requiredQuote,
  );
  await page.setViewportSize(mobile);
  const [firstTop, secondTop] = await top();
  assert.ok(firstTop < secondTop);
  assert.deepEqual(await pair.locator('.ob-version-id').allTextContents(), ['v1', 'v2']);
  await captureVersions('mobile');
  await versions.getByText(/^v2 原文 · /).click();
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
  await strategy('三方深查').check();
  await label('选择缓存 TEST').check();
  await button('开始验证').click();
  await brief('优先调查');
  await evidence(button('支持原文 1'), paid.requiredQuote);
  const summary = () => fetch(base + '/api/equity/state?view=summary').then((r) => r.json());
  const before = await summary(),
    count = models.length;
  await button('预填 TEST 研究问题').click();
  await label('美股研究问题').waitFor();
  assert.equal(await page.locator('.eq-research-target strong').innerText(), 'TEST');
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
  await addDraft();
  failFrame = true;
  await button('先拆解').click();
  await button('显式恢复此任务').waitFor();
  const originalPath = writes.at(-1).path;
  assert.deepEqual(writes.at(-1).body, { mode: 'frame', expectedVersion: 0 });
  assert.match(await page.locator('.ob-outcome [role="alert"]').innerText(), /拆解.*未通过校验/);
  await page.locator('.ob-result .ob-disclosure summary').click();
  await page.getByText(/错误代码.*INVALID_FRAME/).waitFor();
  await checkDraft();
  await button('用材料验证').click();

  await label('我的观察').fill(draft);
  assert.equal(await page.locator('.ob-result').count(), 0);
  assert.equal(await button('显式恢复此任务').count(), 0);
  await label('我的观察').fill(original);
  await button('显式恢复此任务').click();
  await brief('待验证假设');
  await heading(original).waitFor();
  await checkDraft();

  // Disconnect before this verification reaches the API. Retry needs the text and fresh consent.
  await page.route(origin + originalPath, (route) => route.abort('connectionreset'), { times: 1 });
  await webSettings().click();
  await label('检索关键词').fill('断开后不再授权');
  await label('允许本轮联网检索').check();
  await button('开始验证').click();
  await page.locator('.discovery-app .eq-notice').waitFor();
  await checkDraft();
  await webSettings().click();
  await button('用材料验证').click();
  const before = writes.length;
  await verify(paid.notes);
  await brief('优先调查');
  assert.deepEqual(writes.slice(before).map((w) => w.path), [originalPath]);
  assert.equal(await historyRow(draft).count(), 0);
  assert.deepEqual(models.slice(start), ['frame', 'frame', 'industry', 'business', 'challenge', 'synthesis']);
}

async function checkBusinessRecovery() {
  const start = models.length;
  await button('新建观察').click();
  await label('我的观察').fill('如何核对新增测试分钟是否持续付费？');
  failBusiness = true;
  await verify(paid.notes);
  await heading('商业分析 · 失败').waitFor();
  await page.locator('.ob-outcome').getByText(/从「商业分析」继续.*无需重新粘贴/).waitFor();
  await button('用材料验证').click();
  assert.equal(await label('材料 1 标题').inputValue(), '');
  assert.equal(await label('材料 1 正文').inputValue(), '');
  await button('用材料验证').click();
  assert.equal(await button('编辑并确认').count(), 0);
  assert.deepEqual(models.slice(start), ['industry', 'business']);
  await button('显式恢复此任务').click();
  await brief('优先调查');
  assert.deepEqual(models.slice(start + 2), ['business', 'challenge', 'synthesis']);
  assert.match(writes.at(-1).path, /\/resume$/);
  assert.equal('notes' in writes.at(-1).body, false);
}

async function checkAmountCharts() {
  const first = '甲团队本合同席位不变，一季度实际付款80元。';
  const current = '甲团队本合同席位不变，二季度实际付款100元。';
  const start = models.length;
  await button('新建观察').click();
  await label('我的观察').fill(quarterQuestion + '变化');
  await verify([{ title: '一季度账单', text: first }], { deep: false });
  await confirm('对照同一合同的季度实付', 1);
  await verify([{ title: '二季度账单', text: current }], { deep: false, baseline: first });
  const bars = page.locator('.ob-payments');
  await bars.waitFor();
  assert.match(await bars.innerText(), /\+20 元.*\+25%/s);
  await evidence(bars.getByRole('button').first(), first);
  await evidence(bars.getByRole('button').last(), current);
  await bars.scrollIntoViewIfNeeded();
  await capture('quarterly-payments');
  await page.setViewportSize(mobile);
  await bars.scrollIntoViewIfNeeded();
  await capture('quarterly-mobile');
  await page.setViewportSize(desktop);

  const money = '本季分拣新增实收 84 万元，对应新增推理费用 53 万元、新增人工复核费用 38 万元。';
  const scope = '以上三项覆盖同一批客户，账款均已结清且没有退款。';
  await button('新建观察').click();
  await label('我的观察').fill(costQuestion);
  await verify([{ title: '同一批客户结算单', text: money + scope }], { deep: false });
  const panel = page.locator('.ob-costs');
  await panel.waitFor();
  await evidence(button('计算原文 1'), money);
  await evidence(button('计算原文 2'), scope);
  const saved = writes.length;
  const headline = panel.locator('figcaption');
  assert.match(await headline.innerText(), /原始记录.*缺口 7 万元/);
  await panel.locator('summary').click();
  await panel.scrollIntoViewIfNeeded();
  await capture('costs-desktop');
  const slider = panel.getByRole('slider');
  await slider.press('ArrowLeft');
  assert.match(await headline.innerText(), /假设试算.*缺口 6 万元/);
  await panel.getByRole('button', { name: /调至收支平衡/ }).click();
  assert.match(await headline.innerText(), /刚好覆盖/);
  assert.equal(await slider.inputValue(), '31');
  assert.match(await page.locator('.ob-calculation').innerText(), /−7 万元/);
  await page.setViewportSize({ width: 320, height: 740 });
  await panel.scrollIntoViewIfNeeded();
  await capture('costs-mobile');
  await panel.getByRole('button', { name: '恢复原值' }).click();
  assert.equal(await slider.inputValue(), '38');
  await panel.getByRole('combobox').selectOption('0');
  assert.equal(await slider.inputValue(), '53');
  await slider.press('Home');
  assert.match(await headline.innerText(), /结余 46 万元/);
  await panel.locator('summary').click();
  await headline.getByText(/原始记录.*缺口 7 万元/).waitFor();
  assert.equal(writes.length, saved);
  assert.deepEqual(models.slice(start), ['single', 'single', 'single']);
  await page.setViewportSize(desktop);
}

async function checkConflictingBills() {
  const first = '甲团队本合同席位不变，一季度实际付款80元。';
  const current = '甲团队本合同席位不变，二季度实际付款100元。';
  const conflict = current.replace('100', '60');
  await button('新建观察').click();
  await label('我的观察').fill(quarterQuestion);
  await verify([{ title: '一季度账单', text: first }], { deep: false });
  await confirm('核查付款是否继续', 1);
  await verify(
    [{ title: '二季度账单', text: current }, { title: '另一张二季度账单', text: conflict }],
    { deep: false, baseline: first },
  );
  const panel = page.locator('.ob-comparison');
  await panel.waitFor();
  assert.match(await panel.innerText(), /不同|冲突/);
  assert.equal(await panel.locator('.ob-payments').count(), 0);
  assert.match(await page.locator('.ob-brief').innerText(), /结算记录有冲突/);
  assert.doesNotMatch(await page.locator('.ob-brief').innerText(), /本轮未找到直接反证/);
  await evidence(button('冲突原文 1'), conflict);
  const quotes = panel.locator('.ob-citation');
  assert.equal(await quotes.count(), 3);
  for (const text of [first, current, conflict]) await evidence(quotes.filter({ hasText: text }), text);
  await panel.scrollIntoViewIfNeeded();
  await capture('conflicting-bills');
  const matrix = page.locator('.ob-relations');
  await matrix.locator('summary').click();
  await evidence(matrix.getByRole('row').filter({ hasText: '冲突记录' }).getByRole('button'), conflict);
  await page.setViewportSize(mobile);
  await matrix.scrollIntoViewIfNeeded();
  await capture('relations-mobile');
  await page.setViewportSize(desktop);
}

async function checkCommonEvidence() {
  const quote = '本季同一团队已实际付费，但包年内仍有大量闲置额度。';
  await button('新建观察').click();
  await label('我的观察').fill('额外测试分钟的付款能否持续？');
  await verify([{ title: '同一团队结算单', text: quote }]);
  await button('共同依据原文 1').waitFor();
  assert.equal(await button('支持原文 1').count(), 0);
  assert.equal(await button('反方原文 1').count(), 0);
  await evidence(button('共同依据原文 1'), quote);
  const relation = page.locator('.ob-relations');
  await relation.locator('summary').click();
  assert.equal(await relation.locator('tbody tr').count(), 1);
  assert.deepEqual(await relation.locator('td').allTextContents(), ['引用', '引用', '共同依据']);
  await evidence(relation.getByRole('button'), quote);
  await page.getByText('三方分析与原文', { exact: true }).click();
  await page.getByText(/为共同依据.*不同解读/).waitFor();
  assert.equal(await page.locator('.ob-role .ob-citation').filter({ hasText: quote }).count(), 2);

  await button('新建观察').click();
  await label('我的观察').fill('老客户续费是否意味着收入增加？');
  const renewal = '同一批客户已按年度合同续费并实际付费，单价与去年相同。';
  await verify([{ title: '合同', text: renewal }], { deep: false });
  await page.locator('.ob-next summary').click();
  const path = writes.at(-1).path.replace(/\/run$/, '');
  const { jobs } = await fetch(base + path).then((r) => r.json());
  const note = jobs[0].explore.brief.reviewNote;
  assert.ok(note);
  assert.equal(await page.locator('.ob-review-note').innerText(), '本机复核 ' + note);
}

async function checkObservationFilters() {
  const start = models.length, saved = writes.length;
  const history = page.getByRole('navigation', { name: '观察历史' });
  const filters = page.getByRole('group', { name: '筛选观察历史' });
  async function select(name) {
    const choice = filters.getByRole('button', { name, exact: true });
    await choice.click();
    assert.equal(await choice.getAttribute('aria-pressed'), 'true');
  }
  await select('有冲突');
  await historyRow(quarterQuestion).waitFor();
  assert.equal(await history.locator('.ob-history-item').count(), 1);
  await select('到期');
  await history.getByText('暂时没有到期的观察。').waitFor();
  await select('待核对');
  await historyRow(costQuestion).waitFor();
  await page.setViewportSize(mobile);
  await button('展开观察历史').click();
  await select('有冲突');
  await historyRow(quarterQuestion).waitFor();
  assert.equal(await historyRow(costQuestion).count(), 0);
  await capture('history-filter-mobile');
  await select('全部');
  await historyRow(costQuestion).waitFor();
  await page.keyboard.press('Escape');
  await page.setViewportSize(desktop);
  assert.equal(writes.length, saved);
  assert.equal(models.length, start);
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
  await checkSingleRun();
  await compareReceipts();
  await checkPrefill();
  await checkFrameRecovery();
  await checkBusinessRecovery();
  await checkAmountCharts();
  await checkCommonEvidence();
  await checkConflictingBills();
  await checkObservationFilters();
  await otherEntrances();
  assert.deepEqual(wiki, ['query', 'article']);
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      passed: true,
      checks: [
        'no-key save, mobile and desktop, restart, one-request framing',
        'unsent title and text survive save and framing in memory, revoke consent and guard discarding',
        'explicit Wiki consent and article-only evidence',
        'draft isolation, default single verification, duplicate reuse and explicit paid rerun',
        'mobile decision and editor, opt-in baseline linked to both jobs, local check-in after rejection',
        'paid vs included terms, keyboard citations, unchanged material',
        'progress without catalog reads, cancellation, restart and explicit resume',
        'interrupted brief and failed frame recovery, draft isolation, unavailable company cache',
        'failed business stage identified and resumed without re-running industry or pasting again',
        'one common citation with both original readings, local review note for unchanged renewal price',
        'quarterly payment chart, local cost trial and linked originals at desktop and mobile widths',
        'one row per unique quote across the two sides and a separate clickable settlement conflict',
        'conflicting bills keep both current quotes and the previous baseline independently readable',
        'due, pending and conflict filters across desktop and mobile without edits or new requests to suppliers',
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
