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
async function start() {
  api = createWebServer({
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
          return textModel(r);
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
  await page.getByLabel('材料1正文').fill('甲方案10元。');
  await page.getByRole('button', { name: '添加材料' }).click();
  await page.getByLabel('材料2正文').fill('乙方案20元。');
  await page.getByLabel('研究问题', { exact: true }).fill('比较甲乙价格');
  await page.getByRole('button', { name: '开始研究', exact: true }).click();
  await page.getByRole('heading', { name: '文本研究结果' }).waitFor();
  assert.equal(await page.getByText('研究完成', { exact: true }).count(), 1);
  await page.getByRole('button', { name: /材料1 · 段落1/ }).click();
  await page.locator('.research-evidence-text').waitFor();
  assert.equal(await page.locator('.research-evidence-text').textContent(), '甲方案10元。');
  await page.screenshot({ path: join(output, 'research-desktop.png') });
  await page.getByRole('button', { name: '关闭证据' }).click();
  await page.reload();
  await page.getByRole('button', { name: /比较甲乙价格/ }).click();
  await page.getByRole('heading', { name: '文本研究结果' }).waitFor();
  await stop();
  await start();
  await page.reload();
  await page.getByRole('button', { name: /比较甲乙价格/ }).click();
  await page.getByLabel('继续提问').fill('沿用这些材料解释');
  await page.getByRole('button', { name: '继续研究', exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll('.research-result').length === 2);
  await page.setViewportSize({ width: 390, height: 844 });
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
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      passed: true,
      checks: [
        'file uploads',
        'text comparison',
        'scoped evidence',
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
