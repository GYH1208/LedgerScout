import assert from 'node:assert/strict';
import test from 'node:test';
import type { DiscoveryJob } from '../../equity-data/src/discovery-types.js';
import type { Signal } from '../../equity-data/src/observation-types.js';
import { newDiscoveryJob } from '../src/discovery-runtime.js';
import { compareEvidence } from '../src/observation-comparison.js';
import { runObservation } from '../src/observation-runtime.js';

const signal: Signal = {
  subject: '甲团队',
  basis: '同一合同和席位下的季度实际付款',
  period: '下季度',
  supports: '实际付款环比上升',
  weakens: '实际付款环比下降',
  ifMissing: '暂缓',
};
const first = '甲团队本合同席位不变，一季度实际付款80元。';
const second = '甲团队本合同席位不变，二季度实际付款100元。';

function priorVersion(previous: DiscoveryJob, conditions: Partial<Signal> = {}) {
  return {
    observationId: 'obs_quarter',
    version: 1,
    jobId: previous.id,
    view: '核查付款是否继续',
    signal: { ...signal, ...conditions },
    nextCheck: '2027-06-30',
    horizonMonths: 12 as const,
    confirmedAt: '2026-12-26',
    gaps: [],
  };
}

async function read(text: string, previous?: DiscoveryJob, conditions: Partial<Signal> = {}) {
  const observationId = 'obs_quarter';
  const baseline = previous?.explore?.roles.business?.findings[0]?.refs[0];
  const job = newDiscoveryJob('explore', {
    question: '核对甲团队的季度实际付款',
    universeVersion: 0,
    members: [],
    companies: [],
    explore: {
      mode: 'verify',
      strategy: 'single',
      observationId,
      notes: [{ title: '账单', text }],
      expectedVersion: previous ? 1 : 0,
      priorJobId: previous?.id,
      baseline,
    },
  });
  const offline = async () => {
    throw Error('unexpected data request');
  };
  await runObservation({
    job,
    previous,
    prior: previous && priorVersion(previous, conditions),
    save: () => {},
    signal: new AbortController().signal,
    secrets: [],
    documents: async () => [],
    reader: { search: offline, read: offline },
    request: async ({ messages }) => {
      if (previous) {
        assert.deepEqual(JSON.parse(messages[1]!.content).prior.baseline, baseline);
        assert.doesNotMatch(messages[1]!.content, /上期私有备注/);
      }
      return {
        content: JSON.stringify({
          decision: 'investigate',
          focus: '先查下一次结算',
          alternative: '也可能是临时需求',
          rationale: '待查合同原件',
          signal,
          pro: [
            {
              attribution: 'unknown',
              inference: '核对实付记录',
              refs: [{ passageId: 'p_1', sentence: 1 }],
            },
          ],
          contra: [],
          gaps: [],
        }),
      };
    },
  });
  assert.equal(job.explore?.outcome, 'draft', job.error);
  assert.equal(job.counts.modelRequests, 1);
  assert.equal(job.counts.dataHttpRequests, 0);
  return job;
}

test('neither direction nor flat is inferred for another subject, metric, period or compound condition', async () => {
  const previous = await read(first);
  for (const conditions of [
    { subject: '乙团队' },
    { subject: '团队' },
    { basis: '同一合同的付费客户数' },
    { basis: '每个席位的支付金额' },
    { period: '下月' },
    { period: '二季度同比' },
    { supports: '付费客户数增加', weakens: '付费客户数下降' },
    { supports: '付费客户数环比增加', weakens: '付费客户数环比下降' },
    { supports: '实际付款同比上升', weakens: '实际付款同比下降' },
    { supports: '实际付款环比上升', weakens: '实际付款同比下降' },
    { supports: '实际付款环比上升且成本下降' },
    { supports: '实际付款环比至少增加一成' },
  ]) {
    for (const text of [second, second.replace('100', '80')]) {
      const job = await read(text, previous, conditions);
      assert.equal(job.explore?.comparison?.direction, 'insufficient', JSON.stringify([conditions, text]));
    }
  }
});

test('both local settlement histories can invalidate a single selected payment without another request', async () => {
  for (const extra of [
    '这笔款项已退费。',
    '该笔款项已全额退款。',
    '上期结算已更正。',
    '收款记录已重述。',
    '已开具贷项通知单。',
    '该笔结算已经冲正。',
    'Credit issued.',
    'Reversed in full.',
    '另有一份账单显示实际付款130元。',
  ]) {
    for (const before of [true, false]) {
      const previous = await read(first + (before ? '\n上期私有备注，' + extra : ''));
      const job = await read(second + (before ? '' : '\n' + extra), previous);
      const result = job.explore!.comparison!;
      assert.ok(
        ['insufficient', 'not-comparable'].includes(result.direction),
        JSON.stringify([before, extra, result])
      );
      assert.equal(result.previous?.quote, first);
    }
  }
});

test('unselected conflicting amounts still matter when either quarter is repeated on the current bill', async () => {
  const previous = await read(first);
  for (const conflict of [first.replace('80', '85'), second.replace('100', '120')]) {
    const job = await read(second + '\n' + conflict, previous);
    assert.equal(job.explore?.comparison?.direction, 'insufficient', conflict);
  }
  const repeated = await read(second + '\n' + first + '\n账单重复列示实际付款100.00元。', previous);
  assert.equal(repeated.explore?.comparison?.direction, 'supports');
  const omitted = await read(first + '\n上期私有备注，另有凭证记载金额为130元。');
  assert.ok(omitted.explore!.passages.every((p) => !p.text.includes('130元')));
  assert.equal((await read(second, omitted)).explore?.comparison?.direction, 'insufficient');
});

test('a separate payer or an explicit zero refund rate does not veto either quarter', async () => {
  for (const [before, after] of [
    ['乙团队本合同席位不变，一季度实际付款60元。', '乙团队本合同席位不变，二季度实际付款60元。'],
    ['乙团队一季度账单已全额退款。', '乙团队二季度账单已全额退款。'],
    ['甲团队四季度账单已全额退款。', '甲团队三季度账单已退款。'],
    ['本季度退款率为零。', '本季度退款率为零。'],
    ['本季度退款率为0%。', '甲团队退款率为 0.00％。'],
    ['本季没有发生退款。', '本季未发生任何退款。'],
  ] as const) {
    const previous = await read(first + '\n' + before);
    const job = await read(second + '\n' + after, previous);
    const result = job.explore!.comparison!;
    assert.equal(result.direction, 'supports', JSON.stringify([before, after, result]));
    assert.equal(result.previous?.quote, first);
    assert.equal(result.current?.quote, second);
  }
});

test('separate named companies and explicit contracts keep independent payment records', async () => {
  for (const [subject, other] of [
    ['云杉科技', '山海科技'],
    ['甲团队合同A', '甲团队合同B'],
  ] as const) {
    const before = subject + '席位不变，一季度实际付款80元。';
    const current = subject + '席位不变，二季度实际付款100元。';
    const previous = await read(before);
    const prior = { subject, basis: '同一席位下的季度实付' };
    const job = await read(current + '\n' + other + '席位不变，二季度实际付款60元。', previous, prior);
    assert.equal(job.explore!.comparison!.direction, 'supports', subject);
    const conflict = await read(current + '\n' + current.replace('100', '60'), previous, prior);
    assert.equal(conflict.explore!.comparison!.direction, 'insufficient', subject);
    const shared = await read(current + '\n' + other + '与' + subject + '二季度账单已全额退款。', previous, prior);
    assert.equal(shared.explore!.comparison!.direction, 'insufficient', subject);
  }
});

test('same-party, joint, and ambiguous adjustments still require reconciliation', async () => {
  const previous = await read(first);
  for (const extra of [
    '甲团队本合同席位不变，二季度实际付款60元。',
    '甲团队二季度账单已全额退款。',
    '本季退款率为0.5%。',
    '本季度退款率为零，但该笔结算已冲销。',
    '同一团队二季度实际付款60元。',
    '乙团队代甲团队二季度实际付款60元。',
    '乙团队的付款记录无误，甲团队二季度账单已全额退款。',
    '乙团队曾经核对，相关账单已退款。',
    '乙团队二季度实际付款100元。该笔款项已退回。',
    '同一合同二季度实付100美元。',
    '甲团队二季度实付100欧元。',
    '甲团队三季度账单注明二季度实付60元。',
    '该款项在三季度已全额退款。',
    '三季度冲销了二季度账单。',
  ]) {
    const job = await read(second + '\n' + extra, previous);
    assert.equal(job.explore!.comparison!.direction, 'insufficient', extra);
  }
});

test('only a conflicting sentence in a current authorized passage can be shown alongside the selected bill', async () => {
  const previous = await read(first);
  for (const extra of [second.replace('100', '60'), '甲团队二季度账单已全额退款。']) {
    const state = (await read(second + '\n' + extra, previous)).explore!;
    const result = state.comparison!;
    assert.equal(result.direction, 'insufficient');
    assert.equal(result.current?.quote, second);
    assert.equal(result.conflict?.quote, extra);
    const passage = state.passages.find((p) => p.id === result.conflict?.passageId);
    assert.ok(passage?.text.includes(extra));
    assert.equal(state.roles.business!.findings[0]!.refs.length, 1);
  }
  const earlier = await read(first + '\n上期私有备注，甲团队一季度已退款。');
  const checked = await read(second, earlier);
  assert.equal(checked.explore!.comparison!.direction, 'insufficient');
  assert.equal(checked.explore!.comparison!.conflict, undefined);
  assert.doesNotMatch(JSON.stringify(checked.explore!.comparison), /私有备注/);
  const removed = await read(second + '\n本期私有备注，另有凭证记载金额为130元。', previous);
  assert.ok(removed.explore!.passages.every((p) => !p.text.includes('130元')));
  assert.equal(removed.explore!.comparison!.direction, 'insufficient');
  assert.equal(removed.explore!.comparison!.conflict, undefined);
  assert.doesNotMatch(JSON.stringify(removed.explore!.comparison), /私有备注|130元/);
});

test('an ambiguous or overlong conflict can veto a comparison without becoming a citation', async () => {
  const previous = await read(first);
  for (const candidate of [
    { id: 'p_1', text: second.replace('100', '60') },
    { id: 'p_2', text: '备注'.repeat(510) + '，该笔账单已冲销。' },
  ]) {
    const job = await read(second, previous);
    const state = job.explore!;
    state.passages.push({ ...state.passages[0]!, ...candidate });
    const result = compareEvidence(job, priorVersion(previous), state.brief!, state.roles.business!.findings, previous);
    assert.equal(result.direction, 'insufficient');
    assert.equal(result.current?.quote, second);
    assert.equal(result.conflict, undefined);
  }
});

test('equivalent actual payment terms and explicit adjacent years preserve the confirmed direction', async () => {
  const previous = await read(first.replace('一季度', '2025 年第四季度'));
  const text = second.replace('二季度实际付款', '2026 Q1 实际支付金额为人民币 ');
  const job = await read(text, previous, {
    subject: '甲团队的季度实付金额',
    basis: '同一合同下的实付金额',
    supports: '实付金额较上一季度减少',
    weakens: '实际支付额比上季增加',
  });
  assert.equal(job.explore?.comparison?.direction, 'weakens');
  const earlier = await read(first + '无退款。');
  const unchanged = await read(second.replace('100', '80'), earlier, {
    supports: '环比增长',
    weakens: '环比减少',
  });
  assert.equal(unchanged.explore?.comparison?.direction, 'flat');
});
