import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strToU8, zipSync } from 'fflate';
import { importMaterials } from '../../web-server/src/research-files.js';
import { runResearch } from '../src/research/runtime.js';
import type { RequestModel } from '../src/types.js';

const sales = '年,销量,成本\n2023,100,120\n2024,150,100\n2025,180,170';
const amounts = '地区,金额\n南,31\n北,24';
const sum = { column: 'B', aggregate: 'sum' };
const min = { column: 'B', aggregate: 'min' };
const yoy = { column: 'B', metric: 'yoy', currentRow: 4 };
type Args = Record<string, unknown>;

async function session(t: TestContext, data: string | Uint8Array) {
  const outputDirectory = await mkdtemp(join(tmpdir(), 'ls-calculation-'));
  t.after(() => rm(outputDirectory, { recursive: true, force: true }));
  const name = typeof data === 'string' ? 'data.csv' : 'data.xlsx';
  const texts = await importMaterials(
    [],
    [{ name, data: Buffer.from(data).toString('base64') }],
    new AbortController().signal,
  );
  return (input: string, request: RequestModel, sessionId?: string) =>
    runResearch({ input, request, sessionId, outputDirectory, texts: sessionId ? undefined : texts });
}

// Only the provider is scripted. Respect the runtime's actual tool availability and citation IDs.
function script(calls: Args[], answers: string[], citeAll = false): RequestModel {
  return async ({ messages, tools }) => {
    const replies = messages.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content));
    const args = calls[replies.length];
    if (args) {
      const name = args.metric ? 'calculate_metrics' : 'query_table';
      if (tools.some((t) => t.name === name)) {
        const sourceId = JSON.parse(messages.find((m) => m.role === 'user')!.content).sources[0].id;
        return {
          content: '',
          toolCalls: [{ name, id: 'calc' + replies.length, arguments: { sourceId, ...args } }],
        };
      }
    }
    const ids = replies.flatMap((r) => r.records?.map((e: { id: string }) => e.id) ?? []);
    const claims = answers
      .slice(0, ids.length)
      .map((text, i) => ({ text, evidenceIds: citeAll ? ids : [ids[i]] }));
    return { content: JSON.stringify({ claims, gaps: claims.length ? [] : ['未取得结果'] }) };
  };
}

test('row counts cannot prove a sum but can prove a requested count', async (t) => {
  const run = await session(t, amounts);
  const goal = '求 B 列合计，只给结果';
  const wrong = await run(goal, script([sum], ['2']));
  assert.equal(wrong.task.status, 'partial');
  assert.equal(wrong.task.assessment?.sufficient, false);
  const ok = await run(goal, script([sum], ['55']));
  assert.equal(ok.task.status, 'completed');
  const count = await run('求 B 列计数', script([{ ...sum, aggregate: 'count' }], ['2']));
  assert.equal(count.task.status, 'completed');
});

test('a correct number in the wrong role cannot justify the reported percentage', async (t) => {
  const run = await session(t, '地区,数量\n全部,125\n华东,15');
  const goal = '求 B 列华东相对全部的占比';
  const share = { column: 'B', metric: 'share' };
  const wrong = await run(goal, script([share], ['华东为12件，占比15%。']));
  assert.equal(wrong.task.status, 'partial');
  const ok = await run(goal, script([share], ['华东为15件，占比12%。']));
  assert.equal(ok.task.status, 'completed');
});

test('growth must use the named column, and a wrong column must leave room to retry', async (t) => {
  const run = await session(t, sales);
  const goal = '求 B 列增长率，只给数字';
  const wrong = { column: 'C', metric: 'growth', baseRow: 3 };
  const result = await run(goal, script([wrong], ['70']));
  assert.equal(result.task.status, 'partial');
  assert.equal(result.task.assessment?.sufficient, false);
  const retry = await run(goal, script([wrong, { column: 'B', metric: 'growth' }], ['80']));
  assert.equal(retry.task.status, 'completed');
  assert.equal(retry.task.budget.tools, 2);
  assert.equal(retry.answer, '80');
});

test('explicit base rows cannot turn a two-year change into year-over-year growth', async (t) => {
  const run = await session(t, sales);
  const goal = '按 A 列年份，求 B 列 2025 年同比，只给结果';
  const wrong = { ...yoy, baseRow: 2 };
  const invalid = await run(goal, script([wrong], ['80%']));
  assert.equal(invalid.task.status, 'partial');
  assert.equal(
    invalid.evidence.some((e) => e.calculation),
    false,
  );
  assert.match(invalid.warnings.join(''), /基期/);
  const retry = await run(goal, script([wrong, { ...yoy, baseRow: 3 }], ['20%']));
  assert.equal(retry.task.status, 'completed');
  assert.equal(retry.answer, '20%');
});

test('all requested aggregates require their own cited result even with a terse output request', async (t) => {
  const run = await session(t, amounts);
  const goal = '求B列总和与最小值，只给结果';
  const incomplete = await run(goal, script([sum], ['55']));
  assert.equal(incomplete.task.status, 'partial');
  assert.equal(incomplete.task.assessment?.sufficient, false);
  const both = await run(goal, script([sum, min], ['55', '24']));
  assert.equal(both.task.status, 'completed');
  assert.equal(both.citedEvidenceIds.length, 2);
  const omitted = await run(goal, script([sum, min], ['55'], true));
  assert.equal(omitted.task.status, 'partial');
  const swapped = await run(goal, script([sum, min], ['24', '55']));
  assert.equal(swapped.task.status, 'partial');
});

test('a second requested metric stays available after the first one succeeds', async (t) => {
  const run = await session(t, sales);
  const goal = '求B列同比和两年复合增长率，只给数字';
  const incomplete = await run(goal, script([yoy], ['20']));
  assert.equal(incomplete.task.status, 'partial');
  const both = await run(goal, script([yoy, { column: 'B', metric: 'cagr' }], ['20', '34.16407865']));
  assert.equal(both.task.status, 'completed');
  assert.equal(both.citedEvidenceIds.length, 2);
});

test('sparse XLSX survives a follow-up including named operand repair across blank cells', async (t) => {
  const book = zipSync({
    'xl/workbook.xml': strToU8('<workbook><sheets><sheet name="账单" r:id="r1"/></sheets></workbook>'),
    'xl/_rels/workbook.xml.rels': strToU8(
      '<Relationships><Relationship Id="r1" Target="worksheets/sheet1.xml"/></Relationships>',
    ),
    'xl/worksheets/sheet1.xml': strToU8(
      '<worksheet><sheetData>' +
        '<row><c t="inlineStr"><is><t>区域</t></is></c><c r="C1" t="inlineStr"><is><t>数量</t></is></c></row>' +
        '<row><c t="inlineStr"><is><t>全部</t></is></c><c r="C2"><v>125</v></c></row>' +
        '<row><c t="inlineStr"><is><t>华东</t></is></c><c r="C3"><v>15</v></c></row>' +
        '</sheetData></worksheet>',
    ),
  });
  const run = await session(t, book);
  const request = script([{ column: 'C', metric: 'share', baseRow: 3, currentRow: 2 }], ['12%']);
  const goal = '求 C 列华东相对全部的占比';
  const first = await run(goal, request);
  assert.equal(first.task.status, 'completed');
  const next = await run(goal, request, first.sessionId);
  assert.equal(next.task.status, 'completed');
  assert.equal(next.answer, '12%');
});

test('a requested time column cannot be used as the operand, nor can the denominator be swapped', async (t) => {
  const run = await session(t, sales);
  const wrong = await run('按A列年份计算B列同比', script([{ ...yoy, column: 'C' }], ['70']));
  assert.equal(wrong.task.status, 'partial');
  const reversed = await run(
    '求 B 列相对 C 列的占比',
    script([{ column: 'C', baseColumn: 'B', metric: 'share' }], ['94.44444444%']),
  );
  assert.equal(reversed.task.status, 'partial');
});

test('an aggregate and a metric in one question must both be reported', async (t) => {
  const run = await session(t, sales);
  const goal = '求 B 列总和及同比，只给数字';
  const incomplete = await run(goal, script([yoy], ['20']));
  assert.equal(incomplete.task.status, 'partial');
  const both = await run(goal, script([yoy, sum], ['20', '430']));
  assert.equal(both.task.status, 'completed');
  assert.equal(both.citedEvidenceIds.length, 2);
});

test('explicit month and quarter comparisons respect time granularity and year boundaries', async (t) => {
  for (const [metric, label, dates] of [
    ['mom', '月环比', ['2024-11', '2024-12', '2025-01']],
    ['qoq', '季环比', ['2024Q3', '2024Q4', '2025Q1']],
  ] as const) {
    const run = await session(
      t,
      '时点,值\n' + dates.map((date, i) => date + ',' + [100, 150, 180][i]).join('\n'),
    );
    const goal = '求B列' + label;
    const invalid = await run(goal, script([{ ...yoy, metric, baseRow: 2 }], ['80%']));
    assert.equal(invalid.task.status, 'partial');
    const valid = await run(goal, script([{ ...yoy, metric, baseRow: 3 }], ['20%']));
    assert.equal(valid.task.status, 'completed');
  }
});

test('aggregates in a joint claim must stay attached to the correct labels', async (t) => {
  const run = await session(t, amounts);
  const goal = '求 B 列总和与最小值';
  const wrong = await run(goal, script([sum, min], ['合计24，最小值55'], true));
  assert.equal(wrong.task.status, 'partial');
  const right = await run(goal, script([sum, min], ['总和为55，最小值为24'], true));
  assert.equal(right.task.status, 'completed');
});

test('a shared aggregate over two named columns requires both columns', async (t) => {
  const run = await session(t, sales);
  const goal = '分别求 B 列和 C 列的总和，只给结果';
  const one = await run(goal, script([sum], ['430']));
  assert.equal(one.task.status, 'partial');
  const both = await run(goal, script([sum, { ...sum, column: 'C' }], ['430', '390']));
  assert.equal(both.task.status, 'completed');
});

test('a shared rate over two named columns requires both columns', async (t) => {
  const run = await session(t, sales);
  const goal = '求 B 列和 C 列的同比，只给结果';
  const one = await run(goal, script([yoy], ['20%']));
  assert.equal(one.task.status, 'partial');
  const both = await run(goal, script([yoy, { ...yoy, column: 'C' }], ['20%', '70%']));
  assert.equal(both.task.status, 'completed');
});

test('correct adjacent years for a different requested year cannot prove the target year', async (t) => {
  const run = await session(t, sales);
  const goal = '求 B 列 2025 年同比';
  const wrong = await run(goal, script([{ ...yoy, currentRow: 3, baseRow: 2 }], ['50%']));
  assert.equal(wrong.task.status, 'partial');
  const ok = await run(goal, script([yoy], ['20%']));
  assert.equal(ok.task.status, 'completed');
});

test('a second percent unsupported by a calculation is rejected even alongside the right one', async (t) => {
  const run = await session(t, '地区,数量\n全部,125\n华东,15');
  const share = { column: 'B', metric: 'share' };
  const wrong = await run('求 B 列华东相对全部的占比', script([share], ['占比12%，另占15%。']));
  assert.equal(wrong.task.status, 'partial');
});

test('named aggregate operations stay paired with their own columns', async (t) => {
  const run = await session(t, sales);
  const goal = '求 B 列总和与 C 列最小值，只给数字';
  const wrong = await run(goal, script([sum, min], ['430', '100']));
  assert.equal(wrong.task.status, 'partial');
  const ok = await run(goal, script([sum, { ...min, column: 'C' }], ['430', '100']));
  assert.equal(ok.task.status, 'completed');
});

test('a named text grouping column is not the requested numeric column', async (t) => {
  const run = await session(t, amounts);
  const ok = await run('按 A 列分组，求金额合计', script([{ ...sum, groupBy: 'A' }], ['南31，北24']));
  assert.equal(ok.task.status, 'completed');
});

test('review of a partial answer identifies the missing operation and keeps the first citation', async (t) => {
  const run = await session(t, amounts);
  const result = await run('求 B 列总和与最小值，只给结果', async (req) => {
    const reviewed =
      req.messages.at(-1)?.role === 'tool' &&
      req.messages.some(
        (m) =>
          m.role === 'system' && m.content.includes('query_table') && m.content.includes('aggregate=min'),
      );
    return script(reviewed || req.messages.filter((m) => m.role === 'tool').length > 1 ? [sum, min] : [sum], [
      '55',
      '24',
    ])(req);
  });
  assert.equal(result.task.status, 'completed');
  assert.equal(result.citedEvidenceIds.length, 2);
  assert.equal(result.task.budget.tools, 2);
});

test('a wrong sum is reviewed from the original result without repeating the erroneous draft', async (t) => {
  const run = await session(t, amounts);
  const result = await run('求 B 列合计，只给结果', async (req) => {
    const corrected =
      req.messages.at(-1)?.role === 'tool' &&
      req.messages.some((m) => m.role === 'system' && m.content.includes('aggregate=sum'));
    return script([sum], [corrected ? '55' : '2'])(req);
  });
  assert.equal(result.task.status, 'completed');
  assert.equal(result.answer, '55');
  assert.equal(result.task.budget.tools, 1);
});
