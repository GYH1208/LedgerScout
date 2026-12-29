import assert from 'node:assert/strict';
import test from 'node:test';
import type { DiscoveryJob } from '../../equity-data/src/discovery-types.js';
import type { Signal } from '../../equity-data/src/observation-types.js';
import { newDiscoveryJob } from '../src/discovery-runtime.js';
import { compareEvidence } from '../src/observation-comparison.js';
import { projection } from '../src/observation-routes.js';
import type { DiscoveryStore } from '../src/discovery-store.js';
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
      assert.equal(job.explore?.comparison?.amounts, undefined);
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
    assert.equal(result.conflictPeriod, 'current');
    assert.equal(result.amounts, undefined);
    const passage = state.passages.find((p) => p.id === result.conflict?.passageId);
    assert.ok(passage?.text.includes(extra));
    assert.equal(state.roles.business!.findings[0]!.refs.length, 1);
  }
  const earlier = await read(first + '\n上期私有备注，甲团队一季度已退款。');
  const checked = await read(second, earlier);
  assert.equal(checked.explore!.comparison!.direction, 'insufficient');
  assert.equal(checked.explore!.comparison!.conflict, undefined);
  assert.equal(checked.explore!.comparison!.conflictPeriod, 'previous');
  assert.equal(checked.explore!.comparison!.amounts, undefined);
  assert.doesNotMatch(JSON.stringify(checked.explore!.comparison), /私有备注/);
  const removed = await read(second + '\n本期私有备注，另有凭证记载金额为130元。', previous);
  assert.ok(removed.explore!.passages.every((p) => !p.text.includes('130元')));
  assert.equal(removed.explore!.comparison!.direction, 'insufficient');
  assert.equal(removed.explore!.comparison!.conflict, undefined);
  assert.equal(removed.explore!.comparison!.conflictPeriod, 'current');
  assert.equal(removed.explore!.comparison!.amounts, undefined);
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
  assert.deepEqual(job.explore?.comparison?.amounts, {
    unit: '元',
    previous: { period: '2025 年第 4 季度', amount: '80' },
    current: { period: '2026 年第 1 季度', amount: '100' },
    delta: '20',
    percent: '25',
  });
  const earlier = await read(first + '无退款。');
  const unchanged = await read(second.replace('100', '80'), earlier, {
    supports: '环比增长',
    weakens: '环比减少',
  });
  assert.equal(unchanged.explore?.comparison?.direction, 'flat');
  assert.equal(unchanged.explore?.comparison?.amounts?.delta, '0');
  assert.equal(unchanged.explore?.comparison?.amounts?.percent, '0');
});

test('verified amount pairs preserve exact decimal deltas and never imply growth from a zero baseline', async () => {
  const previous = await read(first.replace('80元', '1.2001万元'));
  const reduced = await read(second.replace('100元', '1.2000万元'), previous);
  const amounts = reduced.explore?.comparison?.amounts;
  assert.equal(amounts?.unit, '万元');
  assert.equal(amounts?.previous.period, '第 1 季度');
  assert.equal(amounts?.delta, '-0.0001');
  assert.ok(Number(amounts?.percent) < 0);
  const zero = await read(first.replace('80', '0'));
  const comparison = (await read(second, zero)).explore!.comparison!;
  assert.equal(comparison.amounts?.delta, '100');
  assert.equal(comparison.amounts?.percent, null);
  for (const invalid of [
    second.replace('100元', '100美元'),
    second.replace('二季度', '三季度'),
    second + '口径变更，范围不可比。',
    second + '该笔款项已退回。',
  ]) {
    assert.equal((await read(invalid, zero)).explore?.comparison?.amounts, undefined, invalid);
  }
});

test('old comparisons can gain a chart on read only when the original pair and direction still verify', async () => {
  const previous = await read(first);
  const current = await read(second, previous);
  const store = {
    job: () => previous,
    observations: { version: () => priorVersion(previous) },
  } as unknown as DiscoveryStore;
  const comparison = current.explore!.comparison!;
  const expected = comparison.amounts;
  delete comparison.amounts;
  const projected = () => (projection(current, store) as DiscoveryJob).explore!.comparison!;
  assert.deepEqual(projected().amounts, expected);
  assert.equal(comparison.amounts, undefined);
  comparison.direction = 'weakens';
  assert.equal(projected().amounts, undefined);
  comparison.direction = 'supports';
  current.input.explore!.notes[0]!.text += '该款项已全额退款。';
  assert.equal(projected().amounts, undefined);
  assert.equal(projected().current?.quote, second);
  comparison.direction = 'insufficient';
  comparison.amounts = expected;
  assert.equal(projected().amounts, undefined);
  assert.equal(comparison.amounts, expected);
});

test('a rejected debit or a zero bank receipt vetoes a purported positive payment', async () => {
  const previous = await read(first);
  for (const line of [
    '甲团队本合同本季仅有这笔扣款申请，银行拒绝执行，商户最终入账为零，季内未再发起扣款。',
    '甲团队二季度银行拒绝执行扣款申请。',
    '该笔扣款申请遭银行驳回。',
    '商户最终入账为零。',
    '银行对账显示实际入账 0.00 元。',
    '该笔交易未入账。',
    '乙团队本合同二季度扣款失败，甲团队本合同也被银行拒付。',
    '乙团队本合同二季度扣款失败，甲团队最终入账为零。',
  ]) {
    const { comparison, brief } = (await read(second + line, previous)).explore!;
    assert.equal(comparison?.direction, 'insufficient', line);
    assert.equal(comparison.amounts, undefined);
    assert.equal(comparison.conflictPeriod, 'current');
    assert.equal(comparison.conflict?.quote, line);
    assert.equal(brief?.decision, 'defer');
    assert.doesNotMatch(brief.rationale, /实付金额增加/);
  }
  const old = await read(first + '上期私有备注，银行拒绝执行扣款。');
  const result = (await read(second, old)).explore!.comparison!;
  assert.equal(result.conflictPeriod, 'previous');
  assert.equal(result.conflict, undefined);
  assert.doesNotMatch(JSON.stringify(result), /私有备注/);
});

test('unrelated denials, negative statements and corroborated zero receipts do not veto a valid pair', async () => {
  const previous = await read(first);
  for (const line of [
    '银行未拒绝执行扣款。',
    '银行拒绝执行提高授信额度的申请。',
    '本期拒付率为零。',
    '乙团队二季度扣款被银行拒绝。',
    '另一客户北湾团队本合同二季度扣款失败，银行拒绝执行，商户最终入账为零。',
    '乙团队本合同二季度扣款申请遭银行驳回，未到账。',
    '本期扣款失败率为零。',
    '本期无拒付、无退款。',
    '甲团队三季度银行拒绝执行扣款。',
  ]) {
    const result = (await read(second + line, previous)).explore!.comparison!;
    assert.equal(result.amounts?.delta, '20', line);
  }
  const zero = await read(first.replace('80', '0') + '该笔商户最终入账为零。');
  assert.equal((await read(second, zero)).explore!.comparison?.amounts?.percent, null);
});

test('a saved chart cannot restore a rejected settlement when reopened', async () => {
  const previous = await read(first);
  const job = await read(second, previous);
  const store = { job: () => previous, observations: { version: () => priorVersion(previous) } } as unknown as DiscoveryStore;
  job.input.explore!.notes[0]!.text += '核账员的内部记录，银行拒绝执行扣款。';
  const history = structuredClone(job.explore);
  const shown = (projection(job, store) as DiscoveryJob).explore!;
  assert.equal(shown.comparison?.direction, 'insufficient');
  assert.equal(shown.comparison.amounts, undefined);
  assert.equal(shown.brief?.decision, 'defer');
  assert.doesNotMatch(JSON.stringify(shown), /核账员|实付金额增加/);
  assert.deepEqual(job.explore, history);
});
