import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

test('confirmed comparisons retain each original and only check-ins move the current schedule', async (t) => {
  const vite = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    configFile: false,
    esbuild: { jsx: 'automatic' },
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());
  const { ObservationReview } = await vite.ssrLoadModule('/src/ObservationReview.jsx');
  const makeVersion = (version) => ({
    version,
    jobId: 'job' + version,
    confirmedAt: '2026-01-0' + version + 'T00:00:00Z',
    view: '跟踪续费',
    signal: {
      subject: '客户', basis: '原合同', period: '季度',
      supports: '续费', weakens: '取消', ifMissing: '暂缓',
    },
    horizonMonths: 12,
    nextCheck: '2099-01-01',
    gaps: ['等待合同', '等待票据'],
  });
  const jobs = ['甲方原文', '乙方原文'].map((quote, i) => ({
    id: 'job' + (i + 1),
    explore: {
      brief: { focus: '跟踪续费', rationale: '核对实际结算', alternative: '可能是赠额' },
      context: [{ passageId: 'p_1', quote }],
    },
  }));
  const checks = [
    { version: 1, checkedAt: '2026-01-01T05:00:00Z', nextCheck: '2099-02-01', resolvedGaps: ['等待合同'] },
    { version: 2, checkedAt: '2026-01-02T05:00:00Z', nextCheck: '2099-03-01', resolvedGaps: ['等待票据'] },
  ];
  const render = (versions, records = jobs, history = checks) =>
    renderToStaticMarkup(createElement(ObservationReview, {
      createdAt: '2025-12-31T07:00:00Z', versions, jobs: records, checks: history,
    }));
  const v1 = makeVersion(1), v2 = makeVersion(2);
  const unchanged = render([v1, { ...v2, gaps: [...v2.gaps].reverse() }]);
  assert.match(unchanged, /已记录的字段没有变化/);
  assert.doesNotMatch(unchanged, /data-field=/);
  assert.match(unchanged, /v1 原文 · 1 条引文.*甲方原文.*v2 原文 · 1 条引文.*乙方原文/);
  assert.match(unchanged, /确认判断 v1.*维持 v1 原判.*等待合同.*确认判断 v2.*维持 v2 原判.*等待票据.*下次检查.*2099-03-01/);
  assert.match(unchanged, /最近检查.*维持 v2 原判/);
  assert.match(unchanged, /1 项未解缺口/);
  const changed = render([v1, { ...v2, view: '核查退费', signal: { ...v2.signal, weakens: '退款' } }]);
  assert.deepEqual([...changed.matchAll(/data-field="([^"]+)"/g)].map((match) => match[1]), ['view', 'weakens']);
  assert.match(changed, /确认时改写/);
  const withoutRecords = render([v1, v2], [], checks.slice(0, 1));
  assert.match(withoutRecords, /v2 尚未登记检查/);
  assert.match(withoutRecords, /v1 原文 · 未找到研究记录.*v2 原文 · 未找到研究记录/);
  assert.doesNotMatch(withoutRecords, /维持 v2 原判|最近检查/);
  const event = {
    mode: 'verify', expectedVersion: 1, createdAt: '2026-01-01T03:00:00Z', status: 'completed',
    explore: {
      stage: 'done',
      brief: { contra: ['c'], alternative: '可能免单' },
      roles: { challenge: { findings: [{ id: 'c', refs: [{ passageId: 'p_1', quote: '费用已免' }] }] } },
    },
  };
  const timeline = render([v1, v2], [
    { ...event, id: 'stopped', status: 'failed' },
    { ...event, id: 'conflict', status: 'partial', expectedVersion: 2, createdAt: '2026-01-02T04:00:00Z',
      explore: { stage: 'done', comparison: { direction: 'insufficient', conflictPeriod: 'previous' } } },
    { ...event, id: 'weakens', createdAt: '2026-01-01T09:00:00Z',
      explore: { stage: 'done', comparison: { direction: 'weakens', reason: '实际结算减少' } } },
    { ...event, id: 'objection' },
  ]);
  assert.match(timeline, /保存观察.*确认判断 v1.*第 1 轮复核 v1.*发起于.*反方解释 · 可能免单.*费用已免.*维持 v1 原判/);
  assert.match(timeline, /维持 v1 原判.*新证据削弱原判断.*确认判断 v2.*上期结算记录有冲突.*维持 v2 原判/);
  assert.doesNotMatch(timeline, /第 4 轮/);
  assert.equal(render([], [], []), '');
});
