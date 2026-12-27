import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { importMaterials } from '../../web-server/src/research-files.js';
import { runResearch } from '../src/research/runtime.js';
import { verifyClaims } from '../src/research/verification.js';

// G2-quarter replay. Use live calculation IDs with the recorded CSV, question and claims.
const input = 'A列为季度，B列是订阅收入（万元）。计算2026Q3的B列同比和季度环比，给出各自的基期和百分比，并解释两者的方向。';
const csv = '季度,订阅收入（万元）\n2025Q3,100\n2025Q4,125\n2026Q1,120\n2026Q2,150\n2026Q3,132\n';
const yoy = '2026Q3订阅收入为132万元，同比基期为上年同期100万元，同比增长32%。';
const qoq = '2026Q3订阅收入为132万元，季度环比基期为上一季度150万元，环比下降12%。';
const explanation = '同比和环比方向相反并不矛盾：本期132万元高于上年同期100万元，因此同比增长；但低于上一季度150万元，因此环比下降，差异来自两个比较基期不同。';
const withQuarters = [
  '2026Q3的订阅收入为132万元；同比基期为2025Q3的100万元，同比增长32%。',
  '2026Q3的订阅收入为132万元；季度环比基期为2026Q2的150万元，环比下降12%。',
  '同比与环比的方向相反：本期132万元高于上年同期100万元，因此同比为正；但本期132万元低于上一季度150万元，因此环比为负。',
];

async function replay(explicitQuarters = false) {
  const outputDirectory = await mkdtemp(join(tmpdir(), 'ls-direction-'));
  try {
    const texts = await importMaterials(
      [],
      [{ name: '云舶订阅收入_虚构.csv', data: Buffer.from(csv).toString('base64') }],
      new AbortController().signal,
    );
    return await runResearch({
      input,
      texts,
      outputDirectory,
      limits: { maxToolCalls: 2, maxModelRequests: 3 },
      request: async ({ messages }) => {
        const ids = messages.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content).records[0].id);
        if (ids.length < 2) {
          const metric = ids.length ? 'qoq' : 'yoy';
          const sourceId = JSON.parse(messages.find((m) => m.role === 'user')!.content).sources[0].id;
          const args = { sourceId, column: 'B', metric, ...(explicitQuarters ? { timeColumn: 'A' } : {}) };
          return { content: '', toolCalls: [{ name: 'calculate_metrics', id: metric, arguments: args }] };
        }
        const claims = (explicitQuarters ? withQuarters : [yoy, qoq, explanation]).map((text, i) => ({
          text,
          evidenceIds: i === 2 ? ids : [ids[i]],
        }));
        return { content: JSON.stringify({ claims, gaps: [] }) };
      },
    });
  } finally {
    await rm(outputDirectory, { recursive: true, force: true });
  }
}

test('the reported decline from 150 to 132 proves the signed quarter-over-quarter result', async () => {
  const result = await replay();
  const receipt = result.evidence.find((e) => e.calculation?.args.metric === 'qoq')!;
  assert.deepEqual(JSON.parse(receipt.text).rows, [
    { metric: 'qoq', baseRow: 5, currentRow: 6, base: '150', current: '132', unit: '%', value: '-12' },
  ]);
  assert.deepEqual(result.task.assessment?.gaps, []);
  assert.equal(result.task.status, 'completed');
  assert.equal(result.claims?.[1]?.text, qoq);
});

test('reported quarters must match the cited time cells, never licensing amounts or wrong dates', async () => {
  const result = await replay(true);
  assert.deepEqual(result.claims?.map((c) => c.text), withQuarters);
  assert.deepEqual(result.task.assessment?.gaps, []);
  assert.equal(result.task.status, 'completed');
  for (const [from, to] of [
    ['2025Q3', '2026Q2'],
    ['2025Q3', '2026Q3'],
    ['2026Q2', '2026Q1'],
    ['2026Q2', '2025Q2'],
    ['2026Q2', '2026Q3'],
    ['100万元', '101万元'],
    ['132万元', '133万元'],
    ['下降12%', '增长12%'],
    ['下降12%', '下降13%'],
    ['同比为正', '同比为负'],
    ['环比为负', '环比为正'],
    ['下降12%', '下降12%，费用2万元'],
    ['增长32%', '增长32%，费用2025万元'],
    ['增长32%', '增长32%，费用3万元'],
    ['增长32%', '增长32%，费用32万元'],
  ] as const) {
    const claims = result.claims!.map((c) => ({ ...c, text: c.text.replace(from, to) }));
    const audit = verifyClaims({ ...result, claims }, new Set(result.citedEvidenceIds));
    assert.ok(audit.gaps.length, to);
  }
  const wrongAxis = structuredClone(result);
  for (const e of wrongAxis.evidence) {
    if (e.calculation?.name === 'calculate_metrics') e.calculation.args.timeColumn = 'B';
  }
  assert.ok(verifyClaims(wrongAxis, new Set(wrongAxis.citedEvidenceIds)).gaps.length);
});

test('a signed percentage cannot stand in for an amount or justify the opposite direction', async () => {
  const result = await replay();
  function check(from: string, to: string) {
    const claims = result.claims!.map((c) => ({ ...c, text: c.text.replace(from, to) }));
    return verifyClaims({ ...result, claims }, new Set(result.citedEvidenceIds)).gaps.join('');
  }
  for (const text of ['-12%', '下降 12.00％']) assert.equal(check('下降12%', text), '');
  for (const text of ['增长12%', '12%', '下降+12%', '增长-12%', '未下降12%', '下降至12%', '下降13%'])
    assert.match(check('下降12%', text), /qoq/, text);
  assert.match(check('增长32%', '下降32%'), /yoy/);
  for (const [from, to] of [
    ['150万元', '151万元'],
    ['132万元', '133万元'],
    ['下降12%', '下降12%，另计12万元'],
    ['下降12%', '下降12万元'],
  ] as const)
    assert.match(check(from, to), /无法从所引结果核对的数字/, to);
});
