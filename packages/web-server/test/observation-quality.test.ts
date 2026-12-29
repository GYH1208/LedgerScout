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
  question?: string;
  reply?: object;
  previous?: DiscoveryJob;
  baseline?: Ref;
  strategy?: 'roles' | 'single';
  inspect?: (payload: any) => void;
  priorSignal?: Signal;
  business?: string;
  otherNote?: string;
};
async function evaluate(
  text: string,
  {
    question = '甲团队新增付款能持续吗？',
    reply = answer(),
    previous,
    baseline,
    strategy = 'single',
    inspect,
    priorSignal = signal,
    otherNote,
    business = '已记录付款。',
  }: Options = {}
) {
  const job = newDiscoveryJob('explore', {
    members: [],
    companies: [],
    universeVersion: 0,
    question,
    explore: {
      mode: 'verify',
      strategy,
      observationId: 'obs_test',
      expectedVersion: previous ? 1 : 0,
      priorJobId: previous?.id,
      notes: [{ title: '甲团队账单', text }, ...(otherNote ? [{ title: '补充说明', text: otherNote }] : [])],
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
test('a verification gap may request the selected prior period, not reuse its figures or invent a date', async () => {
  const quote = receipt.replace('一季度', '2025年第四季度');
  const previous = await evaluate(quote);
  const baseline = { passageId: 'p_1', quote };
  const text = current.replace('二季度', '2026年第一季度');
  const gap = '补充2025年第四季度甲团队实际付款原件及合同折扣明细。';
  const reply = { ...answer(), gaps: [gap] };
  const job = await evaluate(text, { previous, baseline, reply });
  assert.equal(job.status, 'completed', job.error);
  assert.ok(job.explore?.brief?.gaps.includes(gap));
  assert.equal(job.explore?.comparison?.amounts?.delta, '20');
  for (const invalid of [
    { ...reply, gaps: [gap.replace('第四季度', '第三季度')] },
    { ...reply, gaps: [gap.replace('原件', '80万元原件')] },
    { ...reply, rationale: '2025年第四季度有实际付款。' },
  ]) assert.equal((await evaluate(text, { previous, baseline, reply: invalid })).status, 'failed');
  assert.equal((await evaluate(text, { previous, reply })).status, 'failed');
});

test('a cited quarter abbreviation can guide a check, without accepting an asserted change', async () => {
  const previous = await evaluate(receipt);
  const baseline = { passageId: 'p_1', quote: receipt };
  const text = current + '甲团队本合同二季度扣款被银行驳回，商户最终入账为零。';
  const reply = {
    ...answer(), decision: 'defer', focus: '暂缓甲团队Q2实付，核银行对账与采购单',
    contra: [finding('扣款被银行驳回。', 2)],
    alternative: '可能采购记录为真实入账，银行账本尚未更新，实际付款环比确有增加。',
  };
  const job = await evaluate(text, { previous, baseline, reply });
  assert.equal(job.status, 'completed', job.error);
  assert.equal(job.explore?.comparison?.direction, 'insufficient');
  assert.doesNotMatch(job.explore!.brief!.alternative, /确有增加/);
  for (const invalid of [
    { ...reply, focus: '核对Q3实付。' },
    { ...reply, focus: '核对Q20实付。' },
    { ...reply, alternative: '实际付款环比增长。' },
    { ...reply, alternative: '可能实付环比增加，利润已经增长。' },
    { ...reply, alternative: '可能实付环比增加，实际付款150元。' },
  ]) assert.equal((await evaluate(text, { previous, baseline, reply: invalid })).status, 'failed');
});

test('a lower bill and an optional discount cannot establish why the bill changed', async () => {
  const previous = await evaluate(receipt);
  const baseline = { passageId: 'p_1', quote: receipt };
  const quote = current.replace('100', '65');
  const pricing = '公开报价每季度120元，合同客户可享折扣。';
  const inference = '本季度实付低于公开报价，说明合同客户享受折扣。';
  const reply = {
    ...answer(), pro: [], decision: 'defer',
    contra: [{ ...finding(inference), refs: [1, 2].map(sentence => ({ passageId: 'p_1', sentence })) }],
    claim: '我怀疑本季度实际付款环比减少，主因是合同折扣扩大。',
    alternative: '合同折扣长期固定，付款历来低于标价，环比并未减少。',
  };
  const job = await evaluate(quote + pricing, { previous, baseline, reply });
  assert.equal(job.status, 'completed', job.error);
  assert.equal(job.explore?.comparison?.amounts?.delta, '-15');
  assert.doesNotMatch(job.explore?.brief?.alternative ?? '', /长期固定|并未减少/);
  const note = job.explore?.roles.challenge?.findings[0]?.inference ?? '';
  assert.match(note, /核对|不能确认|未确认/);
  assert.doesNotMatch(note, /说明合同客户享受/);
  const invalid = { ...reply, alternative: '付款历来较低，利润环比并未减少。' };
  assert.equal((await evaluate(quote + pricing, { previous, baseline, reply: invalid })).status, 'failed');
});

test('a verified replacement of both forecast and signal drops only the discarded premise warning', async () => {
  const reply = { ...answer(), claim: '乙团队已向丁公司实际支付云测费。' };
  const original = await evaluate(receipt, { reply });
  assert.ok(original.explore?.brief?.signalWarning);
  const previous = await evaluate(receipt);
  const baseline = { passageId: 'p_1', quote: receipt };
  for (const line of [current, current + '该笔扣款被银行拒绝。']) {
    const checked = await evaluate(line, { previous, baseline, reply });
    assert.equal(checked.explore?.brief?.signal.subject, signal.subject);
    assert.equal(checked.explore?.brief?.signalWarning, undefined);
  }
  const total = '本月分拣服务新增实收10万元，对应新增推理费用4万元。以上两项覆盖同一批客户。';
  const result = await evaluate(total, { reply });
  assert.equal(result.explore?.brief?.calculation?.breakdown?.balance, '6');
  assert.equal(result.explore?.brief?.signalWarning, undefined);
});

test('a verified downstream invoice allows tracking the school but does not authorize any named customer', async () => {
  const text = '松湖教育作为经销商，本季已向云杉科技实际支付口语评测工具的渠道预购款，云杉科技确认到账。' +
    '青湾学校是该批口语评测账号的实际使用方，松湖教育已向青湾学校开票，青湾学校截至季末仍未向松湖教育付款。';
  const check = (name: string) => evaluate(text, { reply: {
    ...answer(), claim: '我怀疑学校尚未直接付费，本季云杉科技实收仅为松湖教育的一次性试点款，不能认定学校愿意长期付费。',
    pro: [finding('经销商已预购。')], contra: [finding('学校未付款。', 2)],
    signal: { ...signal, subject: name + '向松湖教育付款', basis: name + '向松湖教育的银行付款回单',
      supports: name + '仍无付款', weakens: name + '已付款或松湖教育续购' },
  } });
  const same = await check('青湾学校');
  assert.equal(same.explore?.brief?.signal.subject, '青湾学校向松湖教育付款');
  assert.equal(same.explore?.brief?.signalWarning, undefined);
  assert.ok((await check('白林学校')).explore?.brief?.signalWarning);
});

test('an invoice finding preserves the named issuer and the unpaid school without inventing a distributor', async () => {
  const note = '松海学校是测试账号的实际使用方，安桥教育已向松海学校开票，松海学校截至季末仍未向安桥教育付款。';
  const challenged = finding('学校作为使用方虽已收到开票，但季末仍未向经销商付款，削弱学校付费判断。');
  const reply = { ...answer(), decision: 'defer', pro: [], contra: [challenged] };
  const result = await evaluate(note, { reply });
  const ref = result.explore?.roles.challenge?.findings[0];
  assert.equal(ref?.refs[0]?.quote, note);
  assert.match(ref?.inference ?? '', /安桥教育已向松海学校开票.*松海学校仍未向安桥教育付款/);
  assert.doesNotMatch(ref!.inference, /经销商|收到发票/);
});

test('a bank rejection cited on its own preserves the opposing note as context, never as support', async () => {
  const previous = await evaluate(receipt);
  const baseline = { passageId: 'p_1', quote: receipt };
  const reply = { ...answer(), decision: 'defer', pro: [], contra: [finding('需要核对最终入账。', 2)] };
  const bank = '甲团队本合同二季度唯一扣款被银行驳回，商户最终入账为零。';
  const job = await evaluate(current + bank, { reply, previous, baseline });
  const { comparison, brief, context } = job.explore!;
  assert.equal(comparison?.direction, 'insufficient');
  assert.equal(comparison?.conflictPeriod, 'current');
  assert.equal(comparison?.current?.quote, current);
  assert.equal(comparison?.conflict?.quote, bank);
  assert.equal(comparison?.amounts, undefined);
  assert.deepEqual(context, [comparison.current]);
  assert.deepEqual(brief?.pro, []);
  assert.equal(brief?.decision, 'defer');
  assert.equal(job.counts.modelRequests, 1);
  const other = await evaluate(current + '另有一份未签的意向书。' + bank, { reply, previous, baseline });
  assert.equal(other.explore?.context, undefined);
  assert.equal(other.explore?.comparison?.amounts, undefined);
});

test('an empty deferral keeps an exact opt-in quarter check separate from model findings', async () => {
  const reply = { ...answer(), decision: 'defer', pro: [], rationale: '仍待取得账单。' };
  const previous = await evaluate(receipt);
  const baseline = { passageId: 'p_1', quote: receipt };
  const job = await evaluate(current, { reply, previous, baseline });
  assert.equal(job.status, 'partial');
  assert.equal(job.explore?.outcome, 'insufficient');
  assert.equal(job.explore?.brief, undefined);
  assert.deepEqual(job.explore?.roles, {});
  assert.equal(job.explore?.comparison?.amounts?.delta, '20');
  assert.deepEqual(job.explore?.context, [{ passageId: 'p_1', quote: current }]);
  assert.match(job.gaps.join(''), /本机/);
  assert.equal(job.counts.modelRequests, 1);
  const conflict = await evaluate(current + '该笔扣款申请已被银行拒绝。', { reply, previous, baseline });
  assert.equal(conflict.explore?.comparison?.conflictPeriod, 'current');
  assert.equal(conflict.explore?.comparison?.amounts, undefined);
  assert.equal((await evaluate(current, { reply, previous })).explore?.comparison, undefined);
  for (const text of [current.replace('甲', '乙'), current.replace('实际付款', '预计付款'), current.replace('元', '美元')]) {
    const missing = await evaluate(text, { reply, previous, baseline });
    assert.equal(missing.explore?.comparison?.amounts, undefined);
    assert.equal(missing.explore?.context, undefined);
  }
});

test('an empty deferral can show a verified pending cost as context without adopting a calculation', async () => {
  const reply = { ...answer(), decision: 'defer', pro: [], rationale: '尚未确认。' };
  const receipt = '本季分拣新增实收50万元，对应新增推理费用34万元、新增前期补缴带宽费用19万元。';
  const pending = '补缴款全部归属上一结算期，本季带宽费用尚未结算。';
  const job = await evaluate(receipt + '以上三项对应同一批客户。' + pending,
    { question: '分拣本季新增实收覆盖本季成本了吗？', reply });
  assert.equal(job.explore?.outcome, 'insufficient');
  assert.equal(job.explore?.brief, undefined);
  assert.deepEqual(job.explore?.context?.map(r => r.quote), [receipt, pending]);
  assert.match(job.gaps.join(''), /费用.*结算/);
});

test('an empty deferral can explain an explicit revocation without borrowing other projects', async () => {
  const quote = '本季分拣服务新增实收50万元，对应新增推理费用34万元。';
  const text = quote + '以上两项对应同一批客户。';
  const reply = { ...answer(), decision: 'defer', pro: [], rationale: '需要核对。' };
  const otherNote = '本季分拣服务原结算单已作废，新的回款金额尚未核实。';
  const job = await evaluate(text, { reply, otherNote });
  assert.equal(job.status, 'partial');
  assert.equal(job.explore?.brief, undefined);
  assert.deepEqual(job.explore?.context?.map(r => r.quote), [quote, otherNote]);
  assert.match(job.explore?.localCheck ?? '', /作废/);
  assert.equal(job.counts.modelRequests, 1);
  const unrelated = await evaluate(text, { reply, otherNote: otherNote.replace('分拣', '装卸') });
  assert.equal(unrelated.explore?.context, undefined);
  assert.equal(unrelated.explore?.localCheck, undefined);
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
test('a denial of proof and a missing positive source are not reported income', async () => {
  const quote = '云杉科技本季已向山海科技支付云存储费。';
  const denial = '回单支持云杉在本季已向山海支付云存储费，但不证明山海已确认收入或该收费会持续。';
  const gap = '现有材料仅显示赠额内调用且席位价格未变，缺实付与确认收入正证，故暂缓。';
  for (const strategy of ['single', 'roles'] as const) {
    const paid = await evaluate(quote, { strategy, business: denial, reply: answer(denial) });
    assert.equal(paid.status, 'completed', paid.error);
    assert.equal(paid.explore?.roles.business?.findings[0]?.refs[0]?.quote, quote);
    const free = await evaluate('新增调用全部在固定席位赠额内，不另收费。', {
      strategy,
      business: '仅在赠额内。',
      reply: { ...answer('仅在赠额内。'), decision: 'defer', rationale: gap },
    });
    assert.equal(free.status, 'completed', free.error);
    assert.equal(free.explore?.brief?.decision, 'defer');
  }
  for (const rationale of [
    '山海已确认收入。',
    '收入为正。',
    '本季收入正增长。',
    '不证明山海已确认收入但已经盈利。',
    '不证明收费会持续且山海已确认收入。',
    '山海已确认收入并不证明收费会持续。',
  ]) {
    const job = await evaluate(receipt, { reply: { ...answer(), rationale } });
    assert.equal(job.status, 'failed', rationale);
  }
});

test('an unverified payment hypothesis defers the trend without losing validated citations', async () => {
  const claim = '我怀疑甲团队本季实付较上季未增加，当前付款属于原口径。';
  const reply = { ...answer(), decision: 'defer', claim, rationale: '只有本期实付，缺上季同口径记录。' };
  for (const strategy of ['single', 'roles'] as const) {
    const job = await evaluate(receipt, { strategy, reply });
    assert.equal(job.status, 'completed', job.error);
    const state = job.explore!;
    assert.equal(state.brief?.decision, 'defer');
    assert.doesNotMatch(state.brief?.claim ?? '', /未增加|属于原口径/);
    assert.match(state.brief?.reviewNote ?? '', /跨期|上期/);
    assert.deepEqual(state.brief?.pro, ['business:0']);
    assert.equal(state.roles.business?.findings[0]?.refs[0]?.quote, receipt);
    assert.equal(job.counts.modelRequests, strategy === 'single' ? 1 : 4);
  }
  for (const change of [
    { claim: '实际付款较上季增加。' },
    { claim: '我预计甲团队付款后服务商净利润较上季增加。' },
    { claim: claim + '已经盈利。' },
    { claim: claim + '实付100元。' },
    { claim: '我预计本期收入环比增加。' },
    { rationale: '较上季付款增加。' },
    { pro: [finding('对应同一合同。', 3)] },
  ]) {
    const invalid = await evaluate(receipt, { reply: { ...reply, ...change } });
    assert.equal(invalid.status, 'failed', JSON.stringify(change));
  }
  const separated = await evaluate(receipt, {
    reply: { ...reply, claim: '我怀疑，甲团队实际付款较上季度增加。' },
  });
  assert.equal(separated.explore?.brief?.decision, 'defer');
  assert.doesNotMatch(separated.explore?.brief?.claim ?? '', /较上季度增加/);
});

test('a single cited quarter can be confirmed as a baseline without guessing a previous result', async () => {
  const question = '在合同和席位不变的条件下，甲团队的季度实际付款有没有增加？应该如何复核？';
  const reply = {
    ...answer(),
    decision: 'defer',
    claim: '我怀疑甲团队本季实付较上季未增加，当前付款属于原口径。',
    rationale: '只有本期实付，缺上季同口径记录。',
    signal: {
      ...signal,
      subject: '甲团队同合同同席位季度实付',
      period: '上季与本季',
      supports: '两期同口径实付持平或上期不低于本期',
      weakens: '本期同口径实付高于上期',
    },
  };
  const previous = await evaluate(receipt, { question, reply });
  const initial = previous.explore!.brief!;
  assert.equal(initial.decision, 'defer');
  assert.match(initial.claim ?? '', /下季/);
  assert.match(initial.reviewNote ?? '', /跨期/);
  assert.equal(initial.signal.subject, '甲团队');
  assert.equal(initial.signal.period, '下季度');
  const baseline = previous.explore!.roles.business!.findings[0]!.refs[0];
  const after = await evaluate(current, { question, previous, baseline, priorSignal: initial.signal, reply });
  assert.equal(after.explore?.comparison?.direction, 'supports');
  assert.match(after.explore!.brief!.rationale, /金额增加/);
  for (const other of [question.replace('甲团队', '乙团队'), question.replace('季度', '每席位季度')]) {
    const mismatched = await evaluate(receipt, { question: other, reply });
    assert.equal(mismatched.explore?.brief?.signal.period, reply.signal.period);
  }
  const refunded = await evaluate(receipt + '该笔款项随后已全额退款。', { question, reply });
  assert.notEqual(refunded.explore?.brief?.signal.period, '下季度');
});

test('only an opted-in baseline covering the entire old note resolves a missing-source warning', async () => {
  const baseline = { passageId: 'p_1', quote: receipt };
  const previous = await evaluate(receipt);
  const full = await evaluate(current, { previous, baseline });
  assert.equal(full.status, 'completed', JSON.stringify(full.gaps));
  assert.equal(full.explore?.comparison?.direction, 'supports');
  const omitted = await evaluate(current, { previous });
  assert.equal(omitted.status, 'partial');
  assert.match(omitted.gaps.join(''), /未完整保留/);
  const longer = await evaluate(receipt + '该笔款项随后已全额退款。');
  const excerpt = await evaluate(current, { previous: longer, baseline });
  assert.equal(excerpt.status, 'partial');
  assert.match(excerpt.gaps.join(''), /未完整保留/);
  assert.equal(excerpt.explore?.comparison?.direction, 'insufficient');
});

test('the brief agrees with the selected baseline and retains original-document checks', async () => {
  const previous = await evaluate(receipt);
  const baseline = { passageId: 'p_1', quote: receipt };
  const gap = '请核对上季原始账单及退款状态。';
  const reply = {
    ...answer(),
    decision: 'defer',
    focus: '暂缓甲团队合同同席位前期实付账单',
    claim: '我怀疑甲团队本季度实际付款没有增加。',
    rationale: '现有材料仅见甲团队单季实付，缺同口径前期账单，暂无增量凭据，故暂缓。',
    alternative: '实付可能确有增加，只是单期账单未附可比基线。',
    signal: { ...signal, period: '补齐上季原始账单时' },
    gaps: [gap],
  };
  for (const [amount, direction, trend] of [
    ['100', 'supports', '增加'],
    ['60', 'weakens', '减少'],
    ['80', 'flat', '相同'],
  ] as const) {
    const job = await evaluate(current.replace('100', amount), { previous, baseline, reply });
    const { comparison, brief } = job.explore!;
    assert.equal(comparison?.direction, direction);
    assert.ok(brief?.rationale.includes(trend), JSON.stringify(brief));
    assert.doesNotMatch(JSON.stringify(brief), /缺同口径前期|仅见甲团队单季|没有增加|未附可比|补齐上季/);
    assert.ok(brief?.gaps.includes(gap));
    assert.deepEqual(brief?.signal, signal);
  }
  const noOpt = await evaluate(current, { previous, reply });
  assert.equal(noOpt.explore?.brief?.rationale, reply.rationale);
  assert.equal(noOpt.explore?.comparison?.direction, 'insufficient');
  const reversed = { ...signal, supports: signal.weakens, weakens: signal.supports };
  const negative = await evaluate(current, { previous, baseline, reply, priorSignal: reversed });
  assert.equal(negative.explore?.comparison?.direction, 'weakens');
  assert.match(negative.explore!.brief!.rationale, /金额增加/);
  assert.equal(negative.explore?.brief?.signal.supports, reversed.supports);
  const conflicting = current.replace('100', '60');
  const job = await evaluate(current + conflicting, {
    previous,
    baseline,
    reply: {
      ...reply,
      signal: { ...reversed, period: '本季' },
      claim: '我怀疑甲团队在合同和席位不变下当季实际付款未较上期增加，需以同口径回单核验。',
      pro: [finding('该账单只记载当季实际付款。'), finding('另一账单金额不同。', 2)],
    },
  });
  const { comparison, brief } = job.explore!;
  assert.equal(comparison?.direction, 'insufficient', job.error);
  assert.equal(comparison?.current?.quote, current);
  assert.equal(comparison?.conflict?.quote, conflicting);
  assert.equal(brief?.decision, 'defer');
  assert.match(brief?.rationale ?? '', /冲突/);
  assert.equal(brief?.signal.supports, signal.supports);
  assert.equal(brief?.signal.weakens, signal.weakens);
  assert.doesNotMatch(JSON.stringify(brief), /未较上期增加|仅见甲团队单季|未附可比/);
  assert.equal(job.counts.modelRequests, 1);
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
