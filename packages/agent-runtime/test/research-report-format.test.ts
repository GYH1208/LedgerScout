import test from 'node:test';
import assert from 'node:assert/strict';
import { readReport } from '../src/research/report.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runResearch } from '../src/research/runtime.js';
import { textModel } from './research-model.js';
import type { RequestModel } from '../src/types.js';

test('a single fenced JSON document retains checked citations, rejecting prose and extra documents', () => {
  const doc = JSON.stringify({ claims: [{ text: '原价续订', evidenceIds: ['e_read', 'e_unread'] }], gaps: [] });
  const wrap = (s: string) => '\x60\x60\x60json\n' + s + '\n\x60\x60\x60';
  const run = (s: string) => readReport(s, new Set(['e_read']), [{ id: 'e_read' }, { id: 'e_unread' }] as any);
  const parsed = run(wrap(doc));
  assert.equal(parsed?.report.answer, '原价续订');
  assert.deepEqual(parsed?.report.citedEvidenceIds, ['e_read']);
  assert.ok(parsed?.warnings.length);
  assert.equal(run('草稿 ' + wrap(doc)), undefined);
  assert.equal(run(wrap(doc) + '\n' + wrap(doc)), undefined);
});

test('a focused order follow-up can cite only the relevant freshly read source, unlike a comparison', async (t) => {
  const outputDirectory = await mkdtemp(join(tmpdir(), 'ls-focused-'));
  t.after(() => rm(outputDirectory, { recursive: true, force: true }));
  const texts = [
    { title: '试点', text: '原试点已经结束。' },
    { title: '订单', text: '订单服务期为一年，没有自动续订。' },
  ];
  const { sessionId } = await runResearch({
    input: '概述两份材料',
    outputDirectory,
    texts,
    request: textModel,
  });
  const request: RequestModel = async (r) => {
    const reply = await textModel(r);
    if (reply.content) {
      const body = JSON.parse(reply.content);
      body.evidenceIds = body.evidenceIds.slice(-1);
      body.answer = '服务期为一年，没有自动续订。';
      reply.content = JSON.stringify(body);
    }
    return reply;
  };
  const follow = await runResearch({
    sessionId,
    outputDirectory,
    request,
    input: '这笔订单的服务期多长，会自动续订吗？',
  });
  assert.equal(follow.task.status, 'completed');
  assert.equal(follow.citedEvidenceIds.length, 1);
  const compare = await runResearch({
    sessionId,
    outputDirectory,
    request,
    input: '这笔订单与原试点有何差异？对比两份材料。',
  });
  assert.equal(compare.task.status, 'partial');
  assert.match(compare.warnings.join(''), /缺少有效引用/);
});

test('a failed draft can be repaired once using only already read evidence and a structured response', async (t) => {
  const outputDirectory = await mkdtemp(join(tmpdir(), 'ls-format-'));
  t.after(() => rm(outputDirectory, { recursive: true, force: true }));
  const calls: Parameters<RequestModel>[0][] = [];
  const request: RequestModel = async (r) => {
    calls.push(r);
    const reply = await textModel(r);
    if (calls.length === 2) return { content: 'invalid draft' };
    return reply;
  };
  const result = await runResearch({
    input: '概述这笔订单',
    outputDirectory,
    request,
    texts: [{ title: '订单', text: '甲方案10元，乙方案20元。' }],
  });
  assert.equal(calls.length, 3);
  assert.equal(calls[2]?.jsonObject, true);
  assert.deepEqual(calls[2]?.tools, []);
  assert.equal(calls[2]?.messages.at(-1)?.role, 'tool');
  assert.equal(result.task.status, 'completed');
});

test('an omitted gaps array can be repaired locally without regenerating grounded claims', async t => {
  const outputDirectory = await mkdtemp(join(tmpdir(), 'ls-claims-'));
  t.after(() => rm(outputDirectory, { recursive: true, force: true }));
  const result = await runResearch({
    input: '查明已付数量及仍缺的材料',
    outputDirectory,
    texts: [{ title: '发货通知', text: '已寄出 84 箱，尚缺付款凭证。' }],
    request: async r => {
      const reply = await textModel(r);
      if (!reply.content) return reply;
      const { evidenceIds } = JSON.parse(reply.content);
      return { content: JSON.stringify({ claims: [{ text: '寄出84箱，仍缺：付款凭证。', evidenceIds }] }) };
    },
  });
  assert.equal(result.answer, '寄出84箱，仍缺：付款凭证。');
  assert.equal(result.task.budget.models, 2);
  assert.equal(result.task.status, 'partial');
  assert.match(result.warnings.join(''), /付款凭证/);
  const parse = (data: unknown) => readReport(JSON.stringify(data), new Set(result.citedEvidenceIds), result.evidence);
  assert.deepEqual(parse({ claims: result.claims?.map(c => ({ ...c, text: '寄出84箱。' })) })?.warnings, []);
  assert.equal(parse({ claims: result.claims, gaps: 'bad' }), undefined);
  assert.equal(parse({ claims: [] }), undefined);
});

test('a continuing term cites both the original provision and its already corroborated amendment', async t => {
  const outputDirectory = await mkdtemp(join(tmpdir(), 'ls-continuity-'));
  t.after(() => rm(outputDirectory, { recursive: true, force: true }));
  const result = await runResearch({
    input: '哪条约定改动了？数据备份周期仍有效吗？',
    outputDirectory,
    texts: [
      { title: '服务约定', text: '原协议约定服务配额16个，数据备份周期30天。' },
      { title: '服务约定', text: '补充协议仅将服务配额改为12个，其余条款继续有效。' },
      { title: '报价', text: '拟改成60天，但未采纳。' },
    ],
    request: async r => {
      const reply = await textModel(r);
      if (!reply.content) return reply;
      const [original, amendment, quote] = JSON.parse(reply.content).evidenceIds;
      return { content: JSON.stringify({ claims: [
        { text: '原协议约定备份周期为30天。', evidenceIds: [original] },
        { text: '备份周期30天，未发生改动。', evidenceIds: [original] },
        { text: '服务配额从16个改为12个，其余条款继续有效。', evidenceIds: [original, amendment] },
        { text: '60天的报价未采纳。', evidenceIds: [quote] },
      ], gaps: [] }) };
    },
  });
  assert.equal(result.task.status, 'completed');
  const [a, b, c] = result.evidence.map(e => e.id);
  assert.deepEqual(result.claims?.map(c => c.evidenceIds), [[a], [a, b], [a, b], [c]]);
  const changed = readReport(JSON.stringify({ claims: [
    { text: '服务配额仍为16个。', evidenceIds: [a] },
    { text: '补充协议修改配额。', evidenceIds: [a, b] },
  ], gaps: [] }), new Set(result.citedEvidenceIds), result.evidence);
  assert.deepEqual(changed?.report.claims?.[0]?.evidenceIds, [a]);
  assert.match(changed?.warnings.join('') ?? '', /条款|变更/);
});

test('a follow-up cannot silently omit a document that changes the order terms', async (t) => {
  const outputDirectory = await mkdtemp(join(tmpdir(), 'ls-amended-'));
  t.after(() => rm(outputDirectory, { recursive: true, force: true }));
  const texts = [
    { title: '订单', text: '原订单约定自动续订。' },
    { title: '变更', text: '修订条款规定到期后不再自动续订。' },
  ];
  const { sessionId } = await runResearch({
    input: '概述两份材料',
    outputDirectory,
    texts,
    request: textModel,
  });
  const request: RequestModel = async (r) => {
    const reply = await textModel(r);
    if (reply.content) {
      const body = JSON.parse(reply.content);
      reply.content = JSON.stringify({
        answer: '该订单会自动续订。',
        evidenceIds: body.evidenceIds.slice(0, 1),
        gaps: [],
      });
    }
    return reply;
  };
  const result = await runResearch({ sessionId, outputDirectory, request, input: '这笔订单会自动续订吗？' });
  assert.equal(result.task.status, 'partial');
  assert.match(result.warnings.join(''), /变更/);
});

test('short text references resolve only to records in the current tool result', async () => {
  const { analysisReferences } = await import('../src/research/context.js');
  const evidence = [{ id: 'e_aabbccdd_read' }, { id: 'e_aabbccdd_missing' }];
  const input = [{ role: 'tool' as const, content: JSON.stringify({ records: [evidence[0]] }) }];
  const { messages, aliases } = analysisReferences(input, evidence, new Set(evidence.map((e) => e.id)));
  const code = JSON.parse(messages[0]!.content).records[0].id;
  assert.equal(aliases.get(code), evidence[0]!.id);
  assert.equal(aliases.size, 1);
  assert.equal(JSON.parse(input[0]!.content).records[0].id, evidence[0]!.id);
});

test('inline citation IDs are removed only for references checked on this claim', () => {
  const a = 'e_12345678_read';
  const b = 'e_87654321_read';
  const aliasA = 'e_r12345678_1';
  const aliasB = 'e_r87654321_2';
  const parse = (text: string, evidenceIds: string[]) => readReport(JSON.stringify({
    claims: [{ text, evidenceIds }], gaps: [],
  }), new Set([a, b]), [{ id: a }, { id: b }] as any, new Map([[aliasA, a], [aliasB, b]]));
  const parsed = parse(`初定12个月（${aliasA}），现为9个月 [${a}, ${aliasB}]（已确认）。`, [aliasA, aliasB]);
  assert.equal(parsed?.report.answer, '初定12个月，现为9个月（已确认）。');
  assert.deepEqual(parsed?.report.citedEvidenceIds, [a, b]);
  assert.equal(parse(`文本中的订单标签（e_widget）不变。`, [a])?.report.answer, '文本中的订单标签（e_widget）不变。');
  assert.equal(parse(`（${aliasA}）`, [aliasA]), undefined);
  assert.deepEqual(parse(`引用（${aliasB}）。`, [a])?.report.citedEvidenceIds, [a]);
});

test('the order prompt distinguishes the subscriber from the payer and cancellation from expiry', async () => {
  const { planPrompt } = await import('../src/research/planning.js');
  const { checkpoint } = await import('./research-support.js');
  const { task, sources } = checkpoint();
  const prompt = planPrompt({ ...task, goal: '核对这笔订单的付费、撤销续订和后续影响' }, sources, []);
  assert.match(prompt, /订阅人.*付款人/);
  assert.match(prompt, /取消续订.*退款.*失效/);
});
