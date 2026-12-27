import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';
import { fileURLToPath } from 'node:url';
import * as discovery from '../src/discovery-api.js';
import * as equity from '../src/equity-api.js';
import * as research from '../src/research-analysis.mjs';

test('a direction warning requires a substantive change before acceptance', () => {
  const signal = {
    subject: '席位',
    basis: '明细',
    period: '下季',
    supports: '续约',
    weakens: '退款',
    ifMissing: '等',
  };
  const b = { claim: '原价续费', signal, signalWarning: '重新核对' };
  assert.equal(discovery.needsSignalEdit(b, ' 原价续费 ', { ...signal, ifMissing: '以后再查' }), true);
  assert.equal(discovery.needsSignalEdit(b, b.claim, { ...signal, weakens: '席位减少或已退款' }), false);
  assert.equal(discovery.needsSignalEdit({ ...b, signalWarning: undefined }, b.claim, signal), false);
});
test('financial filters show the actual period, missing values and distinctly labelled bases', () => {
  for (const k of ['revenue', 'netIncome', 'operatingCashFlow', 'capex', 'freeCashFlow']) {
    assert.match(equity.screenFields[k].label, /单季/);
    assert.match(equity.screenFields[k + 'Ttm'].label, /12 个月/);
  }
  assert.equal(equity.periodLabel('2026-07-01/2026-09-30'), '2026-07-01 至 2026-09-30');
  assert.equal(equity.periodLabel('unavailable'), '期间未取得');
  assert.equal(equity.periodLabel('2026-09-30'), '2026-09-30');
  assert.doesNotMatch(
    equity.metricReason('operatingCashFlowTtm: Four continuous coherent quarters unavailable.'),
    /operatingCashFlowTtm|unavailable/
  );
});
test('source display distinguishes web excerpt from fetched page and user input', () => {
  assert.equal(research.sourceLabel({ kind: 'user_text', web: {} }), '网页摘录');
  assert.equal(research.sourceLabel({ kind: 'user_text', web: {}, pageSnapshot: {} }), '网页正文');
  assert.equal(research.sourceLabel({ kind: 'user_text' }), '用户提供文本');
});

test('background-only passages can be reopened once, with stable numbers', async (t) => {
  const vite = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    configFile: false,
    esbuild: { jsx: 'automatic' },
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());
  const { jobReferences, baselineReferences } = await vite.ssrLoadModule('/src/ObservationBrief.jsx');
  const ref = { passageId: 'p1', quote: 'Group results', offset: 24 };
  assert.deepEqual(baselineReferences({ explore: { context: [ref, ref] } }), []);
  const roles = { industry: { findings: [{ id: 'one', refs: [ref] }] } };
  assert.deepEqual(baselineReferences({ explore: { roles, context: [ref] } }), []);
  assert.equal(baselineReferences({ explore: { roles } }).length, 1);
  assert.deepEqual(jobReferences({ explore: { context: [ref, ref] } }), [{ ...ref, number: 1 }]);
});
test('an old annual value must not be described as a single quarter', () => {
  assert.equal(equity.metricLabel('revenue', '2025-01-01/2025-12-31'), '收入');
  assert.equal(equity.metricLabel('revenue', '2026-07-01/2026-09-30'), '单季收入');
});
