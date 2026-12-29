import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runResearch } from '../src/research/runtime.js';
import { ResearchStore, validateResearchResult } from '../src/research/store.js';
import type { RequestModel } from '../src/types.js';
import { textModel } from './research-model.js';

async function temp(t: import('node:test').TestContext) {
  const outputDirectory = await mkdtemp(join(tmpdir(), 'ls-depth-'));
  t.after(() => rm(outputDirectory, { recursive: true, force: true }));
  return outputDirectory;
}
const texts = [
  { title: '材料甲', text: '报价为30元。' },
  { title: '材料乙', text: '报价为40元。' },
];
for (const [depth, tools, models] of [
  ['quick', 6, 8],
  ['standard', 15, 20],
  ['deep', 40, 50],
] as const) {
  test(depth + ' bounds, comparison plan and actual read counts survive reopening', async (t) => {
    const outputDirectory = await temp(t);
    const r = await runResearch({ input: '比较报价', texts, outputDirectory, request: textModel, depth });
    const task = (await new ResearchStore(outputDirectory, r.sessionId).loadLatest())!.task;
    assert.equal(task.depth, depth);
    assert.equal(task.limits.maxToolCalls, tools);
    assert.equal(task.limits.maxModelRequests, models);
    assert.ok(task.steps.some((s) => s.name === 'compare' && s.status === 'completed'));
    assert.equal(task.progress?.read, 2);
    assert.equal(task.progress?.total, 2);
    assert.equal(task.budget.models, 3);
    assert.throws(() =>
      validateResearchResult({ ...r, task: { ...task, progress: { ...task.progress, read: 3 } } }),
    );
    assert.throws(() =>
      validateResearchResult({ ...r, task: { ...task, progress: { ...task.progress, compactions: -1 } } }),
    );
  });
}
test('short source routing avoids keyword-only misses and a named spreadsheet column goes straight to calculation', async (t) => {
  const outputDirectory = await temp(t);
  let tools: any[] = [];
  const request: RequestModel = async (r) => {
    tools = r.tools;
    return { content: '{}' };
  };
  await runResearch({
    input: '更正后的报价',
    outputDirectory,
    request,
    texts: [{ title: 'note', text: '初始100元。\n\n实际更正为123元。' }],
  });
  assert.equal(tools[0].parameters.properties.query, undefined);
  await runResearch({
    input: '计算 B 列总和',
    outputDirectory,
    request,
    texts: [
      {
        title: 'sheet',
        text: 'A=3',
        file: {
          kind: 'csv',
          warnings: [],
          fileHash: 'a'.repeat(64),
          sheets: [{ name: 'CSV', rows: [{ index: 1, cells: [{ value: 'Name' }, { value: 'Amt' }] }] }],
        },
      },
    ],
  });
  assert.ok(tools.some((t) => t.name === 'query_table'));
  assert.ok(!tools.some((t) => t.name === 'inspect_table'));
});
test('a short source still exposes pagination when the first read returned only one chunk', async (t) => {
  const outputDirectory = await temp(t);
  let calls = 0,
    canPage = false;
  const r = await runResearch({
    input: '核对内容',
    texts: [{ title: '短文', text: '甲\n\n乙' }],
    outputDirectory,
    request: async (req) => {
      calls++;
      const sourceId = JSON.parse(req.messages.find((m) => m.role === 'user')!.content).sources[0].id;
      if (calls === 1)
        return {
          content: '',
          toolCalls: [{ id: 'one', name: 'research_read_evidence', arguments: { sourceId, limit: 1 } }],
        };
      const page = JSON.parse(req.messages.filter((m) => m.role === 'tool').at(-1)!.content);
      if (page.hasMore) {
        canPage = Object.hasOwn(req.tools[0]!.parameters.properties as object, 'cursor');
        if (canPage)
          return {
            content: '',
            toolCalls: [
              { id: 'two', name: 'research_read_evidence', arguments: { sourceId, cursor: page.nextCursor } },
            ],
          };
      }
      return {
        content: JSON.stringify({
          claims: [{ text: page.records[0].text, evidenceIds: [page.records[0].id] }],
          gaps: [],
        }),
      };
    },
  });
  assert.equal(canPage, true);
  assert.equal(r.task.status, 'completed');
});
test('stopped tasks never show active steps or claim an unparsed draft was checked', async (t) => {
  const outputDirectory = await temp(t);
  const r = await runResearch({
    input: '查阅',
    texts,
    outputDirectory,
    request: async () => ({ content: '{}' }),
  });
  assert.equal(r.task.steps.find((s) => s.name === 'verify')?.status, 'pending');
  assert.ok(!r.task.steps.some((s) => s.status === 'running'));
});
test('invalid depth or extra allocation fails before model access', async (t) => {
  const outputDirectory = await temp(t);
  let calls = 0;
  const base = {
    input: '查阅',
    texts,
    outputDirectory,
    request: async () => {
      calls++;
      return { content: '' };
    },
  };
  await assert.rejects(runResearch({ ...base, depth: 'unbounded' as any }));
  await assert.rejects(runResearch({ ...base, depth: 'quick', limits: { maxToolCalls: 7 } }));
  assert.equal(calls, 0);
});
test('depth cannot be upgraded when resuming and spent calls remain debited', async (t) => {
  const outputDirectory = await temp(t);
  const ctl = new AbortController();
  const round = await runResearch({
    input: '价格对比',
    texts,
    outputDirectory,
    request: textModel,
    depth: 'quick',
    signal: ctl.signal,
    onEvent: (e) => {
      if (e.type === 'tool_finished') ctl.abort();
    },
  });
  const resume = {
    outputDirectory,
    input: '',
    sessionId: round.sessionId,
    resumeRunId: round.runId,
    request: textModel,
  };
  await assert.rejects(runResearch({ ...resume, depth: 'deep' }));
  const r = await runResearch(resume);
  assert.equal(r.task.depth, 'quick');
  assert.equal(r.task.limits.maxToolCalls, 6);
  assert.equal(r.task.budget.tools, 2);
});
test('deep mode checks an overlooked correction before accepting a preliminary answer', async (t) => {
  const outputDirectory = await temp(t);
  let requests = 0;
  const r = await runResearch({
    input: '查明蓝鲸的最终报价',
    depth: 'deep',
    texts: [{ title: '记录', text: '初报12元。\n\n条款待定。\n\n更正：最终报价36元。' }],
    outputDirectory,
    request: async (req) => {
      requests++;
      const sourceId = JSON.parse(req.messages.find((m) => m.role === 'user')!.content).sources[0].id;
      if (requests === 1)
        return {
          content: '',
          toolCalls: [{ id: 'first', name: 'research_read_evidence', arguments: { sourceId } }],
        };
      const row = JSON.parse(req.messages.filter((m) => m.role === 'tool').at(-1)!.content).records.at(-1);
      return { content: JSON.stringify({ claims: [{ text: row.text, evidenceIds: [row.id] }], gaps: [] }) };
    },
  });
  assert.equal(r.answer, '更正：最终报价36元。');
  assert.equal(r.task.budget.tools, 2);
  assert.equal(r.task.status, 'completed');
  assert.equal(requests, 3);
  assert.equal(r.task.steps.find((s) => s.name === 'challenge')?.status, 'completed');
});
test('explicit deep full coverage continues after premature drafts and honors a user page boundary', async (t) => {
  const outputDirectory = await temp(t);
  for (const full of [true, false]) {
    const r = await runResearch({
      input: full ? '逐段核对全文' : '仅查看第一段，不要通读全文',
      depth: 'deep',
      outputDirectory,
      texts: [{ title: '记录', text: '甲\n\n乙\n\n丙\n\n丁' }],
      request: async (req) => {
        const sourceId = JSON.parse(req.messages.find((m) => m.role === 'user')!.content).sources[0].id;
        const last = req.messages.filter((m) => m.role === 'tool').at(-1);
        if (!last)
          return {
            content: '',
            toolCalls: [{ id: 'start', name: 'research_read_evidence', arguments: { sourceId, fragment: 1 } }],
          };
        const row = JSON.parse(last.content).records[0];
        return { content: JSON.stringify({ claims: [{ text: row.text, evidenceIds: [row.id] }], gaps: [] }) };
      },
    });
    assert.equal(r.task.progress?.read, full ? 4 : 1);
    assert.equal(r.task.steps.find((s) => s.name === 'challenge')?.status, full ? 'completed' : 'skipped');
  }
});
test('supplementary reads cannot use the final model turn or exceed the remaining tool budget', async (t) => {
  const outputDirectory = await temp(t);
  const r = await runResearch({
    input: '通读全文',
    depth: 'deep',
    outputDirectory,
    limits: { maxToolCalls: 2, maxModelRequests: 2 },
    texts: [{ title: '记录', text: '甲\n\n乙\n\n丙\n\n丁' }],
    request: async () => ({ content: JSON.stringify({ claims: [], gaps: ['无结论'] }) }),
  });
  assert.equal(r.task.budget.tools, 2);
  assert.equal(r.task.budget.models, 2);
  assert.equal(r.task.progress?.read, 2);
  assert.equal(r.task.status, 'partial');
  assert.equal(r.task.steps.find((s) => s.name === 'challenge')?.status, 'pending');
});
function paginate(reads: Set<string>): RequestModel {
  return async (r) => {
    const sourceId = JSON.parse(r.messages.find((m) => m.role === 'user')!.content).sources[0].id;
    const last = r.messages.filter((m) => m.role === 'tool').at(-1);
    const page = last ? JSON.parse(last.content) : undefined;
    for (const row of page?.records ?? []) reads.add(row.id);
    if (r.finalOnly || (page && !page.hasMore)) {
      const id = page?.records?.at(-1)?.id ?? [...reads].at(-1);
      return { content: JSON.stringify({ claims: [{ text: '末段已核对', evidenceIds: [id] }], gaps: [] }) };
    }
    return {
      content: '',
      toolCalls: [
        {
          name: 'research_read_evidence',
          id: 'page' + reads.size,
          arguments: { sourceId, ...(page?.nextCursor ? { cursor: page.nextCursor } : {}) },
        },
      ],
    };
  };
}
for (const [depth, count] of [
  ['standard', 25],
  ['deep', 61],
] as const) {
  test(depth + ' keeps paging after context pressure without losing citations', async (t) => {
    const outputDirectory = await temp(t),
      reads = new Set<string>();
    const r = await runResearch({
      input: '逐段核对全文，报告最后一段',
      texts: [
        {
          title: '报告',
          text: Array.from({ length: count }, (_, i) => '第' + (i + 1) + '段。' + '记录。'.repeat(13)).join(
            '\n\n',
          ),
        },
      ],
      depth,
      outputDirectory,
      limits: {maxContextTokens: 12000, reservedOutputTokens: 2000},
      request: paginate(reads),
    });
    assert.equal(reads.size, count);
    assert.equal(r.task.status, 'completed');
    assert.equal(r.task.budget.tools, Math.ceil(count / 2));
    assert.equal(r.citedEvidenceIds[0], r.evidence.at(-1)?.id);
    assert.ok(r.task.progress!.compactions > 0);
  });
}
test('quick stops on the tool ceiling and does not claim unread material', async (t) => {
  const outputDirectory = await temp(t),
    seen = new Set<string>();
  const r = await runResearch({
    input: '核对全文',
    texts: [{ title: '文', text: Array.from({ length: 21 }, (_, i) => '测试' + i).join('\n\n') }],
    outputDirectory,
    depth: 'quick',
    request: paginate(seen),
  });
  assert.equal(r.task.budget.tools, 6);
  assert.equal(r.task.status, 'partial');
  assert.match(r.warnings.join(''), /12\/21/);
});
