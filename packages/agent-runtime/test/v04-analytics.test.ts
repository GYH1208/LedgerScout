import test from 'node:test';
import assert from 'node:assert/strict';
import { importMaterials } from '../../web-server/src/research-files.js';
import { createTextEvidence } from '../src/research/evidence.js';
import { analysisTools, replayAnalysis } from '../src/research/analysis.js';
import { validateMaterials } from '../src/research/store.js';

async function harness(input: string[], csv = false) {
  const data = createTextEvidence(
    's_test',
    csv
      ? await importMaterials(
          [],
          input.map((s, i) => ({ name: 'v' + i + '.csv', data: Buffer.from(s).toString('base64') })),
          new AbortController().signal,
        )
      : input.map((text, i) => ({ title: '记录' + i, text })),
    new Date(),
  );
  const ids = data.sources.map((s) => s.id);
  const task = { sessionId: 's_test', sourceIds: ids, resourceIds: [...ids] };
  const tools = analysisTools(task, data.sources, data.evidence);
  const execute = async (name: string, args: Record<string, unknown> = {}) => {
    const tool = tools.find((t) => t.name === name)!;
    const result: any = await tool.execute(args, 'test', new AbortController().signal);
    const row = result.records[0];
    assert.equal(replayAnalysis(data.sources, data.evidence, row.calculation), row.text);
    validateMaterials(data.sources, data.evidence, 's_test');
    return JSON.parse(row.text);
  };
  return { execute, data, task, ids };
}
test('rates use real cells, decimal precision, year offsets and defined denominators', async () => {
  const { execute } = await harness(['年,收入\n2022,100\n2023,120\n2024,144'], true);
  for (const [metric, expected] of [
    ['growth', '44'],
    ['yoy', '20'],
    ['cagr', '20'],
    ['share', '144'],
  ]) {
    const res = await execute('calculate_metrics', {
      column: 'B',
      metric,
      ...(metric === 'cagr' ? { periods: 2 } : {}),
    });
    assert.equal(res.rows[0].value, expected);
  }
  const invalid = await harness(['期,值\n1,0\n2,30'], true);
  await assert.rejects(invalid.execute('calculate_metrics', { column: 'B', metric: 'growth' }));
  await assert.rejects(execute('calculate_metrics', { column: 'B', metric: 'growth', base: 100 }));
});
test('a redundant base column preserves row selection while a distinct one compares columns', async () => {
  const { execute } = await harness(['年,金额,合计\n2021,200,400\n2022,90,250\n2023,45,300'], true);
  const run = async (metric: string, baseColumn: string, extra = {}) =>
    (await execute('calculate_metrics', { column: 'B', metric, baseColumn, ...extra })).rows[0].value;
  assert.equal(await run('share', 'B'), '22.5');
  assert.equal(await run('yoy', 'B'), '-50');
  assert.equal(await run('share', 'C'), '15');
  assert.equal(await run('share', 'B', { baseRow: 3 }), '50');
  await assert.rejects(run('growth', 'B', { baseRow: 4 }));
});
test('irregular intervals, grouped filters, unsupported documents and page boundaries are explicit', async () => {
  const { execute } = await harness(['年份,值\n2021,100\n2025,146.41'], true);
  assert.equal((await execute('calculate_metrics', { metric: 'cagr', column: 'B' })).rows[0].value, '10');
  const mixed = await harness(['销售额：1,200元。\n\n已签署。', '销售额：2,300元。']);
  assert.equal((await mixed.execute('compare_documents', { fields: ['销售额'] })).rows[0].value, '1,200元');
  const absent = await harness(['实际收入：12元。']);
  assert.equal((await absent.execute('find_contradictions', { fields: ['收入'] })).rows[0].verdict, '证据不足');
  const history = await harness(['2025年7月10日 交付。', '2025-04-01 上线。']);
  await assert.rejects(history.execute('extract_timeline', { sourceIds: ['src_foreign'] }));
  const pages = await harness([
    Array.from({ length: 34 }, (_, i) => '2025-04-10 会议' + i + '。').join('\n\n'),
  ]);
  const page = await pages.execute('extract_timeline'),
    next = await pages.execute('extract_timeline', { offset: page.nextOffset });
  assert.ok(page.nextOffset > 0);
  assert.equal(next.rows[0].event, '会议' + page.nextOffset);
});
test('comparison keys join independently of sort order, cannot cross grants or survive tampering', async () => {
  const { execute, data, task } = await harness(['品,量\n甲,2.3\n乙,1', '品,量\n乙,3\n甲,2.4\n丙,1'], true);
  const args = { keyColumn: 'A', column: 'B' };
  const page = await execute('compare_tables', args);
  assert.equal(page.rows[0].value, '0.1');
  assert.equal(page.rows[2].value, null);
  const fake = structuredClone(data);
  fake.evidence.at(-1)!.text = '{}';
  assert.throws(() => validateMaterials(fake.sources, fake.evidence, 's_test'));
  task.resourceIds.pop();
  await assert.rejects(execute('compare_tables', args));
  const dup = await harness(['品,量\n甲,2\n甲,1', '品,量\n甲,3'], true);
  await assert.rejects(dup.execute('compare_tables', args));
});
test('trend detects chronological reversals and spikes, rank ties and pagination are stable', async () => {
  const { execute } = await harness(
    ['月,数量,店\n2024-04,1,乙\n2024-01,1,甲\n2024-03,100,丙\n2024-02,1,甲\n2024-05,1,乙\n2024-06,1,乙'],
    true,
  );
  const trend = await execute('analyze_trends', { column: 'B', timeColumn: 'A' });
  assert.equal(trend.rows[0].peak, '100');
  assert.ok(trend.rows.some((r: any) => r.turn === 'peak' && r.anomaly));
  const ranking = await execute('rank_records', { column: 'B', labelColumn: 'C', top: 2 });
  assert.equal(ranking.rows[0].label, '丙');
  assert.equal(ranking.rows[0].percentile, '100');
  assert.equal(ranking.rows.at(-1).rank, 2);
  const grouped = await execute('rank_records', { column: 'B', groupBy: 'C', top: 1 });
  assert.equal(new Set(grouped.rows.map((r: any) => r.group)).size, 3);
});
test('structured extraction and chronological events retain locations, dates and sources', async () => {
  const { execute } = await harness([
    '项目：云海。\n\n2025年3月2日，验收。',
    '2024-02-29 立项。\n\n2025-02-30 无效日期。',
  ]);
  const row = (await execute('extract_structured_data', { fields: ['项目'] })).rows[0];
  assert.equal(row.value, '云海');
  assert.ok(row.id);
  const timeline = await execute('extract_timeline');
  assert.deepEqual(
    timeline.rows.map((r: any) => r.date),
    ['2024-02-29', '2025-03-02'],
  );
});
test('review distinguishes corrections, conflicts, incompatible periods and missing corroboration', async () => {
  for (const [a, b, status] of [
    ['报价：24元', '报价：26元', '冲突'],
    ['报价：24元', '报价：24元', '一致'],
    ['报价：24元', '更正：报价为26元', '更正'],
    ['2024年报价：24元', '2025年报价：26元', '口径不同'],
    ['报价：24元', '无报价记录', '证据不足'],
    ['报价：24元', '报价：24美元', '口径不同'],
  ]) {
    const { execute } = await harness([a!, b!]);
    for (const name of ['find_contradictions', 'cross_check_evidence', 'compare_documents']) {
      const v = await execute(name, { fields: ['报价'] });
      assert.equal(v.rows[0].verdict, status);
    }
  }
});
