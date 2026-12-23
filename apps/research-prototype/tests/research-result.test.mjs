import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

test('conclusions link to the same numbered evidence as the source list, without inventing legacy links', async (t) => {
  const vite = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    configFile: false,
    esbuild: { jsx: 'automatic' },
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());
  const { ResearchResult } = await vite.ssrLoadModule('/src/ResearchResult.jsx');
  const run = {
    task: { status: 'partial', budget: { models: 2, tools: 1, http: 0, elapsedMs: 50 } },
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
  const legacy = render(undefined);
  assert.match(legacy, /引用仅对应整篇回答/);
  assert.doesNotMatch(legacy, /class="citation"/);
});
