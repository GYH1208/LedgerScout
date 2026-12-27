import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readReport } from '../src/research/report.js';
import { analysisReferences, modelView } from '../src/research/context.js';
import { runResearch } from '../src/research/runtime.js';
import { ResearchStore } from '../src/research/store.js';
import { importMaterials } from '../../web-server/src/research-files.js';
import type { TextInput } from '../src/research/contracts.js';
import type { RequestModel } from '../src/types.js';

async function run(
  input: string,
  texts: TextInput[],
  tool: string,
  args: Record<string, unknown>,
  answer: string,
  invalidFirstDraft = false,
) {
  const outputDirectory = await mkdtemp(join(tmpdir(), 'ls-v4-'));
  try {
    let tools: string[] = [];
    let aggregateSchema: Record<string, unknown> | undefined;
    const request: RequestModel = async (r) => {
      const user = JSON.parse(r.messages.find((m) => m.role === 'user')!.content);
      const last = r.messages.filter((m) => m.role === 'tool').at(-1);
      if (!last) {
        if (
          tool === 'compare_tables' &&
          r.tools.some((t) => t.name === 'compare_tables' && 'sheet' in (t.parameters.properties as object))
        )
          throw Error('unexpected sheet selector');
        tools = r.tools.map((t) => t.name);
        aggregateSchema = r.tools.find((t) => t.name === 'query_table')?.parameters.properties as
          | Record<string, unknown>
          | undefined;
        return {
          content: '',
          toolCalls: [
            {
              name: tool,
              id: 'one',
              arguments: {
                ...(tool === 'research_read_evidence' || tool === 'query_table'
                  ? { sourceId: user.sources[0].id }
                  : {}),
                ...args,
              },
            },
          ],
        };
      }
      if (invalidFirstDraft) {
        invalidFirstDraft = false;
        return { content: answer };
      }
      const id = JSON.parse(last.content).records?.[0]?.id;
      return { content: JSON.stringify({ claims: [{ text: answer, evidenceIds: [id] }], gaps: [] }) };
    };
    const result = await runResearch({ input, texts, request, outputDirectory });
    const restored = await new ResearchStore(outputDirectory, result.sessionId).loadLatest();
    assert.deepEqual(restored?.task.progress, result.task.progress);
    assert.equal(restored?.task.status, result.task.status);
    return { result, tools, aggregateSchema };
  } finally {
    await rm(outputDirectory, { recursive: true, force: true });
  }
}
test('metric selectors restrict operands to numeric columns and retain valid cross-column comparisons', async () => {
  const outputDirectory = await mkdtemp(join(tmpdir(), 'ls-v4-metrics-'));
  try {
    for (const [csv, cols] of [
      ['区域,数量\n全部,125\n华东,15', ['B']],
      ['区域,数量,总数\n东区,10,20\n北区,15,125', ['B', 'C']],
    ] as const) {
      const texts = await importMaterials(
        [],
        [{ name: '数量.csv', data: Buffer.from(csv).toString('base64') }],
        new AbortController().signal,
      );
      let options: Record<string, any> = {};
      const result = await runResearch({
        input:
          cols.length === 1
            ? 'B 列是出货数量，请按记录先后求华东相对全部的占比。只给出最终结果的百分数数值，不附计算过程。'
            : '北区的 B 列相对 C 列的占比是多少？',
        texts,
        outputDirectory,
        request: async (req) => {
          const row = req.messages.find((m) => m.role === 'tool');
          if (!row) {
            options = req.tools.find((t) => t.name === 'calculate_metrics')!.parameters.properties as Record<
              string,
              any
            >;
            return {
              content: '',
              toolCalls: [
                {
                  id: 'percent',
                  name: 'calculate_metrics',
                  arguments: {
                    column: 'B',
                    metric: 'share',
                    ...(cols.length === 2 ? { baseColumn: 'C' } : {}),
                  },
                },
              ],
            };
          }
          const record = JSON.parse(row.content).records[0];
          const value = JSON.parse(record.text).rows[0].value;
          return { content: JSON.stringify({ claims: [{ text: value, evidenceIds: [record.id] }], gaps: [] }) };
        },
      });
      assert.deepEqual(options.column.enum, cols);
      assert.equal('offset' in options, false);
      if (cols.length === 1) assert.equal('baseColumn' in options, false);
      else assert.deepEqual(options.baseColumn.enum, cols);
      assert.equal(result.task.status, 'completed');
      assert.equal(result.answer, '12');
      const proof = result.evidence.find((e) => e.id === result.citedEvidenceIds[0])!;
      assert.equal(proof.calculation?.name, 'calculate_metrics');
      const { base, current } = JSON.parse(proof.text).rows[0];
      assert.deepEqual([base, current], ['125', '15']);
    }
  } finally {
    await rm(outputDirectory, { recursive: true, force: true });
  }
});
test('a premature draft cannot skip an explicitly requested calculation, retries at most once', async () => {
  const texts = await importMaterials(
    [],
    [{ name: '数量.csv', data: Buffer.from('名称,数量\n合计,200\n子项,60').toString('base64') }],
    new AbortController().signal,
  );
  const outputDirectory = await mkdtemp(join(tmpdir(), 'ls-v4-premature-'));
  try {
    for (const firstReply of ['不足', JSON.stringify({ claims: [], gaps: ['未读取到原文'] })]) {
      for (const recovers of [true, false]) {
        let calls = 0;
        const result = await runResearch({
          input: '求 B 列子项占合计的占比，只给数字',
          texts,
          outputDirectory,
          request: async (req) => {
            calls++;
            if (calls === 1 || !recovers) return { content: firstReply };
            if (calls === 2)
              return {
                content: '',
                toolCalls: [
                  { name: 'calculate_metrics', id: 'share', arguments: { column: 'B', metric: 'share' } },
                ],
              };
            const id = JSON.parse(req.messages.find((m) => m.role === 'tool')!.content).records[0].id;
            return { content: JSON.stringify({ claims: [{ text: '30', evidenceIds: [id] }], gaps: [] }) };
          },
        });
        assert.equal(result.task.status, recovers ? 'completed' : 'partial');
        assert.equal(calls, recovers ? 3 : 2);
        assert.equal(result.task.budget.tools, recovers ? 1 : 0);
      }
    }
  } finally {
    await rm(outputDirectory, { recursive: true, force: true });
  }
});
test('conflict with a gap gets one review and remains partial when uncertainty persists', async () => {
  const outputDirectory = await mkdtemp(join(tmpdir(), 'ls-v4-gap-'));
  try {
    for (const missing of [false, true]) {
      let calls = 0;
      const result = await runResearch({
        input: '检查“签收日期”的矛盾，区分冲突和更正。请列出原值。',
        texts: [
          { title: '甲', text: '签收日期：周三。' },
          { title: '乙', text: '签收日期：周四。' },
        ],
        outputDirectory,
        request: async (req) => {
          calls++;
          if (calls === 1)
            return {
              content: '',
              toolCalls: [{ id: 'find', name: 'find_contradictions', arguments: { fields: ['签收日期'] } }],
            };
          const id = JSON.parse(req.messages.find((m) => m.role === 'tool')!.content).records[0].id;
          const gaps = missing ? ['未明确对应的订单'] : calls === 2 ? ['材料中未见更正'] : [];
          return {
            content: JSON.stringify({ claims: [{ text: '冲突，周三与周四', evidenceIds: [id] }], gaps }),
          };
        },
      });
      assert.equal(result.task.status, missing ? 'partial' : 'completed');
      assert.equal(calls, 3);
      assert.equal(result.task.budget.tools, 1);
    }
  } finally {
    await rm(outputDirectory, { recursive: true, force: true });
  }
});
test('pagination selectors are hidden before the model receives a cursor', async () => {
  const outputDirectory = await mkdtemp(join(tmpdir(), 'ls-v4-cursor-'));
  try {
    const seen: boolean[] = [];
    await runResearch({
      input: '请检索到货时间',
      texts: [{ title: '甲', text: '一段。\n\n二段。\n\n三段。' }],
      outputDirectory,
      request: async (req) => {
        const params = req.tools.find((t) => t.name === 'research_read_evidence')!.parameters
          .properties as object;
        seen.push('cursor' in params);
        if (seen.length === 1)
          return {
            content: '',
            toolCalls: [
              {
                name: 'research_read_evidence',
                id: 'r',
                arguments: {
                  sourceId: JSON.parse(req.messages.find((m) => m.role === 'user')!.content).sources[0].id,
                  limit: 1,
                },
              },
            ],
          };
        const row = JSON.parse(req.messages.find((m) => m.role === 'tool')!.content).records[0];
        return { content: JSON.stringify({ claims: [{ text: row.text, evidenceIds: [row.id] }], gaps: [] }) };
      },
    });
    assert.deepEqual(seen, [false, true]);
  } finally {
    await rm(outputDirectory, { recursive: true, force: true });
  }
});
test('malformed analytical drafts receive one bounded retry using existing evidence', async () => {
  const { result } = await run(
    '结构化提取负责人字段，仅输出值。',
    [{ title: '会议记录', text: '负责人：李明。' }],
    'extract_structured_data',
    { fields: ['负责人'] },
    '李明',
    true,
  );
  assert.equal(result.task.status, 'completed');
  assert.equal(result.answer, '李明');
  assert.equal(result.task.budget.models, 3);
  assert.equal(result.task.budget.tools, 1);
});
test('only visible analytical results get short aliases, invalid or unread citations stay invalid', () => {
  const first = 'e_abcdef01-7002-4522-92af-a0604a70838b';
  const second = 'e_abcdef01-7002-4522-92af-baadcd973832';
  const third = 'e_fedcba87-7002-4522-92af-baadcd973832';
  const evidence = [first, second, third].map((id) => ({ id, calculation: { name: 'analyze_trends' } }));
  const tool = { role: 'tool' as const, content: JSON.stringify({ records: evidence.slice(0, 2) }) };
  const read = new Set([first, second, third]);
  const { messages, aliases } = analysisReferences([tool], evidence, read);
  const [a, b] = JSON.parse(messages[0]!.content).records.map((row: { id: string }) => row.id);
  assert.notEqual(a, b);
  assert.ok(a.length <= 16 && b.length <= 16);
  assert.deepEqual([...aliases.values()], [first, second]);
  assert.equal(JSON.parse(tool.content).records[0].id, first);
  const content = JSON.stringify({ claims: [{ text: '765', evidenceIds: [a, b, 'e_fake'] }], gaps: [] });
  const result = readReport(content, new Set([first]), evidence as any, aliases);
  assert.deepEqual(result?.report.citedEvidenceIds, [first]);
  assert.match(result?.warnings.join('') ?? '', /引用不完整/);
  assert.equal(analysisReferences([tool], evidence, new Set()).aliases.size, 0);
});
test('the model sees only citable result IDs, checkpoints retain all origin IDs', () => {
  const data = {
    id: 'e_result',
    sourceId: 'src_a',
    locator: { start: 1 },
    calculation: { name: 'compare_documents' },
    text: JSON.stringify({ rows: [{ id: 'e_raw', value: '140元' }] }),
  };
  const msg = { role: 'tool' as const, content: JSON.stringify({ records: [data] }) };
  const model = modelView([msg])[0]!.content;
  assert.ok(!model.includes('e_raw'));
  assert.ok(model.includes('e_result'));
  assert.ok(model.includes('140元'));
  assert.ok(msg.content.includes('e_raw'));
});
test('single sheet prompts omit sheet selectors and preserve accurate multi-source evidence', async () => {
  const texts = await importMaterials(
    [],
    ['键,值\n木,12', '键,值\n木,27'].map((csv, i) => ({
      name: i + '.csv',
      data: Buffer.from(csv).toString('base64'),
    })),
    new AbortController().signal,
  );
  const { result, tools } = await run(
    '跨表对比 B 列数值',
    texts,
    'compare_tables',
    { column: 'B', keyColumn: 'A' },
    '15',
  );
  assert.deepEqual(tools, ['compare_tables']);
  assert.equal(result.task.status, 'completed');
});
test('targeted synonyms find the precise source without pretending full coverage', async () => {
  const texts = [{ title: '记录', text: '西区营收为42。\n\n无关记录。\n\n南区营业收入为529。' }];
  for (const [input, status] of [
    ['检索“南区营收”', 'completed'],
    ['通读全文后检索“南区营收”', 'partial'],
  ] as const) {
    const { result } = await run(input, texts, 'research_read_evidence', { query: '南区营收' }, '529');
    assert.equal(result.task.status, status);
    assert.equal(result.task.progress?.read, 1);
    assert.match(result.warnings.join(''), /未读/);
  }
});
test('cross-source proof survives history, flags unresolved mismatches and omitted conflicts', async () => {
  const texts = [
    { title: '初版', text: '运费：25元。' },
    { title: '终版', text: '运费：50元。' },
  ];
  for (const [answer, status] of [
    ['冲突，25元和50元', 'completed'],
    ['一致，25元', 'partial'],
  ] as const) {
    const { result, tools } = await run(
      '查找运费矛盾',
      texts,
      'find_contradictions',
      { fields: ['运费'] },
      answer,
    );
    assert.ok(tools.includes('find_contradictions'));
    assert.ok(!tools.includes('rank_records'));
    assert.equal(result.task.progress?.covered, 2);
    assert.equal(result.task.status, status);
    assert.equal(result.citedEvidenceIds.length, 1);
  }
});
test('named aggregate does not require text inspection and incorrect figures are flagged', async () => {
  const texts = await importMaterials(
    [],
    [{ name: '样例.csv', data: Buffer.from('地区,金额\n南,31\n北,24').toString('base64') }],
    new AbortController().signal,
  );
  for (const [answer, status] of [
    ['55', 'completed'],
    ['99', 'partial'],
  ] as const) {
    const { result, tools } = await run(
      '求B列总和',
      texts,
      'query_table',
      { column: 'B', aggregate: 'sum' },
      answer,
    );
    assert.deepEqual(tools, ['query_table']);
    assert.equal(result.task.status, status);
  }
});
test('explicit aggregate intent guides tool parameters and a wrong operation cannot count as solved', async () => {
  const texts = await importMaterials(
    [],
    [{ name: '数量.csv', data: Buffer.from('城市,数量\n苏州,17\n扬州,15\n苏州,30').toString('base64') }],
    new AbortController().signal,
  );
  const input = '表中 A 列是城市，B 列是数量，求苏州数量合计，仅给结果。';
  const args = { column: 'B', filter: { column: 'A', value: '苏州', op: 'eq' } };
  const wrong = await run(input, texts, 'query_table', { ...args, aggregate: 'count' }, '2');
  assert.equal(wrong.result.task.status, 'partial');
  assert.match(wrong.result.task.assessment?.gaps.join('') ?? '', /运算/);
  const right = await run(input, texts, 'query_table', { ...args, aggregate: 'sum' }, '47');
  assert.equal(right.result.task.status, 'completed');
  assert.deepEqual(right.aggregateSchema?.aggregate, { type: 'string', enum: ['sum'] });
  assert.deepEqual(right.aggregateSchema?.column, { type: 'string', enum: ['B'] });
  const multi = await run('求B列总和与最小值', texts, 'query_table', { column: 'B', aggregate: 'sum' }, '62');
  assert.deepEqual((multi.aggregateSchema?.aggregate as { enum: string[] }).enum, [
    'sum',
    'avg',
    'min',
    'max',
    'count',
  ]);
});
test('requested original values are never silently omitted from a conflict decision', async () => {
  const texts = [
    { title: '初稿', text: '质保：24个月。' },
    { title: '终稿', text: '质保：30个月。' },
  ];
  const args = { fields: ['质保'] };
  const { result } = await run('检查质保矛盾，列出双方原值', texts, 'find_contradictions', args, '冲突');
  assert.equal(result.task.status, 'completed');
  assert.match(result.answer, /初稿.*24个月/);
  assert.match(result.answer, /终稿.*30个月/);
  assert.equal(result.claims?.length, 3);
  const brief = await run('检查质保矛盾，只给判断', texts, 'find_contradictions', args, '冲突');
  assert.equal(brief.result.answer, '冲突');
});
test('targeted evidence gets one chance to move facts out of gaps without inventing missing answers', async () => {
  const outputDirectory = await mkdtemp(join(tmpdir(), 'ls-v4-gaps-'));
  try {
    for (const hasAnswer of [true, false]) {
      let calls = 0;
      const r = await runResearch({
        input: '仅回答目前核实的数量',
        outputDirectory,
        texts: [{ title: '盘点', text: hasAnswer ? '库存共888件。' : '暂未盘点。' }],
        request: async (req) => {
          calls++;
          const id = JSON.parse(req.messages.find((m) => m.role === 'user')!.content).sources[0].id;
          if (calls === 1)
            return {
              content: '',
              toolCalls: [{ id: 'count', name: 'research_read_evidence', arguments: { sourceId: id } }],
            };
          const row = JSON.parse(req.messages.find((m) => m.role === 'tool')!.content).records[0];
          if (calls === 2 || !hasAnswer)
            return {
              content: JSON.stringify({
                claims: [],
                gaps: [hasAnswer ? '现有材料仅有888件，未说明未来变化' : '没有数据'],
              }),
            };
          return { content: JSON.stringify({ claims: [{ text: '888', evidenceIds: [row.id] }], gaps: [] }) };
        },
      });
      assert.equal(r.task.status, hasAnswer ? 'completed' : 'partial');
      assert.equal(r.task.budget.tools, 1);
      assert.ok(calls <= 3);
    }
  } finally {
    await rm(outputDirectory, { recursive: true, force: true });
  }
});
test('a single bounded review can correct an unsupported calculation without reloading tools', async () => {
  const texts = await importMaterials(
    [],
    [{ name: '计划.csv', data: Buffer.from('时点,量\n基期,80\n末期,100').toString('base64') }],
    new AbortController().signal,
  );
  const outputDirectory = await mkdtemp(join(tmpdir(), 'ls-review-'));
  try {
    let calls = 0;
    const result = await runResearch({
      input: '求 B 列增长率，只给数字',
      texts,
      outputDirectory,
      request: async (req) => {
        calls++;
        const row = req.messages.find((m) => m.role === 'tool');
        if (!row)
          return {
            content: '',
            toolCalls: [
              { id: 'rates', name: 'calculate_metrics', arguments: { column: 'B', metric: 'growth' } },
            ],
          };
        const id = JSON.parse(row.content).records[0].id;
        return {
          content: JSON.stringify({
            claims: [{ text: calls === 2 ? '90' : '25', evidenceIds: [id] }],
            gaps: [],
          }),
        };
      },
    });
    assert.equal(result.answer, '25');
    assert.equal(result.task.status, 'completed');
    assert.equal(result.task.budget.tools, 1);
    assert.equal(calls, 3);
  } finally {
    await rm(outputDirectory, { recursive: true, force: true });
  }
});
test('an explicit verification task cannot finish prematurely without the requested analysis', async () => {
  const { result } = await run(
    '查找矛盾，核对运费',
    [{ title: '原始', text: '运费：10元。\n\n更正：运费：9元。' }],
    'research_read_evidence',
    {},
    '10元',
  );
  assert.notEqual(result.task.status, 'completed');
});

test('a shorter search term is not a missing field once the exact quoted field is verified', async () => {
  const texts = [
    { title: '简报', text: '2026Q2付费客户数：48家。' },
    { title: '更正公告', text: '2026Q2付费客户数：34家。更正原简报，原值重复计数。' },
  ];
  const args = { fields: ['付费客户数', '付费客户', '客户数'] };
  const check = async (input: string, fields = args.fields) =>
    (await run(input, texts, 'find_contradictions', { fields }, '更正，原值为48家，现为34家。')).result;
  const goal = '核对两份公告中“付费客户数”的矛盾';
  const exact = await check(goal);
  assert.equal(exact.task.status, 'completed');
  assert.deepEqual(exact.task.assessment?.checks, ['更正']);
  assert.equal((await check(goal + '，另查“付费客户”')).task.status, 'partial');
  assert.equal((await check(goal, ['付费客户'])).task.status, 'partial');
  assert.equal((await check(goal + '与“成交数量”', ['付费客户数', '成交数量'])).task.status, 'partial');
});

test('quoted announcement dates match Chinese month/day pairs without licensing unrelated figures', async () => {
  const texts = [
    { title: '2026-07-12 简报', text: '2026Q2付费客户数：48家。' },
    { title: '2026-08-04 更正公告', text: '2026Q2付费客户数：34家。更正原简报，原值重复计数。' },
  ];
  const check = async (answer: string) => (await run('核对两份公告中“付费客户数”的矛盾', texts,
    'find_contradictions', { fields: ['付费客户数'] }, answer)).result;
  const answer = '7月12日简报为48家，8月4日公告更正为34家。';
  assert.equal((await check(answer)).task.status, 'completed');
  for (const invalid of [answer.replace('8月4日', '8月12日'), answer.replace('8月4日', '2025年8月4日'), answer + '其他4家。']) {
    assert.equal((await check(invalid)).task.status, 'partial', invalid);
  }
});
