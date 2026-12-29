import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { runResearch } from '../src/research/runtime.js';
import { ResearchStore } from '../src/research/store.js';

const ledger = [
  { title: '发货台账', text: '项目：西区。\n发出数量：118 件\n交付数量：118 件' },
  { title: '客户台账', text: '项目：西区。\n发出数量：118 件\n交付数量：109 件' },
];
const agreed = '发出数量双方均为118件，一致。';
const conflict = '交付数量，发货台账118件，客户台账109件，冲突。';

async function compare(
  t: TestContext, answers: (string | { raw: string })[], texts = ledger, readFirst = false, followUp = '',
) {
  const outputDirectory = await mkdtemp(join(tmpdir(), 'ls-comparison-'));
  t.after(() => rm(outputDirectory, { recursive: true, force: true }));
  const result = await runResearch({
    outputDirectory,
    input: '交叉核验同一项目的“发出数量”和“交付数量”，逐项回答各方原值和判断。' + followUp,
    texts,
    request: async (request) => {
      const tool = request.messages.find((m) => m.role === 'tool');
      if (!tool) return {
        content: '',
        toolCalls: [{ id: 'check', name: 'cross_check_evidence', arguments: { fields: ['发出数量', '交付数量'] } }],
      };
      const evidenceIds = request.messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content).records[0].id);
      const rawCount = answers.some(a => typeof a !== 'string') ? texts.length : Number(readFirst);
      if (rawCount && evidenceIds.length === 1) {
        const sources = JSON.parse(request.messages.find(m => m.role === 'user')!.content).sources;
        return { content: '', toolCalls: texts.slice(0, rawCount).map((_, i) => ({
          id: 'read' + i, name: 'research_read_evidence', arguments: { sourceId: sources[i].id },
        })) };
      }
      const claims = answers.map(a => typeof a === 'string' ?
        { text: a, evidenceIds } : { text: a.raw, evidenceIds: evidenceIds.slice(1) });
      return { content: JSON.stringify({ claims, gaps: [] }) };
    },
  });
  const restored = await new ResearchStore(outputDirectory, result.sessionId).loadLatest();
  assert.deepEqual(restored?.claims, result.claims);
  return result;
}

test('spacing and decimal presentation do not create duplicate original values', async t => {
  const answers = [agreed, conflict.replace('109件', '109.00 件')];
  const result = await compare(t, answers);
  assert.deepEqual(result.claims?.map(c => c.text), answers);
  assert.equal(result.task.status, 'completed');
});

test('the same value in another field or source does not fill in a missing original', async t => {
  const result = await compare(t, ['发出数量发货台账118 件。', '发出数量一致。', '交付数量客户台账109 件，冲突。']);
  assert.deepEqual(result.claims?.slice(3).map(c => c.text), [
    '客户台账 · 发出数量 118 件',
    '发货台账 · 交付数量 118 件',
  ]);
});

test('swapped original values and changed units do not pass under a correct verdict', async t => {
  for (const text of ['交付数量，发货台账109件，客户台账118件，冲突。', conflict.replace('109件', '109元')]) {
    const result = await compare(t, [agreed, text]);
    assert.equal(result.task.status, 'partial');
    assert.match(result.warnings.join(''), /原值|单位/);
  }
});

test('supplemented originals retain distinct sources even when the titles are identical', async t => {
  const texts = ledger.map(entry => ({ ...entry, title: '台账' }));
  const result = await compare(t, [agreed, '交付数量有冲突。'], texts);
  assert.equal(result.task.status, 'completed');
  const originals = result.claims!.slice(2).map(c => c.text.split(' · ')[0]);
  assert.equal(new Set(originals).size, 2);
});

test('a verified difference cannot substitute for an omitted identical operand', async t => {
  const texts = [ledger[0]!, { ...ledger[1]!, text: ledger[1]!.text.replace('109', '59') }];
  const result = await compare(t, [agreed, '交付数量一份记录118件，双方有冲突，相差59件。'], texts);
  assert.equal(result.task.status, 'completed');
  assert.match(result.answer, /客户台账 · 交付数量 59 件/);
});

test('agreement and disagreement stay with their own fields, even within one claim', async t => {
  const negative = conflict.replace('冲突', '不一致');
  for (const answers of [[agreed, negative], [agreed + negative], [agreed.replace('一致', '没有冲突'), negative]]) {
    const result = await compare(t, answers);
    assert.deepEqual(result.task.assessment?.checks, ['一致', '冲突']);
    assert.deepEqual(result.task.assessment?.gaps, []);
    assert.equal(result.task.budget.models, 2);
  }
});

test('a matching word elsewhere cannot hide swapped field verdicts', async t => {
  const result = await compare(t, [agreed.replace('一致', '冲突'), conflict.replace('冲突', '一致')]);
  assert.equal(result.task.status, 'partial');
  assert.match(result.warnings.join(''), /核验结果不符/);
});

test('a verdict before the field in a new sentence cannot contaminate the prior field', async t => {
  const result = await compare(t, [agreed, conflict, '发出数量无分歧。应进一步核实的是存在分歧的“交付数量”。']);
  assert.equal(result.task.status, 'completed');
  assert.equal(result.task.budget.models, 2);
});

test('a same-field difference is supported by the paired original values and their units', async t => {
  const result = await compare(t, [agreed, conflict + '相差 9 件。']);
  assert.equal(result.task.status, 'completed');
  assert.equal(result.task.budget.models, 2);
  assert.deepEqual(result.task.assessment?.gaps, []);
  assert.equal(result.citedEvidenceIds.length, 1);
  const proof = result.evidence.find(e => e.id === result.claims![1]!.evidenceIds[0]);
  assert.equal(proof?.calculation?.inputs?.length, 2);
});

test('the difference uses exact decimals and does not cross scopes or select among three sources', async t => {
  const decimal = ledger.map(({ title, text }) => ({
    title, text: text.replace(/交付数量：\d+ 件/, '交付数量：' + (title === '发货台账' ? '1.20' : '0.9') + ' 吨'),
  }));
  const answers = [agreed, '交付数量为1.2吨和0.90吨，差值为0.3吨，冲突。'];
  assert.equal((await compare(t, answers, decimal)).task.status, 'completed');
  const other = { title: '核算台账', text: decimal[0]!.text.replace('西区', '东区') };
  const crossScope = await compare(t, [agreed, answers[1]!.replace('冲突', '口径不同')], [other, decimal[1]!]);
  assert.match(crossScope.warnings.join(''), /差额|数字/);
  const third = { title: '核算台账', text: decimal[0]!.text.replace('1.20', '1.05') };
  assert.match((await compare(t, answers, [...decimal, third])).warnings.join(''), /差额|数字/);
});

test('difference checks reject cross-field, wrong-unit and unrelated quantities even if the number appears elsewhere', async t => {
  for (const text of ['相差118件。', '相差9人。', '发出数量相差9件。', '相差9件，另有9件损耗。']) {
    const result = await compare(t, [agreed, conflict + text]);
    assert.equal(result.task.status, 'partial', text);
    assert.match(result.warnings.join(''), /数字|差额/);
  }
});

test('unsupported explanations of a discrepancy cannot pass as verified inferences', async t => {
  const result = await compare(t, [agreed, conflict, '推断：交付数量的冲突属于验收口径差异，应调取原始单据。']);
  assert.equal(result.task.assessment?.sufficient, false);
  assert.match(result.warnings.join(''), /原因|归因/);
  assert.doesNotMatch(result.answer, /冲突属于验收口径差异/);
  const cautious = await compare(t, [agreed, conflict, '交付数量的冲突原因不明，需核实双方口径是否一致。']);
  assert.equal(cautious.task.status, 'completed');
});

test('only the cited passage can supply a documented reason for the disagreement', async t => {
  const reason = '交付数量冲突源于漏记调拨件。';
  const texts = [{ ...ledger[0]!, text: ledger[0]!.text + '。' + reason }, ledger[1]!];
  const answers = [agreed, conflict + reason];
  const receiptOnly = await compare(t, answers, texts);
  assert.doesNotMatch(receiptOnly.answer, /漏记调拨件/);
  const supported = await compare(t, answers, texts, true);
  assert.equal(supported.task.status, 'completed');
  assert.match(supported.answer, /漏记调拨件/);
});

test('a suggested follow-up record does not establish what that record can resolve', async t => {
  const ask = '哪项还需要调取验收表核对？';
  const answers = [agreed, conflict, '需要调取验收表核对的是发出数量。验收表只记发出数量。'];
  const result = await compare(t, answers, ledger, false, ask);
  assert.equal(result.task.status, 'completed');
  assert.match(result.answer, /交付数量[^。]*需.*核/);
  assert.doesNotMatch(result.answer, /验收表只记/);
  assert.match(result.answer, /未说明.*验收表/);
  const documented = [{ ...ledger[0]!, text: ledger[0]!.text + '。验收表只记发出数量。' }, ledger[1]!];
  const supported = await compare(t, answers, documented, true, ask);
  assert.match(supported.answer, /验收表只记发出数量/);
});

test('a disclaimer at the end cannot validate an unsupported assertion about an absent record', async t => {
  const ask = '哪项还需要调取验收表核对？';
  const claim = '验收表不含交付数量，无法用于核实。以上为推断，所引材料未说明验收表的内容。';
  const missing = [{ ...ledger[0]!, text: ledger[0]!.text + '。附件未提供验收表。' }, ledger[1]!];
  for (const [texts, read] of [[ledger, false], [missing, true]] as const) {
    const result = await compare(t, [agreed, conflict, claim], texts, read, ask);
    assert.equal(result.task.status, 'completed');
    assert.doesNotMatch(result.answer, /验收表不含/);
    assert.match(result.answer, /未说明.*验收表/);
  }
  const cautious = '材料未说明验收表的内容。若其中记载了交付数量，可据此进一步核实。';
  const result = await compare(t, [agreed, conflict, cautious], ledger, false, ask);
  assert.equal(result.claims?.at(-1)?.text, cautious);
});

test('mixed raw and comparison citations produce one grounded follow-up for the disputed field', async t => {
  const ask = '哪项还需要调取验收表核对？';
  const unsupported = '推断：要调取验收表核对的是发出数量。验收表通常不能核实交付数量。';
  for (const advice of [unsupported, { raw: unsupported }]) {
    const result = await compare(t, [
      agreed, conflict, { raw: '两份台账没有提到验收表。' }, advice,
      '交付数量的118件和109件仍待核实，无法判定哪方正确。',
    ], ledger, false, ask);
    assert.equal(result.task.status, 'completed');
    assert.equal(result.claims?.length, 3);
    assert.equal(result.claims?.[0]?.text, agreed);
    assert.equal(result.claims?.[1]?.text, conflict);
    assert.match(result.claims![2]!.text, /交付数量.*核实.*未说明.*验收表/);
    assert.doesNotMatch(result.answer, /通常不能核实|核对的是发出数量/);
    assert.equal(result.citedEvidenceIds.length, 3);
    assert.equal(result.task.budget.models, 3);
  }
});

test('combining duplicate follow-ups preserves independently cited facts', async t => {
  const detail = '发货台账明确按出库时间登记。';
  const texts = [{ ...ledger[0]!, text: ledger[0]!.text + '。' + detail }, ledger[1]!];
  const result = await compare(t, [
    agreed, conflict, '验收表一般只能确认发出数量。', '交付数量仍待核实。' + detail,
  ], texts, true, '哪项还需要调取验收表核对？');
  assert.equal(result.task.status, 'completed');
  assert.ok(result.answer.includes(detail));
  assert.doesNotMatch(result.answer, /一般只能/);
});

test('a refused tool call explains an early finish separately from evidence gaps', async t => {
  const outputDirectory = await mkdtemp(join(tmpdir(), 'ls-tool-budget-'));
  t.after(() => rm(outputDirectory, { recursive: true, force: true }));
  for (const count of [1, 2, 3]) {
    const result = await runResearch({
      outputDirectory,
      input: '检索终审数量',
      texts: [{ title: '台账', text: '初核58箱。\n\n终审56箱。\n\n已归档。' }],
      limits: { maxToolCalls: 2 },
      request: async request => {
        const sourceId = JSON.parse(request.messages.find(m => m.role === 'user')!.content).sources[0].id;
        const pages = request.messages.filter(m => m.role === 'tool');
        if (!request.finalOnly) return {
          content: '',
          toolCalls: (count === 3 ? [1, 2, 3] : pages.length ? [2, 3].slice(0, count) : [1]).map(fragment => ({
            id: 'part' + fragment, name: 'research_read_evidence', arguments: { sourceId, fragment },
          })),
        };
        const evidenceIds = [JSON.parse(pages[1]!.content).records[0].id];
        return { content: JSON.stringify({ claims: [{ text: '终审56箱。', evidenceIds }], gaps: [] }) };
      },
    });
    assert.equal(result.task.budget.tools, 2);
    assert.equal(result.task.status, count === 1 ? 'completed' : 'partial');
    assert.equal(result.task.assessment?.sufficient, true);
    assert.deepEqual(result.task.assessment?.gaps, []);
    assert.equal(result.warnings.filter(w => /工具.*上限/.test(w)).length, count === 1 ? 0 : 1);
  }
});
