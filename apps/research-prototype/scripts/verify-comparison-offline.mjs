import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { EquityStore } from '../../../packages/web-server/src/equity-store.ts';
import { start } from '../../../packages/web-server/test/support.ts';

// Synthetic SEC facts in a disposable database. Use the real local comparison endpoint.
function snapshot(symbol) {
  const filings = [];
  function facts(start, end, sales, profit, annual = false) {
    const accession = symbol + '-' + end, form = annual ? '10-K' : '10-Q', filed = '2026-04-25';
    filings.push({ accession, form, filed, reportDate: end, primaryDocument: 'test.htm',
      url: (end === '2025-12-31' ? 'https://www.sec.gov.invalid/' : 'https://www.sec.gov/') + accession });
    const point = (metric, value, tag) => ({ metric, value: value * 1e8, unit: 'USD', start, end, filed, accession, form,
      derivedFrom: ['us-gaap:' + tag + '|' + accession + '|' + start + '/' + end + '|USD'] });
    return [point('revenue', sales, end === '2024-03-31' ? 'SalesRevenueNet' : 'Revenues'),
      ...(profit == null ? [] : [point('netIncome', profit, 'NetIncomeLoss')])];
  }
  const quarterly = [
    facts('2024-01-01', '2024-03-31', 91, 5), facts('2024-04-01', '2024-06-30', 96, 8),
    facts('2024-07-01', '2024-09-30', 113, null), facts('2024-10-01', '2024-12-31', 115, -6),
    facts('2025-01-01', '2025-03-31', 95, 10), facts('2025-07-01', '2025-09-30', 98, 0),
    facts('2025-10-01', '2025-12-31', 100, 12), facts('2026-01-01', '2026-03-31', 100, 16),
  ].flat();
  const annual = [2023, 2024, 2025].flatMap(year => facts(year + '-01-01', year + '-12-31', 400,
    symbol === 'AAA' ? 4 * (year - 2015) : 20, true));
  return { security: { symbol, name: symbol, cik: '0000000001', exchange: 'NYSE', kind: 'common-stock',
    industry: 'Software', country: 'US', currency: 'USD' }, fetchedAt: '2026-04-30T15:00:00Z',
    financials: { version: 2, quarterly, annual, warnings: [] }, metrics: {}, sourceRefs: [], warnings: [], filings };
}

const dir = await mkdtemp(join(tmpdir(), 'ledger-comparison-'));
let browser, api, vite;
try {
  const db = new EquityStore(dir);
  try {
    db.setPool(['AAA', 'BBB', 'CCC']);
    await db.saveCompany(snapshot('AAA'));
    await db.saveCompany(snapshot('BBB'));
  } finally { db.close(); }
  const errors = [];
  const unexpected = async () => { errors.push('Unexpected model or supplier request'); throw Error(errors.at(-1)); };
  api = await start(dir, undefined, {
    config: () => ({ fmpKey: '', secUserAgent: '', timeoutMs: 1000, maxRetries: 0, dailyLimit: 200, outputDirectory: dir }),
    request: unexpected, fetch: unexpected,
  });
  vite = await createServer({ root: fileURLToPath(new URL('../', import.meta.url)), logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false, proxy: { '/api': {
      target: api.base, changeOrigin: true, headers: { origin: 'http://127.0.0.1:4173' },
    } } } });
  await vite.listen();
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 930 }, hasTouch: true, reducedMotion: 'reduce' });
  page.setDefaultTimeout(6000);
  page.on('pageerror', error => errors.push(error.message));
  const origin = 'http://127.0.0.1:' + vite.httpServer.address().port;
  await page.route('**/*', route => {
    const request = route.request();
    if (new URL(request.url()).origin === origin && request.method() === 'GET') return route.continue();
    errors.push(request.url());
    return route.abort();
  });
  await page.goto(origin + '/?mode=live&domain=us-equity&tab=compare');
  const history = page.locator('.eq-period-history'), chart = history.locator('.eq-trend');
  const radios = chart.getByRole('radio'), selected = chart.getByRole('radio', { checked: true });
  const field = page.getByLabel('历史指标'), detail = chart.locator('.eq-trend-detail');
  const sources = history.locator('.eq-period-sources:visible');
  const capture = async name => {
    if (!process.env.LEDGERSCOUT_QA_DIR) return;
    await history.evaluate(element => element.scrollIntoView({ block: 'start' }));
    await page.screenshot({ path: join(process.env.LEDGERSCOUT_QA_DIR, 'comparison-' + name + '.png') });
  };
  await selected.waitFor();
  const financials = page.locator('.eq-comparison > .eq-table-wrap table');
  assert.ok(await financials.evaluate(table => [...table.rows].every(row => {
    const left = getComputedStyle(row.cells[0]).paddingLeft;
    const right = getComputedStyle(row.cells[row.cells.length - 1]).paddingRight;
    return left === right && parseFloat(right) > 0;
  })), 'Financial comparison headers and values need equal space at both table edges');
  assert.equal(await radios.count(), 8);
  assert.equal(await radios.first().inputValue(), '2024-03-31');
  assert.equal(await selected.inputValue(), '2026-03-31');
  assert.equal(await chart.locator('.eq-trend-gap').count(), 1);
  await field.selectOption('netIncome');
  assert.equal(await chart.locator('.eq-trend-flat').count(), 1);
  assert.equal(await chart.locator('.eq-trend-bar').count(), 6);
  await radios.nth(3).check();
  assert.match(await detail.innerText(), /-6\.00 亿美元/);
  await capture('bars');
  await selected.press('ArrowLeft');
  assert.match(await detail.innerText(), /美元披露缺失或冲突/);
  await detail.getByRole('button', { name: /定位到表格/ }).click();
  assert.match(await history.locator('tr:focus').innerText(), /2024-09-30/);
  await radios.last().check();
  await field.selectOption('netMargin');
  assert.match(await detail.innerText(), /环比 \+4\.00 个百分点/);
  assert.equal(await chart.locator('.eq-trend-dot').count(), 6);
  assert.equal(await chart.locator('line').count(), 3);
  await capture('margin');
  await radios.first().check();
  assert.equal(await chart.locator('.eq-trend-dot').count(), 1);
  await radios.last().check();
  await detail.getByRole('button').click();
  assert.match(await history.locator('button:focus').innerText(), /收起来源/);
  assert.match(await sources.innerText(), /us-gaap:NetIncomeLoss\|AAA-2026-03-31/);
  assert.match(await sources.innerText(), /环比基期截至 2025-12-31/);
  assert.equal(await sources.getByRole('link').first().getAttribute('href'), 'https://www.sec.gov/AAA-2026-03-31');
  await sources.getByRole('button', { name: /返回趋势图/ }).click();
  assert.equal(await selected.evaluate(el => el === document.activeElement), true);
  await selected.press('ArrowLeft');
  await detail.getByRole('button').click();
  assert.equal(await sources.getByRole('link').count(), 0);
  await field.selectOption('capex');
  assert.equal(await chart.locator('.eq-trend-bar, .eq-trend-dot, .eq-trend-flat').count(), 0);
  assert.equal(await sources.count(), 0);
  await field.selectOption('netMargin');
  await page.getByLabel('财务期间').selectOption('annual');
  await history.getByText('年度净利率 · %').waitFor();
  assert.equal(await radios.count(), 3);
  assert.equal(await chart.locator('line').count(), 2);
  assert.match(await detail.innerText(), /同比 \+1\.00 个百分点/);
  assert.doesNotMatch(await detail.innerText(), /环比/);
  await page.getByLabel('基准公司').selectOption('BBB');
  await history.getByText('BBB · 报告期变化').waitFor();
  assert.match(await detail.innerText(), /5\.00%/);
  await page.getByLabel('基准公司').selectOption('CCC');
  await page.getByText(/CCC · 未取得有效公司快照/).waitFor();
  assert.equal(await history.count(), 0);
  await page.setViewportSize({ width: 375, height: 820 });
  await page.getByLabel('财务期间').selectOption('quarterly');
  await page.getByLabel('基准公司').selectOption('AAA');
  await history.getByText('单季净利率 · %').waitFor();
  await capture('mobile');
  await chart.locator('.eq-trend-hint').waitFor();
  assert.ok(await chart.locator('.eq-trend-scroll').evaluate(box => {
    const frame = box.getBoundingClientRect();
    return [...box.querySelectorAll('.eq-trend-value')].every(el => {
      const label = el.getBoundingClientRect();
      return label.right <= frame.left || label.left >= frame.right ||
        (label.left >= frame.left - 1 && label.right <= frame.right + 1);
    });
  }), 'a negative label must not be clipped at the edge of the visible periods');
  const area = await selected.boundingBox();
  assert.ok(area.width >= 44 && area.height >= 44 && area.x + area.width <= 375);
  await radios.nth(6).tap();
  assert.equal(await selected.inputValue(), '2025-12-31');
  await detail.getByRole('button').tap();
  await sources.waitFor();
  assert.match(await sources.innerText(), /AAA-2025-12-31/);
  for (const width of [375, 320]) {
    await page.setViewportSize({ width, height: 820 });
    for (const selector of ['.eq-main', '.eq-period-history .eq-table-wrap']) {
      assert.equal(await page.locator(selector).evaluate(el => el.scrollWidth > el.clientWidth), false, selector);
    }
  }
  assert.deepEqual(errors, []);
  console.log('PASS comparison: amounts, margins, gaps, SEC sources, switching, keyboard, mobile, no upstream calls');
} finally {
  await browser?.close();
  await vite?.close();
  await api?.close();
  await rm(dir, { recursive: true, force: true });
}
