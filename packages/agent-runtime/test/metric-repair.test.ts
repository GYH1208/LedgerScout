import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runResearch } from '../src/research/runtime.js';
import { ResearchStore } from '../src/research/store.js';
import { importMaterials } from '../../web-server/src/research-files.js';
import { replayAnalysis } from '../src/research/analysis.js';
import type { RequestModel } from '../src/types.js';

const goal = 'B 列是出货数量，请按记录先后求华东相对全部的占比。只给出最终结果的百分数数值，不附计算过程。';
const csv = '期间,数量\n全部,125\n华东,15';
const bad = { column: 'B', metric: 'share', baseColumn: 'A', baseRow: 2, currentRow: 2 };

async function run(input: string, data: string, request: RequestModel) {
  const outputDirectory = await mkdtemp(join(tmpdir(), 'ls-metric-'));
  try {
    const texts = await importMaterials(
      [],
      [{ name: '数量.csv', data: Buffer.from(data).toString('base64') }],
      new AbortController().signal,
    );
    const result = await runResearch({
      input,
      texts,
      outputDirectory,
      request,
      limits: { maxToolCalls: 5, maxModelRequests: 6 },
    });
    const saved = await new ResearchStore(outputDirectory, result.sessionId).loadLatest();
    assert.deepEqual(saved?.citedEvidenceIds, result.citedEvidenceIds);
    return result;
  } finally {
    await rm(outputDirectory, { recursive: true, force: true });
  }
}
function metric(args: Record<string, unknown>, id = 'first') {
  return { content: '', toolCalls: [{ name: 'calculate_metrics', id, arguments: args }] };
}
function claim(text: string, id?: string) {
  return { content: JSON.stringify({ claims: [{ text, evidenceIds: id ? [id] : [] }], gaps: [] }) };
}

test('corrects the recorded text denominator and same-row error in one call with replayable evidence', async () => {
  for (const [input, data, args, expectedRows] of [
    [goal, csv, bad, [2, 3]],
    [
      '求 C 列西区相对全店的占比，只给数字。',
      '批次,地区,件数\n甲,西区,30\n乙,东区,220\n丙,全店,250',
      { ...bad, column: 'C', baseColumn: 'B', offset: 1 },
      [4, 2],
    ],
  ] as const) {
    const result = await run(input, data, async (req) => {
      const tool = req.messages.find((m) => m.role === 'tool');
      if (!tool) return metric(args);
      const record = JSON.parse(tool.content).records?.[0];
      return claim(record ? JSON.parse(record.text).rows[0].value : '无结果', record?.id);
    });
    assert.equal(result.task.status, 'completed');
    assert.equal(result.answer, '12');
    assert.equal(result.task.budget.tools, 1);
    assert.equal(result.task.budget.models, 2);
    const e = result.evidence.find((e) => e.id === result.citedEvidenceIds[0])!;
    assert.equal(e.calculation?.name, 'calculate_metrics');
    const fixed = e.calculation!.args;
    assert.equal(fixed.baseColumn, undefined);
    assert.equal(fixed.offset, undefined);
    assert.deepEqual([fixed.baseRow, fixed.currentRow], expectedRows);
    assert.equal(replayAnalysis(result.sources, result.evidence, e.calculation!), e.text);
    assert.equal(bad.baseColumn, 'A');
  }
});

test('ambiguous operands give actionable feedback without disclosing cell content or inventing a result', async () => {
  const replies: string[] = [];
  const result = await run(goal, '期间,数量,金额\n全部,125,800\n华东,15,60\n保密,33,50', async (req) => {
    const tools = req.messages.filter((m) => m.role === 'tool');
    if (!tools.length) return metric(bad);
    const reply = JSON.parse(tools.at(-1)!.content);
    if (tools.length === 1) {
      replies.push(reply.error);
      return metric({ metric: 'share', column: 'B', baseRow: 2, currentRow: 3 }, 'corrected');
    }
    return claim('12', reply.records[0].id);
  });
  assert.match(replies[0]!, /baseColumn.*B.*C/);
  assert.doesNotMatch(replies[0]!, /保密|800/);
  assert.equal(result.task.status, 'completed');
  assert.equal(result.task.budget.tools, 2);
  assert.equal(result.evidence.filter((e) => e.calculation).length, 1);
});

test('duplicate labels, zero denominators and incompatible explicit columns cannot be guessed', async () => {
  for (const [input, data, args, reason] of [
    [goal, csv + '\n华东,18', bad, /baseColumn/],
    [goal, '期间,数量\n全部,0\n华东,15', bad, /分母.*零/],
    ['求 B 列相对 A 列的占比。', csv, bad, /baseColumn/],
    ['求 B 列占比', csv, { metric: 'share', column: 'B', baseRow: 2, currentRow: 2 }, /同一|不同/],
  ] as const) {
    let feedback = '';
    const result = await run(input, data, async (req) => {
      const tool = req.messages.find((m) => m.role === 'tool');
      if (!tool) return metric(args);
      feedback = JSON.parse(tool.content).error;
      return claim('12');
    });
    assert.match(feedback, reason);
    assert.notEqual(result.task.status, 'completed');
    assert.equal(result.evidence.filter((e) => e.calculation).length, 0);
  }
});

test('unique named records determine share direction even when the table order differs', async () => {
  const result = await run(
    '求 B 列西区相对全店的占比，只给数字。',
    '分区,件数\n西区,30\n北区,220\n全店,250',
    async (req) => {
      const tool = req.messages.find((m) => m.role === 'tool');
      if (!tool) return metric({ metric: 'share', column: 'B', baseRow: 2, currentRow: 4 });
      const record = JSON.parse(tool.content).records[0];
      return claim(JSON.parse(record.text).rows[0].value, record.id);
    },
  );
  assert.equal(result.answer, '12');
  assert.equal(result.task.status, 'completed');
});

test('a mismatched metric can be corrected within budget and must match the cited operation', async () => {
  let offered: unknown;
  const result = await run('求 B 列增长率，只给数字。', csv, async (req) => {
    const tools = req.messages.filter((m) => m.role === 'tool');
    const def = req.tools.find((t) => t.name === 'calculate_metrics');
    if (!tools.length) return metric({ metric: 'share', column: 'B' });
    if (tools.length === 1 && def) {
      offered = (def.parameters.properties as Record<string, { enum: unknown }>).metric?.enum;
      return metric({ metric: 'growth', column: 'B' }, 'fixed');
    }
    const record = JSON.parse(tools.at(-1)!.content).records[0];
    return claim(JSON.parse(record.text).rows[0].value, record.id);
  });
  assert.deepEqual(offered, ['growth']);
  assert.equal(result.answer, '-88');
  assert.equal(result.task.status, 'completed');
});

test('raw rows alone cannot complete a percentage even with the correct answer', async () => {
  const result = await run('求 B 列占比，只给数字。', csv, async (req) => {
    const tools = req.messages.filter((m) => m.role === 'tool');
    const sourceId = JSON.parse(req.messages.find((m) => m.role === 'user')!.content).sources[0].id;
    if (!tools.length)
      return metric({ column: 'A', metric: 'share', baseColumn: 'A', baseRow: 2, currentRow: 3 });
    if (tools.length === 1)
      return {
        content: '',
        toolCalls: [{ id: 'rows', name: 'query_table', arguments: { sourceId, column: 'B' } }],
      };
    return claim('12', JSON.parse(tools.at(-1)!.content).records[0].id);
  });
  assert.notEqual(result.task.status, 'completed');
  assert.equal(result.task.assessment?.sufficient, false);
  assert.match(result.task.assessment!.gaps.join(''), /计算凭证/);
});
test('a metric input or a different operation cannot serve as proof of a calculated percentage', async () => {
  for (const [op, value] of [
    ['share', '15'],
    ['share', '125'],
    ['growth', '-88'],
  ] as const) {
    const result = await run(goal, csv, async (req) => {
      const tool = req.messages.find((m) => m.role === 'tool');
      if (!tool) return metric({ metric: op, column: 'B' });
      return claim(value, JSON.parse(tool.content).records[0].id);
    });
    assert.equal(result.task.status, 'partial');
    assert.equal(result.task.assessment?.sufficient, false);
    assert.match(result.task.assessment!.gaps.join(''), /计算结果|指标/);
  }
});

test('the model can verify both labels used for a repaired share without reading unrelated cells', async () => {
  let visible: string | undefined;
  const result = await run(goal, csv + '\n其他地区,110', async (req) => {
    const tool = req.messages.find((m) => m.role === 'tool');
    if (!tool) return metric(bad);
    const record = JSON.parse(tool.content).records[0];
    visible = record.text;
    return claim('12', record.id);
  });
  assert.equal(result.task.status, 'completed');
  const row = JSON.parse(visible!).rows[0];
  assert.equal(row.currentLabel, '华东');
  assert.equal(row.baseLabel, '全部');
  assert.doesNotMatch(visible!, /其他地区/);
  const proof = result.evidence.find((e) => result.citedEvidenceIds.includes(e.id))!;
  assert.equal(replayAnalysis(result.sources, result.evidence, proof.calculation!), proof.text);
});

test('a pair of named rates can use the entire tool budget for calculations', async () => {
  let initial: string[] = [];
  let kinds: unknown;
  const result = await run(
    '求 B 列同比和两年复合增长率，只给数字。',
    '年,值,其他\n2023,100,5\n2024,120,6\n2025,144,7',
    async (req) => {
      const tools = req.messages.filter((m) => m.role === 'tool');
      if (!tools.length) {
        initial = req.tools.map((t) => t.name);
        const def = req.tools.find((t) => t.name === 'calculate_metrics')!;
        kinds = (def.parameters.properties as Record<string, { enum: string[] }>).metric?.enum;
        return metric({ metric: 'yoy', column: 'B', baseRow: 2, currentRow: 4 });
      }
      if (tools.length === 1) return metric({ metric: 'yoy', column: 'B' }, 'retry');
      if (tools.length === 2) return metric({ metric: 'cagr', column: 'B', periods: 2 }, 'compound');
      const claims = tools
        .slice(1)
        .map((tool) => ({ text: '20', evidenceIds: [JSON.parse(tool.content).records[0].id] }));
      return { content: JSON.stringify({ claims, gaps: [] }) };
    },
  );
  assert.deepEqual(initial, ['calculate_metrics']);
  assert.deepEqual(new Set(kinds as string[]), new Set(['yoy', 'cagr']));
  assert.equal(result.task.status, 'completed');
  assert.equal(result.citedEvidenceIds.length, 2);
});
