import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { post, start } from '../../../packages/web-server/test/support.ts';

const dir = await mkdtemp(join(tmpdir(), 'ledgerscout-memory-db-'));
const screens = await mkdtemp(join(tmpdir(), 'ledgerscout-memory-ui-'));
let browser, vite, api, page;
const errors = [];
const external = [];
try {
  const unexpected = async () => {
    external.push('supplier');
    throw Error('unexpected supplier call');
  };
  api = await start(dir, undefined, { request: unexpected, fetch: unexpected });
  const observations = '/api/equity/discovery/observations';
  const question = '以后请优先用表格展示现金流。';
  const created = await post(api.base, observations, { question });
  assert.equal(created.status, 201);
  const state = async () => await (await fetch(api.base + '/api/memory')).json();
  const pending = (await state()).items[0];
  assert.equal(pending.status, 'pending');
  vite = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    logLevel: 'error',
    server: {
      host: '127.0.0.1',
      port: 0,
      proxy: { '/api': { target: api.base, changeOrigin: true, headers: { origin: 'http://127.0.0.1:4173' } } },
    },
  });
  await vite.listen();
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  page = await browser.newPage({ viewport: { width: 1400, height: 940 } });
  page.setDefaultTimeout(6000);
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('request', (r) => {
    const u = new URL(r.url());
    if (u.protocol.startsWith('http') && u.hostname !== '127.0.0.1') external.push(u.hostname);
    if (r.method() === 'POST' && !['/api/memory', '/api/memory/recall'].includes(u.pathname))
      external.push(u.pathname);
  });
  const url = 'http://127.0.0.1:' + vite.httpServer.address().port + '/?mode=live';
  const button = (name, within = page) => within.getByRole('button', { name, exact: true });
  const click = (name, within) => button(name, within).click();
  const panel = page.getByRole('dialog', { name: '研究记忆', exact: true });
  const row = (text) => panel.locator('article[data-memory-id]').filter({ hasText: text });
  async function capture(name) {
    const fits = await panel.evaluate(
      (el) =>
        el.scrollWidth <= el.clientWidth + 1 &&
        el.getBoundingClientRect().width <= innerWidth + 1 &&
        el.getBoundingClientRect().height <= innerHeight + 1,
    );
    assert.ok(fits, name + ' dialog does not fit');
    await page.screenshot({ path: join(screens, name + '.png') });
  }
  async function save(name, within = page) {
    const [response] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith('/api/memory') && r.request().method() === 'POST'),
      click(name, within),
    ]);
    assert.ok(response.ok(), name + ' ' + (await response.text()));
    return response.json();
  }
  await page.goto(url);
  await click('研究记忆');
  await click('待确认', panel);
  await row('表格').waitFor();
  await save('确认记忆', row('表格'));
  await click('我的记忆', panel);
  await click('查看详情', row('表格'));
  await save('置顶', row('表格'));
  await button('取消置顶', row('表格')).waitFor();
  await click('添加记忆', panel);
  const add = page.getByRole('dialog', { name: '添加记忆', exact: true });
  await add.waitFor();
  for (const key of ['Tab', 'Shift+Tab']) {
    for (let i = 0; i < 12; i++) {
      await page.keyboard.press(key);
      assert.equal(await add.evaluate((el) => el.contains(document.activeElement)), true);
    }
  }
  await page.keyboard.press('Escape');
  await add.waitFor({ state: 'hidden' });
  assert.ok(await button('添加记忆', panel).evaluate((el) => el === document.activeElement));
  await click('添加记忆', panel);
  const view = '英伟达的自由现金流可能改善';
  await page.getByLabel('记忆类型', { exact: true }).selectOption('judgment');
  await page.getByLabel('记忆内容', { exact: true }).fill(view);
  await page.getByLabel('标签', { exact: true }).fill('NVDA，算力，自由现金流');
  await save('保存记忆');
  await row(view).waitFor();
  await panel.getByLabel('搜索记忆').fill('算力');
  assert.equal(await panel.locator('article[data-memory-id]').count(), 1);
  await click('查看详情', row(view));
  await click('编辑', row(view));
  const updated = view + '，需核对资本支出';
  await page.getByLabel('记忆内容', { exact: true }).fill(updated);
  await save('保存记忆');
  await row(updated).waitFor();
  await panel.getByLabel('搜索记忆').fill('');
  await capture('library');
  await click('关联预览', panel);
  await panel.getByLabel('研究问题', { exact: true }).fill('NVIDIA FCF');
  await click('预览关联', panel);
  await panel.getByText(updated, { exact: true }).waitFor();
  await capture('recall');
  await panel.getByLabel('研究问题', { exact: true }).fill('营收'.repeat(2000));
  const [preview] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith('/api/memory/recall') && r.request().method() === 'POST'),
    click('预览关联', panel),
  ]);
  assert.equal(preview.status(), 200);
  await click('主题关系', panel);
  await panel.locator('.mem-branches button').first().click();
  await row(updated).waitFor();
  await capture('topics');
  await click('判断复盘', panel);
  await click('记录复盘', row(updated));
  await page.getByRole('radio', { name: '削弱', exact: true }).check();
  const note = '新增资本开支高于预期';
  await page.getByLabel('复盘备注', { exact: true }).fill(note);
  await save('保存复盘');
  await panel.getByText('削弱 1', { exact: true }).waitFor();
  await capture('review');
  await click('时间线', panel);
  await panel.getByText(note, { exact: false }).first().waitFor();
  await click('设置', panel);
  for (const name of ['使用研究记忆', '自动建议记忆']) {
    const toggle = panel.getByRole('switch', { name, exact: true });
    await toggle.click();
    await panel.locator('[role=switch][aria-checked=false]').first().waitFor();
    assert.equal(await toggle.getAttribute('aria-checked'), 'false');
    await toggle.click();
    await panel.locator('[role=switch][aria-checked=false]').first().waitFor({ state: 'hidden' });
  }
  await click('关闭研究记忆', panel);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(url + '&domain=us-equity&tab=discover');
  await click('展开观察历史');
  await click('研究记忆');
  await row(updated).waitFor();
  await capture('mobile');
  await click('主题关系', panel);
  await row(updated).waitFor();
  await capture('mobile-topics');
  await click('我的记忆', panel);
  await click('查看详情', row('表格'));
  await save('停用此来源', row('表格'));
  assert.deepEqual((await state()).blocked, [{ domain: pending.source.domain, id: pending.source.id }]);
  await click('查看详情', row(updated));
  await click('删除', row(updated));
  await save('确认删除');
  await row(updated).waitFor({ state: 'hidden' });
  const stored = await state();
  assert.equal(stored.items.length, 1);
  assert.equal(stored.items[0].pinned, true);
  assert.deepEqual(external, []);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ passed: true, screens }));
} catch (error) {
  console.error({ screens, external, errors });
  if (page && !page.isClosed()) {
    await page.screenshot({ path: join(screens, 'failure.png') }).catch(() => {});
    console.error((await page.locator('body').innerText()).slice(-900));
  }
  throw error;
} finally {
  await browser?.close();
  await vite?.close();
  await api?.close();
  await rm(dir, { recursive: true, force: true });
}
