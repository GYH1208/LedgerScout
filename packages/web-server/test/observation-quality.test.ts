import test from 'node:test';
import assert from 'node:assert/strict';
import type { RequestModel } from '../../agent-runtime/src/types.js';
import type { ObservationVersion, Ref, Signal } from '../../equity-data/src/observation-types.js';
import type { DiscoveryJob } from '../../equity-data/src/discovery-types.js';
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
const receipt = '甲团队本合同席位不变，一季度实际付款80元。';
const current = '甲团队本合同席位不变，二季度实际付款100元。';
const finding = (inference: string, sentence = 1) => ({
  attribution: 'customer',
  inference,
  refs: [{ passageId: 'p_1', sentence }],
});
const answer = (inference = '本期付款可作为复核依据。') => ({
  decision: 'investigate',
  focus: '先查续付。',
  claim: '同一合同的额外付费可能持续。',
  alternative: '可能只因临时需求。',
  rationale: '已有实付记录。',
  signal,
  pro: [finding(inference)],
  contra: [],
  gaps: ['还需核对需求是否持续。'],
});
type Options = {
  reply?: object;
  previous?: DiscoveryJob;
  baseline?: Ref;
  strategy?: 'roles' | 'single';
  inspect?: (payload: any) => void;
  priorSignal?: Signal;
  business?: string;
};
async function evaluate(
  text: string,
  {
    reply = answer(),
    previous,
    baseline,
    strategy = 'single',
    inspect,
    priorSignal = signal,
    business = '已记录付款。',
  }: Options = {}
) {
  const job = newDiscoveryJob('explore', {
    members: [],
    companies: [],
    universeVersion: 0,
    question: '甲团队新增付款能持续吗？',
    explore: {
      mode: 'verify',
      strategy,
      observationId: 'obs_test',
      expectedVersion: previous ? 1 : 0,
      priorJobId: previous?.id,
      notes: [{ title: '甲团队账单', text }],
      baseline,
    },
  });
  const prior: ObservationVersion | undefined = previous && {
    observationId: 'obs_test',
    version: 1,
    jobId: previous.id,
    view: '跟踪实际付款变化',
    signal: priorSignal,
    nextCheck: '2099-07-01',
    horizonMonths: 12,
    confirmedAt: new Date().toISOString(),
    gaps: [],
  };
  const request: RequestModel = async ({ messages }) => {
    const data = JSON.parse(messages[1]!.content);
    inspect?.(data);
    const content =
      data.role === 'single'
        ? reply
        : data.role === 'synthesis'
          ? { ...reply, pro: ['business:0'] }
          : {
              findings: data.role === 'business' ? [finding(business)] : [],
              hypothesis: '需要验证持续性。',
              gaps: [],
            };
    return { content: JSON.stringify(content) };
  };
  const forbidden = async () => {
    throw Error('unexpected data request');
  };
  return runObservation({
    job,
    request,
    signal: new AbortController().signal,
    save: () => {},
    secrets: [],
    documents: async () => [],
    reader: { search: forbidden, read: forbidden },
    prior,
    previous,
  });
}

test('one request verifies local full sentence ids, separates a testable claim from the action, and preserves both sides', async () => {
  const refund = '该笔款项随后已全额退款。';
  const data = { ...answer(), decision: 'defer', contra: [finding('已退回，不能视为留存。', 2)] };
  const job = await evaluate(receipt + refund, { reply: data });
  assert.equal(job.status, 'completed', job.error);
  assert.equal(job.counts.modelRequests, 1);
  assert.equal(job.explore?.brief?.claim, data.claim);
  assert.equal(job.explore?.roles.business?.findings[0]?.refs[0]?.quote, receipt);
  assert.equal(job.explore?.roles.challenge?.findings[0]?.refs[0]?.quote, refund);
  assert.equal(job.explore?.stage, 'done');
  for (const bad of [{ sentence: 3 }, { sentence: 1, quote: '编造' }, { sentence: 0 }, { sentence: 1.5 }]) {
    const v = await evaluate(receipt, {
      reply: { ...answer(), pro: [{ ...finding('已付款。'), refs: [{ passageId: 'p_1', ...bad }] }] },
    });
    assert.equal(v.status, 'failed');
    assert.equal(v.explore?.brief, undefined);
  }
});
test('unsupported profit assertions fail while negatives, forecasts and scoped paraphrases survive', async () => {
  for (const text of [
    '测试服务商已经盈利。',
    '测试服务商已扭亏为盈。',
    '测试服务商的毛利率提高三个百分点。',
    '测试服务商已经赚到了钱。',
    '测试服务商的净利润为负。',
    '测试服务商毛利率翻了一番。',
  ]) {
    for (const reply of [answer(text), { ...answer(), claim: text }, { ...answer(), rationale: text }]) {
      assert.equal((await evaluate(receipt, { reply })).status, 'failed', text);
    }
  }
  for (const [source, text] of [
    [receipt, '不太可能直接带来服务商层面的收入增长。'],
    ['渠道预计下一季利润改善。', '渠道预计交付量增长会带来下一季利润改善。'],
    ['本季集团营收同比增长 18%，主要来自硬件。', '集团营收增长主要来自硬件。'],
    [receipt, '未显示单客户收入改善。'],
  ] as const) {
    assert.equal((await evaluate(source, { reply: answer(text) })).status, 'completed', text);
  }
});
test('only explicitly selected earlier evidence reaches a decision and only comparable facts determine direction', async () => {
  for (const [amount, direction] of [
    ['80元', 'supports'],
    ['120元', 'weakens'],
    ['100元', 'flat'],
    ['金额未披露', 'insufficient'],
  ] as const) {
    const quote = receipt.replace('80元', amount);
    const previous = await evaluate(quote);
    const baseline = { passageId: 'p_1', quote };
    for (const strategy of ['roles', 'single'] as const) {
      const seen: any[] = [];
      const job = await evaluate(current, { previous, baseline, strategy, inspect: (d) => seen.push(d) });
      assert.equal(
        job.explore?.comparison?.direction,
        direction,
        JSON.stringify([job.error, job.explore?.comparison])
      );
      assert.deepEqual(seen.at(-1).prior.baseline, baseline);
      for (const d of seen.slice(0, -1)) assert.equal(d.prior, undefined);
      assert.equal(job.explore?.comparison?.previous?.quote, quote);
      assert.equal(job.explore?.comparison?.current?.quote, current);
    }
  }
  const previous = await evaluate(receipt);
  const baseline = { passageId: 'p_1', quote: receipt };
  const noOpt = await evaluate(current, {
    previous,
    inspect: (d) => assert.equal(JSON.stringify(d).includes(receipt), false),
  });
  assert.equal(noOpt.explore?.comparison?.direction, 'insufficient');
  const forged = await evaluate(current, {
    previous,
    baseline: { ...baseline, quote: '未引用的其他原文。' },
  });
  assert.equal(forged.status, 'failed');
  assert.equal(forged.counts.modelRequests, 0);
  for (const text of [
    current.replace('甲团队', '乙团队'),
    current.replace('二季度', '一季度'),
    current.replace('元', '美元'),
    current + '口径变更，范围不可比。',
  ]) {
    const job = await evaluate(text, { previous, baseline });
    assert.ok(['not-comparable', 'insufficient'].includes(job.explore?.comparison?.direction ?? ''), text);
  }
  const unsupported = await evaluate(receipt + '二季度口径变更，付款不可比。', {
    previous,
    baseline,
    reply: { ...answer(), rationale: '环比付款上升，旧判断得到加强。' },
  });
  assert.equal(unsupported.status, 'failed');
  assert.equal(unsupported.explore?.brief, undefined);
});
test('local contribution arithmetic needs signed evidence for each same-scope item and never estimates net profit', async () => {
  const money = '本季 AI 视频产品新增实收 120 万元，对应新增推理费用 95 万元、新增人工审核费用 40 万元。';
  const scope = '新增实收无退款，以上三项覆盖相同一批客户。';
  const reply = { ...answer(), pro: [finding('需核查新增费用。'), finding('同批客户。', 2)] };
  const v = await evaluate(money + scope, { reply });
  assert.match(v.explore?.brief?.calculation?.expression ?? '', /−15 万元/);
  assert.equal(v.explore?.brief?.calculation?.refs.length, 2);
  assert.match(v.explore?.brief?.signal.basis ?? '', /同批|同一批/);
  assert.match(v.explore?.brief?.signal.supports ?? '', /差额|支出/);
  assert.ok(v.explore?.brief?.reviewNote);
  for (const text of [
    money + '口径不同，客户范围变更。',
    money.replace('95 万元', '95 元') + scope,
    money.replace('40 万元', '40 万元/人') + scope,
    money.replace('新增实收', '预计新增实收') + scope,
    money + '以上三项不是同一批客户。',
    money.replace('对应', '对应上季度') + scope,
    money.replace('人工审核', '人均人工审核') + scope,
    money + scope + '该笔款项次日全额退费。',
    money.replace('40 万元', '40 万元至80万元') + scope,
  ]) {
    assert.equal((await evaluate(text, { reply })).explore?.brief?.calculation, undefined);
  }
});

test('denial of supporting evidence and an unanswered question do not assert a financial result', async () => {
  for (const inference of [
    '缺乏单客户收入改善的凭据。',
    '没有证据能说明谁赚到钱。',
    '毛利改善依赖算力与审核成本压降。',
  ]) {
    const job = await evaluate(receipt, { reply: answer(inference) });
    assert.equal(job.status, 'completed', inference);
  }
  for (const inference of ['客户已经赚到钱。', '缺乏成本数据但利润增长。', '虽然没有证据但已盈利。']) {
    assert.equal((await evaluate(receipt, { reply: answer(inference) })).status, 'failed', inference);
  }
});
test('only empty or identical copies of nested signal fields may be ignored in a model answer', async () => {
  for (const supports of ['无', signal.supports, '', null, '模型声称已盈利。']) {
    const job = await evaluate(receipt, { reply: { ...answer(), supports, weakens: '无' } });
    if (supports === '模型声称已盈利。') assert.equal(job.status, 'failed');
    else {
      assert.equal(job.status, 'completed');
      assert.deepEqual(job.explore?.brief?.signal, signal);
    }
  }
});

test('same-price renewals track paid retention, never infer extra fees from them alone', async () => {
  const original = '同批客户按年度合同续费并实际付款，单价与去年相同。';
  const v = await evaluate(original + '另一家未续费，改为免费工具。', {
    reply: { ...answer(), rationale: '续费证明增量实付。', contra: [finding('有退出者。', 2)] },
  });
  const brief = v.explore?.brief!;
  assert.match(brief.reviewNote ?? '', /续费/);
  assert.doesNotMatch(brief.rationale, /证明增量/);
  assert.match(brief.signal.basis, /同批|同一批/);
  assert.match(brief.signal.period, /下/);
  assert.match(brief.signal.weakens, /退出|减少|流失/);
  for (const s of ['客户未续费，单价与去年相同。', '客户预计续费，单价与去年相同。']) {
    const job = await evaluate(s, { reply: { ...answer(), decision: 'defer' } });
    assert.equal(job.explore?.brief?.reviewNote, undefined);
  }
});
test('never turn a conditional amount into a fact or a cancelled payment into proof', async () => {
  const job = await evaluate('如果公司全部客户续约，利润增长 20%。', { reply: answer('利润增长 20%。') });
  assert.equal(job.status, 'failed');
  const invalid = await evaluate('该笔付款已全额撤销。');
  assert.notEqual(invalid.explore?.brief?.decision, 'investigate');
});
test('an unsupported trend is rejected before freezing a role for resume', async () => {
  const previous = await evaluate(receipt);
  const job = await evaluate(current, { previous, strategy: 'roles', business: '实际付款环比增加。' });
  assert.equal(job.status, 'failed');
  assert.equal(job.explore?.stage, 'business');
  assert.equal(job.counts.modelRequests, 2);
  assert.equal(job.explore?.roles.business, undefined);
});

test('a negated, partial, hypothetical or unrelated refund cannot cancel a cited payment', async () => {
  for (const note of [
    '该笔款项并未全额退款。',
    '该笔款项只有部分已退回。',
    '该笔款项如果全额退款会另作登记。',
    '随后另一位客户已全额退款。',
  ]) {
    const job = await evaluate(receipt + note);
    assert.equal(job.explore?.brief?.decision, 'investigate', note);
    assert.equal(job.explore?.brief?.reviewNote, undefined, note);
  }
  for (const join of ['', '\n']) {
    const job = await evaluate(receipt + join + '该笔款项随后已全额退款。');
    assert.equal(job.explore?.brief?.decision, 'defer');
    assert.ok(job.explore?.brief?.reviewNote);
  }
});

test('local economics never rewrites a conditional renewal or ambiguous receipt as an observed result', async () => {
  for (const quote of [
    '如果客户已经续费并实际付款，单价与去年相同。',
    '客户已续费但尚未实际支付，单价与去年相同。',
    '客户续费并实际付款，单价与去年相同，另已加购席位。',
  ]) {
    const job = await evaluate(quote);
    assert.equal(job.explore?.brief?.reviewNote, undefined, quote);
  }
  const ambiguous =
    '甲产品本季新增实收 90 万元，乙产品本季新增实收 120 万元，对应新增推理费用 95 万元。以上两项覆盖同一批客户。';
  assert.equal((await evaluate(ambiguous)).explore?.brief?.calculation, undefined);
});

test('a new payment weakens a no-payment hypothesis even when it warrants more research', async () => {
  const supports = '继续停留在包年额度内，没有额外付费。';
  const weakens = '出现超额后单独结算且未撤销的实付凭据。';
  const claim = '我怀疑客户尚未形成可验证的增量实付。';
  const reply = {
    ...answer(),
    claim,
    decision: 'defer',
    signal: { ...signal, supports: weakens, weakens: supports },
  };
  const check = async (data: object) =>
    (await evaluate('甲团队用量仍在包年额度内。', { reply: data })).explore?.brief;
  const corrected = await check(reply);
  assert.equal(corrected?.claim, claim);
  assert.equal(corrected?.signal.supports, supports);
  assert.equal(corrected?.signal.weakens, weakens);
  assert.match(corrected?.reviewNote ?? '', /支持|削弱/);
  for (const data of [
    { ...reply, claim: '我预计客户会继续实付。' },
    { ...reply, claim: '没有退款，已付款客户可能续费。' },
    { ...reply, signal: { ...signal, supports, weakens } },
    {
      ...reply,
      signal: { ...signal, supports: '没有出现任何新增实付。', weakens: '仍在包年内，但出现单独付费。' },
    },
    { ...reply, signal },
  ]) {
    const untouched = await check(data);
    assert.deepEqual(untouched?.signal, data.signal);
    assert.equal(untouched?.reviewNote, undefined);
  }
});
