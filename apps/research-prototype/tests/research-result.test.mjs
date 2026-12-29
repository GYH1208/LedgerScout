import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import { researchCitations } from '../src/research-analysis.mjs';

test('only cited, available evidence contributes to claim coverage and reuse counts', () => {
  const run = {
    task: { progress: { read: 3, total: 3 } },
    sources: [{ id: 'a', title: '材料', hash: 'A' }, { id: 'b', title: '材料', hash: 'B' }],
    evidence: [
      { id: 'one', sourceId: 'a' },
      { id: 'two', sourceId: 'b' },
      { id: 'other', sourceId: 'b' },
    ],
    citedEvidenceIds: ['two', 'not-found', 'one'],
    claims: [
      { text: '甲', evidenceIds: ['two', 'two', 'one'] },
      { text: '乙', evidenceIds: ['two'] },
      { text: '丙', evidenceIds: ['other', 'not-found'] },
    ],
  };
  const { claims, cited, labels } = researchCitations(run);
  assert.deepEqual(claims.map(c => c.refs.map(ref => ref.number)), [[2, 1], [2], []]);
  assert.deepEqual(cited.map(ref => ref.uses), [1, 2]);
  assert.deepEqual(cited.map(ref => ref.title), ['材料（同名第 1 份）', '材料（同名第 2 份）']);
  assert.notEqual(cited[0].sourceKey, cited[1].sourceKey);
  assert.deepEqual(labels, ['已读 3/3 个原文片段', '部分引用（2/3 条结论）']);
  const missing = researchCitations({ ...run, citedEvidenceIds: ['not-found'] });
  assert.deepEqual(missing.labels, ['已读 3/3 个原文片段', '无有效引用']);
  assert.equal(missing.cited.length, 0);
  const stale = researchCitations({
    ...run,
    evidence: [
      { id: 'one', sourceId: 'a', sourceHash: 'old' },
      { id: 'two', sourceId: 'b', calculation: { inputs: [{ id: 'b', hash: 'B' }, { id: 'a', hash: 'old' }] } },
    ],
  });
  assert.equal(stale.linked, 0);
  assert.equal(stale.cited.length, 0);
});

test('conclusions link to the same numbered evidence as the source list, without inventing legacy links', async (t) => {
  const vite = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    configFile: false,
    esbuild: { jsx: 'automatic' },
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());
  const { ResearchResult } = await vite.ssrLoadModule('/src/ResearchResult.jsx');
  const run = {
    task: {
      status: 'partial',
      budget: { models: 2, tools: 1, http: 0, elapsedMs: 50 },
      progress: { read: 2, total: 2 },
      assessment: { resolved: true, sufficient: true, checks: [] },
    },
    answer: '乙报价\n\n无法核实',
    citedEvidenceIds: ['e_b', 'e_a'],
    evidence: [
      { id: 'e_a', sourceId: 'src_1', locator: { start: 1 } },
      { id: 'e_b', sourceId: 'src_1', locator: { start: 2 } },
    ],
    sources: [{ id: 'src_1', title: '报价表', kind: 'txt', revision: 1 }],
    warnings: [],
    tokenUsage: { totalTokens: 55 },
  };
  const render = (claims) => renderToStaticMarkup(createElement(ResearchResult, { run: { ...run, claims } }));
  const markup = render([
    { text: '乙报价', evidenceIds: ['e_b', 'e_a'] },
    { text: '无法核实', evidenceIds: [] },
  ]);
  assert.match(markup, /乙报价<button[^>]+查看引用 2，报价表，段落2[^>]*>\[2\]<\/button><button[^>]*>\[1\]/);
  assert.match(markup, /\[2\] 报价表 · 段落2/);
  assert.match(markup, /无法核实<small[^>]*>（缺少有效引用）/);
  assert.match(markup, /已读 2\/2 个原文片段[\s\S]*部分引用（1\/2 条结论）/);
  assert.doesNotMatch(markup, /引用依据齐全|问题已解决/);
  const matrix = markup.match(/<table[\s\S]*?<\/table>/)?.[0];
  assert.ok(matrix);
  assert.equal(matrix.match(/<th scope="col">报价表/g)?.length, 1);
  assert.match(matrix, /引用 \[2\][\s\S]*引用 \[1\][\s\S]*无法核实[\s\S]*未关联/);
  assert.doesNotMatch(matrix, /支持|反驳|反对/);
  const full = render([{ text: '甲', evidenceIds: ['e_a'] }, { text: '乙', evidenceIds: ['e_b'] }]);
  assert.match(full, /逐条引用（2\/2 条结论）/);
  const legacy = render(undefined);
  assert.match(legacy, /已读 2\/2 个原文片段[\s\S]*整篇引用[\s\S]*引用仅对应整篇回答/);
  assert.doesNotMatch(legacy, /class="citation"|<table|引用依据齐全|问题已解决/);
  assert.doesNotMatch(render([{ text: '无法核实', evidenceIds: [] }]), /<table|逐条引用/);
  const combined = renderToStaticMarkup(createElement(ResearchResult, { run: {
    ...run,
    claims: [{ text: '冲突', evidenceIds: ['e_a'] }],
    sources: [{ id: 'src_1', title: '甲', hash: 'a' }, { id: 'src_2', title: '乙', hash: 'b' }],
    evidence: [{
      ...run.evidence[0],
      calculation: { name: 'find_contradictions', inputs: [{ id: 'src_1', hash: 'a' }, { id: 'src_2', hash: 'b' }] },
    }],
  } }));
  const joint = combined.match(/<table[\s\S]*?<\/table>/)?.[0];
  assert.match(joint, /甲、乙[\s\S]*联合分析/);
  assert.equal(joint.match(/<button/g)?.length, 1);
  assert.doesNotMatch(joint, /支持|反驳|反对/);
});
