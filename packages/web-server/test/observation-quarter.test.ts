import assert from 'node:assert/strict';
import test from 'node:test';
import type { DiscoveryJob } from '../../equity-data/src/discovery-types.js';
import type { Signal } from '../../equity-data/src/observation-types.js';
import { newDiscoveryJob } from '../src/discovery-runtime.js';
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
    prior: previous && {
      observationId,
      version: 1,
      jobId: previous.id,
      view: '核查付款是否继续',
      signal: { ...signal, ...conditions },
      nextCheck: '2027-06-30',
      horizonMonths: 12,
      confirmedAt: '2026-12-26',
      gaps: [],
    },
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
