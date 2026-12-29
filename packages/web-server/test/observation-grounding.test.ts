import assert from 'node:assert/strict';
import test from 'node:test';
import type { DiscoveryJob } from '../../equity-data/src/discovery-types.js';
import type { Brief, Signal } from '../../equity-data/src/observation-types.js';
import { newDiscoveryJob } from '../src/discovery-runtime.js';
import { runObservation } from '../src/observation-runtime.js';
import { materialKey } from '../src/observation-evidence.js';
import { premiseIssue } from '../src/observation-grounding.js';
import { alignPaymentSignal } from '../src/observation-signal.js';

const signal: Signal = {
  subject: '甲团队的额外计费',
  basis: '按原合同核对结算单',
  period: '下次结算时',
  supports: '新增服务费已实际支付',
  weakens: '仍在原合同赠额内',
  ifMissing: '补查付款回单',
};
const fact = (inference: string, sentence = 1) => ({
  attribution: 'customer',
  inference,
  refs: [{ passageId: 'p_1', sentence }],
});
function answer() {
  return {
    decision: 'investigate',
    focus: '先查合同外实付',
    claim: '我预计同一团队会继续额外付费。',
    alternative: '本次可能是临时需求。',
    rationale: '已见付款记录。',
    signal: { ...signal },
    pro: [fact('已有实际付款。')],
    contra: [] as ReturnType<typeof fact>[],
    gaps: ['还需下期结算单。'],
  };
}

async function review(
  text: string,
  data: ReturnType<typeof answer>,
  { roles = false, filing = false, question = '甲团队有没有新增付款？' } = {}
) {
  const job: DiscoveryJob = newDiscoveryJob('explore', {
    members: [],
    companies: [],
    universeVersion: 0,
    question,
    explore: {
      mode: 'verify',
      strategy: roles ? 'roles' : 'single',
      observationId: 'obs_review',
      expectedVersion: 0,
      notes: [{ title: '甲团队结算记录', text }],
    },
  });
  if (filing) {
    const passages = [
      {
        id: 'p_1',
        kind: 'filing' as const,
        text,
        sourceId: 'd_1',
        title: '财报',
        hash: 'fixture',
        start: 0,
        fetchedAt: job.createdAt,
      },
    ];
    job.explore = {
      stage: roles ? 'industry' : 'single',
      roles: {},
      passages,
      materialKey: materialKey(passages),
      collection: { pages: [], failed: [], frozen: true },
    };
  }
  const forbidden = async () => {
    throw Error('unexpected data request');
  };
  return runObservation({
    job,
    save: () => {},
    secrets: [],
    documents: async () => [],
    signal: new AbortController().signal,
    reader: { search: forbidden, read: forbidden },
    request: async ({ messages }) => {
      const { role } = JSON.parse(messages[1]!.content);
      const result =
        role === 'single'
          ? data
          : role === 'synthesis'
            ? {
                ...data,
                pro: data.pro.map((_, i) => 'business:' + i),
                contra: data.contra.map((_, i) => 'challenge:' + i),
              }
            : {
                hypothesis: '还需验证付款与续约。',
                gaps: [],
                findings: role === 'business' ? data.pro : role === 'challenge' ? data.contra : [],
              };
      return { content: JSON.stringify(result) };
    },
  });
}

test('an explicit deferral with empty evidence is a terminal gap, never an invented quote or saved decision', async () => {
  for (const roles of [false, true]) {
    const data = { ...answer(), decision: 'defer', pro: [], rationale: '没有直接证据。' };
    const job = await review('Only combined subscription revenue is reported.', data, {
      roles,
      filing: true,
    });
    assert.equal(job.status, 'partial', job.error);
    assert.equal(job.explore?.stage, 'done');
    assert.equal(job.explore?.outcome, 'insufficient');
    assert.equal(job.explore?.brief, undefined);
    assert.deepEqual(
      Object.values(job.explore!.roles).flatMap((r) => r.findings),
      []
    );
    assert.match(job.gaps.join(''), /原文|付款|账单/);
    assert.equal(job.resumable, false);
    assert.equal(job.counts.modelRequests, roles ? 4 : 1);
    for (const invalid of [{ decision: 'investigate' }, { contra: [fact('虚构句号。', 9)] }]) {
      const bad = await review(
        'Only combined subscription revenue is reported.',
        { ...data, ...invalid },
        { roles, filing: true }
      );
      assert.equal(bad.status, 'failed');
      assert.equal(bad.explore?.brief, undefined);
    }
  }
});

test('an aggregate revenue driver or pricing model stays traceable without becoming proof of an individual paid renewal', async () => {
  const text =
    'Commercial cloud revenue increased due to premium seat upgrades and increased usage-based consumption.';
  for (const roles of [false, true]) {
    const data = {
      ...answer(),
      pro: [fact('披露将高价席位升级列为商业云收入增长动因，属于已确认收入口径。')],
    };
    const job = await review(text, data, { filing: true, roles });
    assert.equal(job.explore?.brief?.decision, 'defer', job.error);
    assert.match(job.explore!.brief!.rationale, /实付|续费/);
    assert.doesNotMatch(JSON.stringify(job.explore?.roles), /属于已确认收入/);
    assert.equal(job.explore?.roles.business?.findings[0]?.refs[0]?.quote, text);
    assert.equal(job.counts.modelRequests, roles ? 4 : 1);
    const factual = await review('Our customers paid additional fees for automation.', answer(), {
      filing: true,
      roles,
    });
    assert.equal(factual.explore?.brief?.decision, 'investigate');
    for (const bad of ['产品利润增长。', '客户实际付款 850 元。', '已排除风险。']) {
      const unsafe = await review(text, { ...answer(), pro: [fact(bad)] }, { filing: true, roles });
      assert.equal(unsafe.status, 'failed', bad);
    }
  }
});

test('signed claim, not research priority, determines whether independent payment supports the view', async () => {
  for (const [text, claim, payment, unpaid] of [
    [
      '本月用量仍在包年闲置额度内。',
      '我怀疑当前用量增长未转化为增量支出。',
      '出现赠额外的增量实付与续约记录',
      '仍落在包年额度内且无新增合同',
    ],
    [
      '该笔款项随后已全额退款。',
      '我怀疑本轮只有一次已撤销的付款，尚不足以说明有钱被留下。',
      '出现未撤销的实际付款凭据',
      '退款仍生效或无新付款',
    ],
    [
      '结算记录显示上次服务费已全部退回。',
      '我怀疑这笔款项不构成可验证的持续付费。',
      '出现未撤销的新实付或确认留存',
      '再次出现退款或合同终止',
    ],
    [
      '客户服务免费试用。',
      '我怀疑当前尚无产品增量实付的证据。',
      '出现未撤销的续约实付可支持持续付费假设',
      '免费延长或放弃续约可削弱该假设',
    ],
    [
      '确认仓库使用原合同包年额度，仓库没有加付服务费。',
      '当前只有包年档内的用量变化，尚无证据支持供应商获得增量服务费。',
      '出现档外新增计费，则支持增量服务费假设',
      '同一包年档且无新增计费，则削弱该假设',
    ],
  ] as const) {
    const data = {
      ...answer(),
      decision: 'defer',
      claim,
      rationale: '暂缓确认。',
      pro: [],
      contra: [fact('仍需核对结算。')],
      signal: { ...signal, supports: payment, weakens: unpaid },
    };
    const result = (await review(text, data)).explore!.brief!;
    assert.ok(result, claim);
    assert.match(result.signal.supports, /包年|退款|免费|退回|撤销|未付款|额度/, claim);
    assert.match(result.signal.weakens, /计费|实付|实际付款|收款/, claim);
    assert.doesNotMatch(result.signal.supports, /削弱/);
    assert.doesNotMatch(result.signal.weakens, /支持/);
    assert.ok(result.reviewNote);
  }
});

test('temporary purchases are a negative recurring-payment hypothesis and need a distinct alternative', async () => {
  const response = {
    ...answer(),
    claim: '我预计这笔实付与临时赶工绑定，后续未必形成重复采购。',
    alternative: '也可能这笔费用只是赶工时的一次性安排。',
    signal: {
      ...signal,
      supports: '出现独立于赶工的追加实付或续购约定',
      weakens: '只见赶工付款，无后续加购承诺',
    },
  };
  const result = (await review('客户已为临时追加的服务工时另行实付费用。', response)).explore!.brief!;
  assert.match(result.signal.supports, /无后续|停止|未再|没有再/);
  assert.match(result.signal.weakens, /独立|非赶工|常规/);
  assert.match(result.alternative, /日常|持续|常规|稳定/);
});

test('unanswered checks and mixed hypotheses cannot be accepted unchanged, even if only scheduling changes', async (t) => {
  const { observationServer } = await import('./observation-support.js');
  const data = {
    ...answer(),
    decision: 'defer',
    claim: '我怀疑单客户收入尚未改善。',
    rationale: '没有新增付款依据。',
    pro: [],
    contra: [fact('赠送额度不能证明改善。')],
    signal: { ...signal, supports: '验证退款后是否有新增实付或续约', weakens: '出现免费替代或新增退款' },
  };
  const server = await observationServer(t, async () => ({ content: JSON.stringify(data) }));
  const path = await server.create('本季单客户收入有改善吗？');
  const job = await server.run(path, {
    mode: 'verify',
    strategy: 'single',
    expectedVersion: 0,
    notes: [{ title: '账单', text: '本季用量全部属于免费赠送额度。' }],
  });
  const brief = job.explore.brief;
  assert.match(brief.signalWarning, /支持|方向|结果/);
  const edit = {
    view: brief.claim,
    signal: { ...brief.signal, ifMissing: '暂缓' },
    nextCheck: '2099-06-18',
    horizonMonths: 12,
  };
  const decision = { jobId: job.id, expectedVersion: 0, decision: 'accept', edit };
  await server.send(path + '/decisions', decision, 400);
  edit.signal = {
    ...edit.signal,
    supports: '同一客户扣除退款后付款仍持平',
    weakens: '扣除退款后同口径实付增加',
  };
  await server.send(path + '/decisions', decision, 200);
  assert.equal((await server.get(path)).versions.length, 1);
});

test('a growth claim must compare amounts and cannot be validated by either of two conflicting renewals', async () => {
  const data = {
    ...answer(),
    claim: '我预计后续季度同口径实付可能继续上升。',
    signal: { ...signal, supports: '有未撤销的实付', weakens: '合同已终止' },
  };
  const job = await review('2026年第一季度甲团队云测服务实付 10 万元。', data, {
    question: '甲团队云测服务后续季度同口径实付会继续上升吗？',
  });
  const result = job.explore!.brief!;
  assert.match(result.signal.supports, /环比增加|环比上升/);
  assert.match(result.signal.weakens, /环比减少|环比下降/);
  assert.match(result.signal.ifMissing, /冲突|最终/);
  assert.match(result.signal.subject, /甲团队云测服务/);
});

test('pronoun-only receipt citations include their exact preceding line and an uncited conflict vetoes comparison', async (t) => {
  const { observationServer } = await import('./observation-support.js');
  const question = '甲团队云测服务同口径实付下季度会上升吗？';
  const data = { ...answer(), pro: [fact('这笔款项值得继续跟踪。', 2)] };
  const server = await observationServer(t, async () => ({ content: JSON.stringify(data) }));
  const path = await server.create(question);
  const first = '2026年第一季度甲团队云测服务实付 10 万元。';
  const second = '2026年第二季度甲团队云测服务实付 13 万元。';
  const initial = await server.run(path, {
    mode: 'verify',
    strategy: 'single',
    expectedVersion: 0,
    notes: [{ title: '付费凭据', text: first + '该笔为额外测试费。' }],
  });
  const refs = initial.explore.roles.business.findings[0].refs;
  assert.deepEqual(
    refs.map((r: { quote: string }) => r.quote),
    [first, '该笔为额外测试费。']
  );
  const edit = {
    view: '同一服务下季度实付增加',
    signal: initial.explore.brief.signal,
    nextCheck: '2099-08-01',
    horizonMonths: 12,
  };
  await server.send(
    path + '/decisions',
    { jobId: initial.id, expectedVersion: 0, decision: 'accept', edit },
    200
  );
  const updated = await server.run(path, {
    mode: 'verify',
    strategy: 'single',
    expectedVersion: 1,
    baseline: { passageId: refs[0].passageId, quote: first },
    notes: [{ title: '付费凭据', text: second + '该笔为续费实付。' + second.replace('13', '8') }],
  });
  const comparison = updated.explore.comparison;
  assert.equal(comparison?.direction, 'insufficient');
  assert.match(comparison.reason, /不同|冲突/);
  assert.equal(comparison.current?.quote, second);
  assert.equal(comparison.current?.offset, 0);
  assert.equal(comparison.conflict?.quote, second.replace('13', '8'));
  assert.equal(comparison.conflict?.offset, (second + '该笔为续费实付。').length);
  const reread = await server.get(path + '/jobs/' + updated.id + '/passages/' + comparison.conflict.passageId);
  assert.equal(reread.text.slice(comparison.conflict.offset), comparison.conflict.quote);
  assert.doesNotMatch(updated.explore.brief.rationale, /已增长|已上升/);
  data.pro.push(fact('另一份结算记录有待核对。', 3));
  const double = await server.run(path, {
    mode: 'verify',
    strategy: 'single',
    expectedVersion: 1,
    baseline: { passageId: refs[0].passageId, quote: first },
    notes: [{ title: '次期两份记录', text: second + '该笔为续费实付。' + second.replace('13', '8') }],
  });
  assert.equal(double.explore.comparison.direction, 'insufficient');
  assert.match(double.explore.comparison.reason, /不同|冲突/);
  assert.equal(double.explore.comparison.current?.quote, second);
  assert.equal(double.explore.comparison.conflict?.quote, second.replace('13', '8'));
});

test('a settlement expressed only as 实付 remains selectable even if it shares no terms with the question', async () => {
  const job = await review('乙方已实付。', answer(), { question: '新项目有进展吗？' });
  assert.equal(job.explore?.roles.business?.findings[0]?.refs[0]?.quote, '乙方已实付。');
});

test('findings and summary cannot transfer a payer, period, price condition or cost status between facts', async () => {
  for (const [quote, inference, wrong] of [
    [
      '客户按年度合同续费并实际付款，单价与去年相同。',
      '原价续费说明存在未撤销的增量收入。',
      /存在未撤销的增量收入/,
    ],
    ['本季实际人工审核费用尚未结算。', '本季推理费用尚未结算。', /推理费用尚未结算/],
    ['甲团队本季已实付服务费。', '乙团队下季已实付服务费。', /乙团队|下季已实付/],
    ['甲医院本月已支付服务费。', '甲医院上月已支付服务费。', /上月已支付/],
    ['客户转用原有系统的免费功能，未再支付费用。', '说明替代方案能同等满足需求。', /能同等满足需求/],
    ['本月新增测试分钟已单独结算，客户实际付款。', '测试用量超出席位且被单独计费。', /超出席位/],
    ['部分采购方已经实际付款。', '付款行为先于任何可观察的节省转化出现。', /先于/],
  ] as const) {
    for (const roles of [false, true]) {
      const job = await review(
        quote,
        { ...answer(), pro: [fact(inference)], rationale: inference },
        { roles }
      );
      const state = job.explore!;
      assert.ok(state.brief, job.error);
      assert.doesNotMatch(state.roles.business!.findings[0]!.inference, wrong);
      assert.doesNotMatch(state.brief.rationale, wrong);
      assert.equal(state.roles.business!.findings[0]!.refs[0]!.quote, quote);
    }
  }
});

test('a contractual promise of one delivery is not evidence of completed performance', async () => {
  const job = await review('门店已支付设备安装费用，合同约定安装服务一次交付。', {
    ...answer(),
    claim: '我怀疑安装费是已确认的一次性收入。',
    rationale: '有实付且已交付。',
  });
  const result = job.explore!.brief!;
  assert.doesNotMatch(result.rationale, /已交付/);
  assert.doesNotMatch(result.claim!, /已确认/);
  assert.match(result.signal.basis, /验收/);
});

test('receipt alone, also selected against itself, is not independent counterevidence', async () => {
  for (const roles of [false, true]) {
    const job = await review(
      '客户已经续费并实际付款。另一家改用免费服务。',
      {
        ...answer(),
        contra: [fact('客户已实际付款，说明有续约客户。'), fact('另有免费替代。', 2)],
      },
      { roles }
    );
    assert.deepEqual(job.explore!.brief!.contra, ['challenge:1']);
    assert.equal(job.explore!.roles.challenge!.findings.length, 2);
  }
});

test('a local same-price retention test is not flagged as inverted by the word exit in the success condition', async () => {
  const job = await review('客户已经续费并实际付款，单价与去年相同。', answer());
  const brief = job.explore!.brief!;
  assert.match(brief.signal.supports, /原价/);
  assert.equal(brief.signalWarning, undefined);
});

test('a voided contract cannot be revived by invoices or a new agreement alone', async () => {
  const result = (
    await review('验收未通过，原账单已经作废。项目实际收款 0 元，合同已经终止。', {
      ...answer(),
      decision: 'defer',
      claim: '我怀疑订单额未形成可确认的服务收入。',
      rationale: '本项目作废。',
      pro: [],
      contra: [fact('验收未通过。'), fact('服务合同已终止。', 2)],
      signal: { ...signal, supports: '出现已收款的未撤销账单或新合同', weakens: '确认账单作废与合同终止' },
      alternative: '也许签了另一份合同，所以可以确认收入。',
    })
  ).explore!.brief!;
  assert.match(result.signal.supports, /终止|作废|未付|零/);
  assert.match(result.signal.weakens, /验收/);
  assert.match(result.signal.weakens, /实付|收款/);
  assert.match(result.signal.basis, /新合同/);
  assert.doesNotMatch(result.alternative, /所以可以确认/);
});

test('deposit and commercial payment are separate events, and invoicing alone cannot settle the fee', async () => {
  const result = (
    await review(
      '甲方已支付履约保证金至独立托管账户。该款项将全额返还，不抵扣服务费。合同须通过终验后方可执行。',
      {
        ...answer(),
        decision: 'defer',
        claim: '我怀疑该款项是可退保证金，尚非服务费。',
        rationale: '尚未确认服务实付。',
        pro: [],
        contra: [fact('保证金不算服务费。', 2), fact('终验是前提。', 3)],
        signal: { ...signal, supports: '出现非保证金服务费实付或开票确认', weakens: '仍只有托管保证金' },
      }
    )
  ).explore!.brief!;
  assert.match(result.signal.supports, /保证金/);
  assert.match(result.signal.weakens, /实付/);
  assert.doesNotMatch(result.signal.weakens, /或开票/);
  assert.match(result.claim!, /终验/);
  assert.match(result.signal.basis, /终验/);
});

test('cost coverage compares settled amounts in the same currency and includes pending expense lines', async () => {
  const text = '本季海外服务新增实收 20 万美元，对应新增推理费用 40 万元人民币。本季实际审核费用尚未结算。';
  const data = {
    ...answer(),
    claim: '实收能否覆盖相关费用取决于结汇口径。',
    signal: { ...signal, supports: '已到账并按相同口径结算', weakens: '对应费用超出实收' },
    contra: [fact('推理费用尚未结算。', 2)],
  };
  const job = await review(text, data);
  const brief = job.explore!.brief!;
  assert.equal(brief.calculation, undefined);
  assert.match(brief.signal.supports, /足以|覆盖|不低于/);
  assert.match(brief.signal.weakens, /不足|低于|超过/);
  assert.match(brief.signal.basis, /结汇/);
  assert.match(brief.signal.basis, /审核/);
  assert.match(brief.signal.basis, /推理/);
  assert.match(brief.signal.ifMissing, /暂不|不判断/);
});

test('the expiry of introductory pricing tests regular-price retention, not just another charge', async () => {
  const result = (
    await review('部分客户已按月订阅并实际付款。首月享受限时折扣，到期可取消。', {
      ...answer(),
      claim: '我预计客户会继续续费。',
      contra: [fact('首月价格可能不可持续。', 2)],
    })
  ).explore!.brief!;
  assert.match(result.signal.supports, /常价|正常单价/);
  assert.match(result.signal.weakens, /降价|折扣/);
  assert.match(result.signal.period, /首月|到期/);
});

test('net customer spend is measured after reversals rather than by a new order in isolation', async () => {
  const result = (
    await review('更正版结算显示点数为免费赠送，原款已全额退回。客户同口径总支出与上季相同。', {
      ...answer(),
      decision: 'defer',
      claim: '我怀疑客户的总支出并未改善。',
      pro: [],
      contra: [fact('原付款已撤销。'), fact('支出持平。', 2)],
      signal: { ...signal, supports: '核查是否新增付费', weakens: '额外退款' },
    })
  ).explore!.brief!;
  assert.match(result.signal.supports, /持平|未增加|不增/);
  assert.match(result.signal.weakens, /增加|上升/);
  assert.match(result.signal.basis, /退款/);
  assert.equal(result.signalWarning, undefined);
});

test('a check for a different payer is flagged instead of silently swapping evidence across customers', async () => {
  const result = await review('甲团队本季仍在赠送额度内，未实际付款。', {
    ...answer(),
    decision: 'defer',
    claim: '我预计甲团队尚未形成额外付费。',
    pro: [],
    contra: [fact('仍在赠送额度内。')],
    signal: { ...signal, subject: '乙团队的实际支付', supports: '乙团队已付款', weakens: '乙团队仍在额度内' },
  });
  const brief = result.explore!.brief!;
  assert.match(brief.signalWarning ?? '', /主体|对象/);
  assert.equal(brief.signal.supports, '乙团队已付款');
});

test('a claimed payment by the wrong party or in the wrong period cannot remain a fact in the draft', async () => {
  const wrong = '乙团队上月已付款。';
  const job = await review('甲团队本月已付款。', {
    ...answer(),
    claim: wrong,
    focus: wrong,
    alternative: wrong,
  });
  assert.doesNotMatch(JSON.stringify(job.explore!.brief), /乙团队上月已付款/);
  assert.ok(job.explore!.brief?.signalWarning);
});

test('a prediction of future use by the same team does not assert an observed future payment', async () => {
  for (const subject of ['同一团队', '云杉科技']) {
    const quote = '本季' + subject + '为额外测试分钟实际付费。';
    for (const claim of [
      subject + '下季还会为额外测试分钟付费。',
      '我预计' + subject + '下季仍会继续实付。',
    ]) {
      const job = await review(quote, { ...answer(), claim, signal: { ...signal, subject } });
      assert.equal(job.explore!.brief!.claim, claim);
      assert.equal(job.explore!.brief!.signalWarning, undefined);
    }
  }
});

for (const roles of [false, true]) {
  const strategy = roles ? 'roles' : 'single';
  const options = { roles, question: '本季是谁付了服务费？' };
  const quotedPayment = (claim: string, subject: string) => ({
    ...answer(),
    pro: [fact(claim)],
    claim,
    rationale: claim,
    signal: { ...signal, subject },
  });

  test(strategy + ' accepts the receiver perspective on the same charge and a follow-up hypothesis', async () => {
    const quote = '云杉科技本季已向山海科技支付云存储费。';
    const claim = '我预计山海科技向云杉科技收取的云存储费会出现后续期实付或续费凭据，值得追踪。';
    const inference = '原句显示云杉科技本季已向山海科技实付云存储费，可支持山海科技拥有该产品的直接付款凭据。';
    const rationale = '云存储有本季实付，优先查后续；单次安装费虽值得查，暂列后查。';
    for (const subject of ['山海科技向云杉科技收取的云存储费', '云杉科技向山海科技支付的云存储费']) {
      const job = await review(
        quote + '山海科技本季已向云杉科技支付安装费。',
        {
          ...answer(),
          claim,
          rationale,
          pro: [fact(inference)],
          signal: {
            ...signal,
            subject,
            supports: '出现后续期独立实付凭据',
            weakens: '出现冲销、免费延续或不再续费凭据',
          },
        },
        options
      );
      const finding = job.explore!.roles.business!.findings[0]!;
      assert.equal(finding.refs[0]!.quote, quote);
      assert.equal(finding.inference, inference);
      assert.equal(finding.attribution, 'customer');
      assert.equal(job.explore!.brief!.claim, claim);
      assert.equal(job.explore!.brief!.rationale, rationale);
      assert.equal(job.explore!.brief!.signalWarning, undefined);
    }
  });

  test(strategy + ' keeps a separate reverse charge as background, not as evidence against renewal', async () => {
    const storage = '云杉科技本季已向山海科技支付云存储费。';
    const installation = '山海科技本季已向云杉科技支付安装费。';
    const subject = '山海科技向云杉科技收取的云存储费';
    for (const [extra, adverse] of [
      ['安装仅发生一次。', false],
      ['该安装费将从下季云存储费抵扣。', true],
      ['云存储费随后已全额退款。', true],
    ] as const) {
      const reply = quotedPayment('我预计' + subject + '会在后续结算中再次出现。', subject);
      reply.contra = [
        { ...fact('反向付款涉及安装服务。', 2), refs: [2, 3].map((sentence) => ({ passageId: 'p_1', sentence })) },
      ];
      const job = await review(storage + installation + extra, reply, options);
      const state = job.explore!;
      assert.deepEqual(state.brief?.contra, adverse ? ['challenge:0'] : [], extra);
      assert.equal(state.roles.challenge!.findings[0]!.refs[0]!.quote, installation);
    }
  });

  test(strategy + ' does not switch the fee or direction in a proposed payment check', async () => {
    const quote = '云杉科技本季已向山海科技支付云存储费。';
    for (const subject of [
      '云杉科技向山海科技收取的云存储费',
      '云杉科技向山海科技支付的安装费',
      '山海科技已支付云存储费',
      '云杉科技已支付安装费',
    ]) {
      const job = await review(quote, quotedPayment(quote, subject), options);
      assert.equal(job.explore!.brief!.claim, quote);
      assert.ok(job.explore!.brief!.signalWarning, subject);
    }
  });

  test(strategy + ' keeps a named payer and the exact receipt when settlement words differ', async () => {
    for (const subject of ['云杉科技', '青松医院', '林晓雨', 'Aurora Labs']) {
      const quote = subject + '本季已实付服务费。';
      const claim = subject + '本季已支付服务费。';
      const job = await review(quote, quotedPayment(claim, subject), options);
      const brief = job.explore!.brief!;
      const finding = job.explore!.roles.business!.findings[0]!;
      assert.equal(finding.refs[0]?.quote, quote);
      assert.equal(finding.inference, claim);
      assert.equal(brief.claim, claim);
      assert.equal(brief.rationale, claim);
      assert.equal(brief.signalWarning, undefined);
    }
  });

  test(strategy + ' corrects an invented payer and requires review without altering the receipt', async () => {
    for (const [source, wrong] of [
      ['云杉科技', '山海科技'],
      ['青松医院', '白桦医院'],
      ['远山海科技', '山海科技'],
      ['星港物流', '南岭物流'],
      ['林晓雨', '张明'],
      ['Aurora Labs', 'Kepler Labs'],
      ['该客户', '陈先生'],
    ] as const) {
      const quote = source + '本季已实付服务费。';
      const claim = wrong + '本季已实付服务费。';
      const job = await review(quote, quotedPayment(claim, wrong), options);
      const brief = job.explore!.brief!;
      const finding = job.explore!.roles.business!.findings[0]!;
      assert.equal(finding.refs[0]?.quote, quote);
      for (const value of [finding.inference, brief.claim!, brief.rationale])
        assert.ok(!value.includes(wrong), value);
      assert.equal(finding.attribution, 'unknown');
      assert.match(brief.signalWarning ?? '', /主体|付款人|付款方/);
      assert.equal(job.counts.modelRequests, roles ? 4 : 1);
      assert.equal(job.counts.dataHttpRequests, 0);
    }
  });

  test(strategy + ' binds the transfer direction and payment status to the cited party', async () => {
    for (const [quote, claim] of [
      ['云杉科技本季已向山海科技支付服务费。', '山海科技本季已实付服务费。'],
      ['云杉科技本季已向山海科技支付服务费。', '山海科技本季已向云杉科技支付服务费。'],
      ['云杉科技本季已支付服务费给山海科技。', '山海科技本季已付款。'],
      ['云杉科技已付款，山海科技尚未付款。', '山海科技已付款。'],
      ['山海科技预计本季已付款，云杉科技已付款。', '山海科技本季已付款。'],
      ['山海科技是收款方，云杉科技已付款。', '付款方是山海科技。'],
      ['本季服务费由林晓雨支付给张明。', '张明本季已支付服务费。'],
    ] as const) {
      const data = quotedPayment(claim, '同一笔服务费');
      const job = await review(quote, data, options);
      const brief = job.explore!.brief!;
      const finding = job.explore!.roles.business!.findings[0]!;
      assert.equal(finding.refs[0]?.quote, quote);
      for (const value of [finding.inference, brief.claim!, brief.rationale])
        assert.notEqual(value, claim, quote);
      assert.ok(brief.signalWarning, quote);
    }
    const quote = '云杉科技本季已向山海科技支付服务费。';
    const claim = '云杉科技本季已实付服务费。';
    const verified = await review(quote, quotedPayment(claim, '云杉科技'), options);
    assert.equal(verified.explore!.brief!.claim, claim);
    assert.equal(verified.explore!.brief!.signalWarning, undefined);
  });

  test(strategy + ' flags a check that silently switches a named payer', async () => {
    const quote = '云杉科技本季已实付服务费。';
    const job = await review(quote, quotedPayment(quote, '山海科技'), options);
    assert.equal(job.explore!.brief!.claim, quote);
    assert.match(job.explore!.brief!.signalWarning ?? '', /主体|对象/);
  });

  test(strategy + ' checks the fee and both parties on a single transfer clause', async () => {
    for (const [quote, claim] of [
      ['云杉科技本季已实付服务费。', '山海科技本季已付服务费。'],
      ['云杉科技本季已实付服务费。', '山海科技是付款方。'],
      ['云杉科技本季已实付服务费。', '本季付款方为山海科技。'],
      ['林晓雨本季实付服务费。', '张明本季实付服务费。'],
      ['云杉科技已向山海科技支付服务费。', '山海科技已收到林晓雨支付的服务费。'],
      ['云杉科技已支付服务费，山海科技已支付安装费。', '云杉科技已实付安装费。'],
      ['云杉科技已支付云存储费。', '云杉科技已实付云主机费。'],
      ['云杉科技向山海科技支付服务费。', '云杉科技向山海科技支付广告费。'],
      ['云杉科技向甲公司支付服务费，山海科技向乙公司支付服务费。', '云杉科技向乙公司支付服务费。'],
    ] as const) {
      const job = await review(quote, quotedPayment(claim, '服务费'), options);
      const finding = job.explore!.roles.business!.findings[0]!;
      assert.equal(finding.refs[0]?.quote, quote);
      assert.notEqual(finding.inference, claim, quote);
      assert.notEqual(job.explore!.brief!.claim, claim, quote);
      assert.notEqual(job.explore!.brief!.rationale, claim, quote);
      assert.ok(job.explore!.brief!.signalWarning, claim);
    }
    const quote = '云杉科技已向山海科技支付服务费。';
    const sameFee = '云杉科技本季已支付云存储费。';
    const paid = await review(sameFee.replace('支付', '实付'), quotedPayment(sameFee, '云杉科技'), options);
    assert.equal(paid.explore!.brief!.claim, sameFee);
    for (const claim of ['山海科技是收款方。', '山海科技已收到云杉科技支付的服务费。']) {
      const job = await review(quote, quotedPayment(claim, '同一笔交易'), options);
      assert.equal(job.explore!.brief!.claim, claim);
      assert.equal(job.explore!.brief!.signalWarning, undefined);
    }
  });
}

test('a reverse payment for another project cannot supply the missing fee or party for a receipt', () => {
  const receipts = ['云杉科技本季已向山海科技支付云存储费。', '山海科技本季已向云杉科技支付安装费。'];
  for (const supported of [
    '本季云杉科技已向山海科技支付云存储费，支持山海科技取得该项结算收入。',
    '云杉科技是云存储费的直接付款人，山海科技是收款方。',
    '山海科技是安装费的直接付款人，云杉科技是收款方。',
    '山海科技本季从云杉科技收取云存储费。',
    '我预计云杉科技下季会向山海科技支付云存储费。',
  ])
    assert.equal(premiseIssue(supported, receipts), undefined, supported);
  for (const unsupported of [
    '山海科技是云存储费的直接付款人，云杉科技是收款方。',
    '我预计云杉科技向山海科技收取的云存储费会有后续实付。',
    '我预计山海科技向云杉科技收取的安装费会有后续实付。',
    '我预计山海科技向云杉科技收取的云主机费会有后续实付。',
    '我预计山海科技向青松医院收取的云存储费会有后续实付。',
    '我预计云杉科技下季会向山海科技支付安装费。',
    '山海科技本季未向云杉科技收取云存储费。',
  ])
    assert.ok(premiseIssue(unsupported, receipts), unsupported);
});

test('a confirmed receipt and an equivalent payment use the same named pair without borrowing another payee', () => {
  const charges = ['山海科技本季已向云杉科技收取云存储费。', '青松医院本季已向云杉科技收取安装费。'];
  assert.equal(premiseIssue('云杉科技本季已实付云存储费。', charges), undefined);
  assert.equal(premiseIssue('云杉科技是云存储费的付款人，山海科技是收款方。', charges), undefined);
  assert.ok(premiseIssue('云杉科技是云存储费的付款人，青松医院是收款方。', charges));
  assert.ok(premiseIssue('云杉科技已支付审计费给山海科技。', charges));
  assert.ok(premiseIssue('云杉科技已实付云存储费。', ['山海科技计划向云杉科技收取云存储费。']));
  assert.ok(premiseIssue('云杉科技已实付云存储费。', ['山海科技尚未向云杉科技收取云存储费。']));
});

test('two shortened names need one unambiguous named transfer in the same direction for the exact fee', () => {
  const storage = '云杉科技本季已向山海科技支付云存储费。';
  const installation = '山海科技本季已向云杉科技支付安装费。';
  const cited = [storage, installation];
  const challenge = '回单支持云杉在本季已向山海支付云存储费，但不证明山海已确认收入或该收费会持续。';
  assert.equal(premiseIssue(challenge, cited), undefined);
  assert.equal(
    premiseIssue('反向工单支持山海在本季已向云杉支付安装费且安装为一次性，但不能据此推断持续收费。', cited),
    undefined
  );
  assert.ok(premiseIssue(challenge, [...cited, '云杉集团本季已向山海科技支付云存储费。']));
  assert.ok(premiseIssue(challenge, [...cited, '云杉科技本季已向山海集团支付安装费。']));
  for (const text of [
    '回单支持山海在本季已向云杉支付云存储费。',
    '云杉本季已向山海支付安装费。',
    '云杉本季已支付云存储费。',
    '云杉本季已向山海付款。',
    '云杉本季已向山海支付存储费。',
  ])
    assert.ok(premiseIssue(text, cited), text);
});

test('a named payment described as a lead keeps the project even when the fee precedes 实付', () => {
  const evidence = ['云杉科技本季已向山海科技支付云存储费。', '山海科技本季已向云杉科技支付安装费。'];
  const rationale = '已有云杉向山海的云存储实付线索，先核续付；安装费仅一次性，暂缓。';
  assert.equal(premiseIssue(rationale, evidence), undefined);
  assert.equal(premiseIssue('已有山海向云杉的安装费实付凭据。', evidence), undefined);
  assert.ok(premiseIssue(rationale, [...evidence, '云杉集团已向山海科技支付云存储费。']));
  for (const text of [
    '已有山海向云杉的云存储实付线索。',
    '已有云杉向山海的安装实付线索。',
    '已有云杉向星云的云存储实付线索。',
    '山海科技向云杉科技收取的安装费最值得继续追踪。',
    '已有云杉向山海的存储实付线索。',
  ])
    assert.ok(premiseIssue(text, evidence), text);
});

test('a bill can identify the payer before a description of the fixed contract and seats', async () => {
  const quote = '甲团队本合同席位不变，二季度实际付款100元。';
  const inference = '该账单记录甲团队在合同和席位不变下发生二季度实付，但与其他记录冲突。';
  const job = await review(quote + quote.replace('100', '60'), {
    ...answer(),
    pro: [fact(inference), fact('另一账单也记录同季同口径实付，但所载结果与前者冲突。', 2)],
  });
  const finding = job.explore!.roles.business!.findings[0]!;
  assert.equal(finding.inference, inference);
  assert.equal(finding.attribution, 'customer');
  assert.equal(finding.refs[0]!.quote, quote);
  assert.ok(premiseIssue(inference.replace('甲团队', '乙团队'), [quote]));
  assert.ok(premiseIssue(inference.replace('二季度', '三季度'), [quote]));
  assert.equal(premiseIssue('同一合同可能另有补差结算，使季度实际付款增加。', [quote]), undefined);
});

test('a first receipt can show who paid without claiming an increase over the prior quarter', async () => {
  const quote = '甲团队本合同席位不变，一季度实际付款80元。';
  const inference = '原句只表明甲团队本季发生实际付款，不能表明较上季增加。';
  const job = await review(quote, { ...answer(), pro: [fact(inference)] });
  assert.equal(job.explore!.roles.business!.findings[0]!.inference, inference);
  assert.ok(premiseIssue(inference.replace('甲团队', '乙团队'), [quote]));
  assert.ok(premiseIssue(inference.replace('付款', '收款'), [quote]));
  assert.ok(premiseIssue(inference.replace('本季', '二季度'), [quote]));
});

test('a forecast tracing future collections to a payer agrees with the payer-side signal', async () => {
  const quote = '云杉科技本季已向山海科技支付云存储费。';
  const inference = '该回单表明云杉科技在本季向山海科技实际支付了云存储费，山海科技是收款方。';
  const claim = '我预计山海科技来自云杉科技的云存储收入会延续，优先追踪该笔收入。';
  const rationale = '云存储费已有实际付款，具备追踪基础；安装费属偶发结算，不列优先。';
  const data = {
    ...answer(),
    pro: [fact(inference)],
    claim,
    rationale,
    signal: { ...signal, subject: '云杉科技向山海科技支付的云存储费' },
  };
  const job = await review(quote, data);
  const finding = job.explore!.roles.business!.findings[0]!;
  assert.equal(finding.inference, inference);
  assert.equal(finding.refs[0]!.quote, quote);
  assert.equal(job.explore!.brief!.claim, claim);
  assert.equal(job.explore!.brief!.rationale, rationale);
  assert.equal(job.explore!.brief!.signalWarning, undefined);
  const reverse = await review(quote, {
    ...data,
    signal: { ...signal, subject: '山海科技向云杉科技支付的云存储费' },
  });
  assert.ok(reverse.explore!.brief!.signalWarning);
  assert.ok(premiseIssue('云杉科技向山海科技支付云存储费。', ['山海科技来自云杉科技的云存储收入按月确认。']));
  for (const text of [
    '该回单表明山海科技在本季向云杉科技实际支付了云存储费。',
    '我预计云杉科技来自山海科技的云存储收入会延续。',
    '我预计山海科技来自青松医院的云存储收入会延续。',
    '我预计山海科技来自云杉科技的云主机收入会延续。',
    '云主机费已有实际付款。',
  ])
    assert.ok(premiseIssue(text, [quote]), text);
});

test('a missing comparison bill or a hypothesis about increases does not negate the payment itself', () => {
  const receipts = ['甲团队本合同席位不变，二季度实际付款100元。', '甲团队本季度退款率为零。'];
  for (const text of [
    '查上期实付。',
    '暂缓甲团队合同同席位前期实付账单',
    '暂缓甲团队付款，查同口径回单',
    '该账单只记载当季实际付款，未提供上期同口径记录。',
    '仅说明甲团队当季有实际付款，无法确认付款增加。',
    '原句显示甲团队当季有实付且没有退款，但仍不能单独证明付款增加。',
    '当轮只有甲团队当季实付，缺上季同口径原件，无法确认增量，故暂缓。',
    '我怀疑甲团队本季度实际付款没有增加。',
    '我怀疑甲团队在合同和席位不变下当季实际付款未较上期增加，需以同口径回单核验。',
    '我怀疑同合同同席位下甲团队本季实际付款并未增加。',
  ])
    assert.equal(premiseIssue(text, receipts), undefined, text);
  for (const text of [
    '甲团队本季度未实际付款。',
    '我怀疑乙团队本季度实际付款没有增加。',
    '仅说明乙团队当季有实际付款。',
    '甲团队上季度已实际付款。',
  ])
    assert.ok(premiseIssue(text, receipts), text);
});

test('a hypothesis about a payment not increasing differs from one about no extra payment', () => {
  for (const [claim, supports, weakens] of [
    [
      '我怀疑甲团队在合同和席位不变下当季实际付款未较上期增加，需以同口径回单核验。',
      '当季同口径实付不高于上期',
      '当季同口径实付高于上期',
    ],
    [
      '我预计该团队下一结算期的代码助手新增调用仍不形成额外实付。',
      '仍在同一赠额内且无新增实付，支持未获额外收入',
      '出现同客户同项目的超量计费实付，削弱未获额外收入',
    ],
  ] as const) {
    const brief: Brief = {
      ...answer(),
      claim,
      decision: 'defer',
      pro: [],
      contra: [],
      signal: { ...signal, supports, weakens },
    };
    alignPaymentSignal(brief);
    assert.equal(brief.claim, claim);
    assert.equal(brief.signalWarning, undefined);
    assert.equal(brief.signal.supports, supports);
    assert.equal(brief.signal.weakens, weakens);
  }
});

test('an old frozen multi-role result keeps its spelling and citations when resumed under tighter premise checks', async () => {
  const quote = '同一客户已按年度合同续费并实际付款，单价与去年相同。';
  const job = newDiscoveryJob('explore', {
    members: [],
    companies: [],
    universeVersion: 0,
    question: '合同会续费吗？',
    explore: {
      mode: 'verify',
      strategy: 'roles',
      observationId: 'obs_old',
      expectedVersion: 0,
      notes: [{ title: '账单', text: quote }],
    },
  });
  const passages = [
    {
      kind: 'note' as const,
      id: 'p_1',
      title: '账单',
      text: quote,
      sourceId: 'note_1',
      hash: 'fixture',
      start: 0,
      fetchedAt: job.createdAt,
    },
  ];
  const old = {
    role: 'business' as const,
    hypothesis: '核实续费',
    gaps: [],
    findings: [
      {
        id: 'business:0',
        attribution: 'customer' as const,
        inference: '续费说明存在增量收入。',
        refs: [{ passageId: 'p_1', quote }],
      },
    ],
  };
  job.explore = {
    stage: 'synthesis',
    outcome: undefined,
    collection: { pages: [], failed: [], frozen: true },
    passages,
    materialKey: materialKey(passages),
    roles: {
      industry: { role: 'industry', hypothesis: '待查', gaps: [], findings: [] },
      challenge: { role: 'challenge', hypothesis: '待查', gaps: [], findings: [] },
      business: structuredClone(old),
    },
  };
  const blocked = async () => {
    throw Error('unexpected request');
  };
  await runObservation({
    job,
    signal: new AbortController().signal,
    documents: async () => [],
    secrets: [],
    reader: { read: blocked, search: blocked },
    save: () => {},
    request: async ({ messages }) => {
      const data = JSON.parse(messages[1]!.content);
      assert.equal(data.role, 'synthesis');
      assert.doesNotMatch(data.roles.business.findings[0].inference, /存在增量收入/);
      return { content: JSON.stringify({ ...answer(), pro: ['business:0'] }) };
    },
  });
  assert.equal(job.explore!.outcome, 'draft', job.error);
  assert.deepEqual(job.explore!.roles.business, old);
  assert.equal(job.counts.modelRequests, 1);
});

test('a positive receipt with a negated chargeback stays positive, while mixed and one-sided checks require review', async () => {
  const quote = '客户已经支付服务费。';
  const paid = '客户继续实付且没有发生退款。';
  const ended = '客户终止续约。';
  const data = {
    ...answer(),
    claim: '我预计客户会继续实付。',
    signal: { ...signal, supports: paid, weakens: ended },
  };
  const valid = (await review(quote, data)).explore!.brief!;
  assert.equal(valid.signalWarning, undefined);
  assert.equal(valid.signal.supports, paid);
  const invalid = (
    await review(quote, { ...data, signal: { ...signal, supports: ended, weakens: '客户仍在原包年内' } })
  ).explore!.brief!;
  assert.ok(invalid.signalWarning);
});

test('nonpayment and independently held guarantees cannot become valid service receipts just by being selected as support', async () => {
  for (const quote of [
    '客户本月未实际支付服务费。',
    '甲客户向托管账户支付保证金，服务商无权动用，原款将全额返还且不抵扣服务费。',
    '本季免费试用，客户尚未付费。',
  ]) {
    const job = await review(quote, { ...answer(), pro: [fact('已形成未撤销的服务费实付。')] });
    assert.equal(job.explore!.brief?.decision, 'defer', quote);
    assert.doesNotMatch(job.explore!.roles.business!.findings[0]!.inference, /已形成未撤销的服务费实付/);
  }
});

test('ambiguous or prospective terms cannot generate a factual confirmation of termination or a paid discount cycle', async () => {
  for (const quote of ['如合同已经终止且账单作废，需通知供应商。', '客户可能实际付款，首月或有折扣。']) {
    const data = quote.startsWith('如')
      ? { ...answer(), decision: 'defer', pro: [], contra: [fact('待查合同。')] }
      : answer();
    const job = await review(quote, data);
    assert.doesNotMatch(job.explore!.brief!.reviewNote ?? '', /原合同结清|首期到账/);
  }
});

test('literal filing product names with digits survive both arms without permitting invented quantities or identifiers', async () => {
  const text = 'Our premium plan subscriptions include Nimbus 360 Studio, P5 and P7. Usage grew.';
  for (const roles of [false, true]) {
    const data = {
      ...answer(),
      decision: 'defer',
      pro: [fact('披露提到 Nimbus 360 Studio、P5 和 P7。')],
      focus: '暂缓，先核实 Nimbus 360 Studio 续费',
      rationale: 'Nimbus 360 Studio 缺少独立续费。',
      signal: { ...signal, subject: 'Nimbus 360 Studio' },
    };
    const job = await review(text, data, { roles, filing: true });
    assert.equal(job.explore?.outcome, 'draft', job.error);
    assert.match(job.explore!.roles.business!.findings[0]!.inference, /Nimbus 360 Studio/);
    for (const inference of [
      '披露提到 Nimbus 361 Studio。',
      '披露提到 P8。',
      'Nimbus 360 Studio 有 360 个付费用户。',
      'Nimbus 360 Studio 实收增加 360 元。',
    ]) {
      const bad = await review(text, { ...data, pro: [fact(inference)] }, { roles, filing: true });
      assert.equal(bad.status, 'failed', inference);
    }
  }
});

test('an empty deferral lists only the matching filing sentence as neutral context, with exact offsets', async () => {
  const { projection } = await import('../src/observation-routes.js');
  const lead = 'Bookings changed. ';
  const exact = 'CloudBeam fees reflect bundled usage across plans.';
  const data = { ...answer(), decision: 'defer', pro: [], contra: [], rationale: '没有直接证据。' };
  for (const roles of [false, true]) {
    const result = await review(lead + exact + ' Other subscriptions were unchanged.', data, {
      roles,
      filing: true,
      question: 'CloudBeam 续约有实付凭据吗？',
    });
    const state = result.explore!;
    assert.equal(state.outcome, 'insufficient');
    assert.equal(state.brief, undefined);
    assert.deepEqual(state.context, [{ passageId: 'p_1', quote: exact }]);
    const visible = projection(result, {} as never) as any;
    assert.equal(visible.explore.context[0].offset, lead.length);
    assert.equal(visible.explore.passages, undefined);
    const other = await review(lead + exact, data, { roles, filing: true, question: 'Beam 续费有实付吗？' });
    assert.equal(other.explore!.context, undefined);
  }
});

test('a replaced model assertion cannot leave a stale warning on a fully rebuilt retention test', async () => {
  const job = await review('客户已经按年度合同续费并实际付款，单价与去年相同。', {
    ...answer(),
    claim: '我怀疑这次续费已经形成新增收入。',
  });
  const brief = job.explore!.brief!;
  assert.match(brief.claim!, /原价/);
  assert.equal(brief.signalWarning, undefined);
});

test('an introductory rate cannot be called a discount without a price comparison', async () => {
  const job = await review('甲客户按重开账单已实际支付费用。重开价只适用于首月，下月恢复正常单价。', {
    ...answer(),
    contra: [fact('重开条件属于首月折扣。', 2)],
  });
  assert.doesNotMatch(job.explore!.roles.challenge!.findings[0]!.inference, /属于首月折扣/);
});

test('a receipt with a forecast or unrelated pricing detail cannot trigger a new unsupported assumption', async () => {
  const quote = '甲客户已经实际付款。乙客户下月将开启首月限时折扣。';
  const job = await review(quote, { ...answer(), contra: [fact('乙客户可能享受折扣。', 2)] });
  assert.doesNotMatch(job.explore!.brief!.reviewNote ?? '', /常价/);
});

test('an invalid role with uncited financial results still fails without creating a staged draft', async () => {
  const job = await review(
    '甲客户本季支付服务费。',
    { ...answer(), pro: [fact('没有利润说明，但已盈利。')] },
    { roles: true }
  );
  assert.equal(job.error, 'INVALID_ROLE_RESULT');
  assert.equal(job.explore!.stage, 'business');
  assert.equal(job.explore!.roles.business, undefined);
  assert.equal(job.resumable, true);
});

test('denying a scoped customer revenue improvement is safe without permitting an independent positive assertion', async () => {
  const quote = '客户同口径总支出与上季相同。';
  const data = {
    ...answer(),
    decision: 'defer',
    pro: [],
    rationale: '没有足够证据。',
    contra: [fact('客户同口径总支出与上季相同，未见单客户收入改善。')],
  };
  for (const roles of [false, true]) {
    const job = await review(quote, data, { roles });
    assert.equal(job.explore!.brief?.decision, 'defer', job.error);
    for (const invalid of [
      '未见单客户收入改善但本季净利润增长。',
      '未见单客户收入改善，集团营收增长。',
      '未见客户投诉且单客户收入改善。',
      '未见单客户收入改善且利润增长。',
    ]) {
      assert.equal(
        (await review(quote, { ...data, contra: [fact(invalid)] }, { roles })).status,
        'failed',
        invalid
      );
    }
  }
});

test('recurring metered billing is checked on the next invoice rather than with this period or another product', async () => {
  const quote = '本季额外的测试分钟已单独结算，团队实际多付了测试费。助手调用仍在席位赠额内，不另收费。';
  const data = {
    ...answer(),
    claim: '我预计测试服务本季的额外结算已构成真实增量付费。',
    signal: {
      ...signal,
      subject: '同一团队测试分钟',
      basis: '本季测试费结算单',
      period: '本季结算期',
      supports: '测试费再次单独结算并实付',
    },
    contra: [fact('使用助手仍在赠额内。', 2)],
  };
  for (const roles of [false, true]) {
    const job = await review(quote, data, { roles, question: '先查自动化测试还是编程助手？' });
    const brief = job.explore!.brief!;
    assert.deepEqual(brief.contra, []);
    assert.match(brief.claim!, /下期|下一个|下一/);
    assert.match(brief.signal.period, /下/);
    assert.match(brief.signal.basis, /成本/);
    assert.match(brief.signal.supports, /实付|付款/);
    assert.match(brief.signal.weakens, /包年|额外|退款|赠额/);
    const conflict = await review(
      quote.replace('助手调用', '测试分钟'),
      { ...data, contra: [fact('同一批测试分钟仍在赠额内。', 2)] },
      { roles }
    );
    assert.deepEqual(conflict.explore!.brief!.contra, ['challenge:0']);
  }
});

test('a free trial cannot decide a product profit question on subscription evidence alone', async () => {
  const job = await review(
    '客服平台免费试用，报价尚未确定。',
    {
      ...answer(),
      decision: 'defer',
      claim: '我怀疑平台尚未形成付费。',
      pro: [],
      contra: [fact('试用还在免费期。')],
      signal: { ...signal, subject: '该产品的付费试点', supports: '仍在免费试用', weakens: '出现实付' },
    },
    { question: '客服软件商已能多赚钱吗？' }
  );
  const brief = job.explore!.brief!;
  assert.match(brief.signal.basis, /产品.*成本/);
  assert.match(brief.signal.ifMissing, /利润|盈利/);
  assert.equal(brief.signal.supports, '仍在免费试用');
});

test('refunded receipts can leave the profit question open, without claiming that a replacement payment occurred', async () => {
  const text = '甲团队为新增服务实际付款。该笔款项随后已全额退款。';
  const data = {
    ...answer(),
    decision: 'defer',
    pro: [],
    contra: [fact('该笔已全额退款。', 2)],
    rationale: '退款后没有其他实付凭证。',
    alternative: '退款后甲团队重新付款且未再退款。',
  };
  for (const claim of [
    '我预计尚无未撤销客户实付，谁赚到钱仍难认定。',
    '我怀疑目前没有哪方从这笔结算中赚到钱。',
  ]) {
    const result = await review(text, { ...data, claim });
    const brief = result.explore!.brief!;
    assert.equal(brief?.decision, 'defer', result.error);
    assert.doesNotMatch(brief.claim!, /赚到钱/);
    assert.match(brief.signal.supports, /退款|撤销/);
    assert.match(brief.signal.weakens, /实付|实际收款/);
    assert.match(brief.alternative, /可能|待核/);
  }
  for (const claim of [
    '客户已经赚到钱。',
    '谁赚到钱仍难认定，但供应商赚到了钱。',
    '没有哪方亏损，已赚到钱。',
  ]) {
    assert.equal((await review(text, { ...data, claim })).status, 'failed');
  }
});

test('equivalent settlement words do not create a payer mismatch, and a truthful delivery caveat stays visible', async () => {
  const text = '门店已支付摄像头安装费，合同约定安装服务一次交付。平台仍在免费试用。';
  const job = await review(text, {
    ...answer(),
    claim: '我预计应先核实安装费实付与交付，平台仍在试用。',
    pro: [fact('门店已实付摄像头安装费。')],
    contra: [fact('平台仅在免费试用。', 2)],
    rationale: '安装费已有实付凭据但仅约定交付，平台仍在免费试用。',
    signal: { ...signal, subject: '安装与平台服务', basis: '安装费付款回单和验收单，核对平台试用条款' },
  });
  assert.match(job.explore!.roles.business!.findings[0]!.inference, /安装费/);
  assert.match(job.explore!.brief!.rationale, /平台.*试用/);
  assert.doesNotMatch(job.explore!.brief!.rationale, /已交付/);
});

test('confirmation of settlement does not imply an increase after associated variable costs', async () => {
  const job = await review(
    '服务费按同一档包年合同结算，客户未发生任何加付。按次承担的远程接管费用上升，未披露金额。',
    {
      ...answer(),
      decision: 'defer',
      pro: [],
      claim: '我预计服务商不会留下更多服务费。',
      contra: [fact('没有加付。'), fact('接管费用增加。', 2)],
      signal: { ...signal, subject: '供应商服务费留存', supports: '没有加付', weakens: '合同提价' },
    },
    { question: '服务商能留下更多服务费吗？' }
  );
  const brief = job.explore!.brief!;
  assert.match(brief.signal.basis, /接管费用/);
  assert.match(brief.signal.weakens, /扣除|超过|高于/);
  assert.match(brief.signal.ifMissing, /成本|费用/);
  assert.doesNotMatch(brief.rationale, /净利下降/);
});

test('a directly linked deposit sentence travels with the restriction and both retain their original text', async () => {
  const lead = '本月甲客户支付保证金到托管账户。';
  const rule = '供应商无权动用，款项将全额返还给客户，不抵扣服务费。';
  const job = await review(lead + rule + '同一合同尚未通过终验。', {
    ...answer(),
    decision: 'defer',
    pro: [],
    claim: '我预计尚未落实服务费。',
    contra: [fact('保证金不抵扣服务费。', 2), fact('终验还未通过。', 3)],
  });
  const refs = job.explore!.roles.challenge!.findings[0]!.refs;
  assert.deepEqual(
    refs.map((r) => r.quote),
    [lead, rule]
  );
  assert.match(job.explore!.brief!.signal.weakens, /终验.*实付/);
});

test('a linked first-period price restriction is checked even when the selected two sentences only show the re-payment', async () => {
  const paid = '甲客户按重开账单实际支付服务费。此笔重付款已到账且未退款。';
  const term = '重开价只适用于首月，下月恢复正常单价。';
  const pro = [{ ...fact('原款重新结算并到账。'), refs: [...fact('').refs, ...fact('', 2).refs] }];
  const job = await review(paid + term, { ...answer(), pro });
  assert.match(job.explore!.brief!.signal.supports, /常价/);
  assert.equal(job.explore!.roles.business!.findings[0]!.refs.length, 2);
  assert.equal(job.explore!.context?.[0]?.quote, term);
  const unrelated = await review(paid + '乙客户重开价只适用于首月，下月恢复正常单价。', { ...answer(), pro });
  assert.doesNotMatch(unrelated.explore!.brief!.signal.supports, /常价/);
  assert.equal(unrelated.explore!.context, undefined);
});

test('one temporary purchase and an unrelated included service are not a two-direction conflict', async () => {
  const job = await review(
    '甲社为临时增加的人工校对工时另行实付。后续未承诺加购。',
    {
      ...answer(),
      claim: '我预计先追踪人工校对的另行实付，接口无新增付费。',
      contra: [fact('临时加购可能不再持续。', 2)],
      signal: {
        ...signal,
        subject: '甲社人工校对及接口',
        supports: '人工校对实付且接口没有新增付款',
        weakens: '人工校对退款或接口已付款',
      },
    },
    { question: '接口调用收费和人工校对先查哪项？' }
  );
  const brief = job.explore!.brief!;
  assert.equal(brief.signalWarning, undefined);
  assert.match(brief.signal.period, /下/);
  assert.match(brief.claim!, /临时|重复/);
  assert.match(brief.signal.weakens, /续购|另付/);
  assert.match(brief.signal.basis, /分项/);
});

test('a pending expense may restrict a currency comparison without entering the calculation as a paid cost', async () => {
  const known = '本季配音新增实收 20 万美元，对应新增推理费用 30 万元人民币。';
  const restriction = '下期折扣尚未签订，本季实际审核费用尚未结算。';
  const job = await review(known + restriction, {
    ...answer(),
    claim: '我预计本季实收能覆盖全部费用。',
    alternative: '可能因审核费用超预期而不足。',
  });
  const state = job.explore!;
  assert.equal(state.brief?.calculation, undefined);
  assert.equal(state.context?.[0]?.quote, restriction);
  assert.match(state.brief!.signal.basis, /审核费用/);
  assert.match(state.brief!.signal.subject, /全部|审核/);
  assert.equal(state.roles.business!.findings[0]!.refs.length, 1);
});

test('a named segment attribution stays neutral and does not grant a baseline payment', async () => {
  const { assertBaseline } = await import('../src/observation-comparison.js');
  const quote = 'Nimbus service usage and premium seat upgrades drove commercial cloud revenue.';
  const job = await review(
    quote,
    { ...answer(), pro: [fact('披露提及套餐升级。')] },
    { roles: true, filing: true, question: 'Nimbus 的新增付款能确认吗？' }
  );
  const state = job.explore!;
  assert.deepEqual(state.brief?.pro, []);
  assert.deepEqual(state.context, [{ passageId: 'p_1', quote }]);
  assert.throws(
    () =>
      assertBaseline(
        { ...job.input.explore!, priorJobId: job.id, baseline: { passageId: 'p_1', quote } },
        job
      ),
    /INVALID_BASELINE/
  );
});

test('a shared paid line may challenge renewal only when the cited text also describes a genuine limitation', async () => {
  const lead = '本季同一团队已实际付费';
  const data = { ...answer(), contra: [fact('包年内尚有大量闲置额度，持续付费仍待验证。')] };
  for (const roles of [false, true]) {
    const good = await review(lead + '，但包年内仍有大量闲置额度。', data, { roles });
    assert.deepEqual(good.explore!.brief?.contra, ['challenge:0'], good.error);
    assert.deepEqual(good.explore!.brief?.pro, ['business:0']);
    assert.match(good.explore!.brief!.gaps.join(''), /独立/);
    for (const end of ['。', '，未发生退款。', '，包年内没有闲置额度。']) {
      const bad = await review(lead + end, data, { roles });
      assert.deepEqual(bad.explore!.brief?.contra, [], end);
      assert.equal(bad.explore!.roles.challenge!.findings.length, 1);
    }
    const copy = await review(
      lead + '，但包年内仍有大量闲置额度。',
      { ...answer(), contra: answer().pro },
      { roles }
    );
    assert.deepEqual(copy.explore!.brief?.contra, []);
  }
});

test('a common payment warning cannot collapse a bank rejection and its conflicting purchase record', async () => {
  const refusal = '远帆团队本季扣款申请被银行拒绝执行，商户入账为零。';
  const bill = '远帆团队本合同席位不变，第二季度实际付款1620元。';
  const data = {
    ...answer(),
    decision: 'defer',
    pro: [fact('北岸团队已支付服务费。')],
    contra: [
      fact('东岚公司已向远帆团队实际付款。'),
      { ...fact('第三公司本季已支付服务费。'), refs: [...fact('', 2).refs, ...fact('').refs] },
    ],
  };
  for (const roles of [false, true]) {
    const { explore } = await review(refusal + bill, data, { roles });
    const challenges = explore!.roles.challenge!.findings;
    assert.match(challenges[0]!.inference, /核对付款方/);
    assert.equal(challenges[0]!.inference, explore!.roles.business!.findings[0]!.inference);
    assert.deepEqual(explore!.brief!.contra, ['challenge:0', 'challenge:1']);
    assert.deepEqual(challenges.map((f) => f.refs.map((r) => r.quote)), [[refusal], [bill, refusal]]);
    assert.doesNotMatch(explore!.brief!.gaps.join(''), /未找到有原文支持的反证/);
    const duplicate = await review(bill, { ...data, contra: [data.contra[0]!] }, { roles });
    assert.deepEqual(duplicate.explore!.brief!.contra, []);
  }
});

test('channel prepayment, absent renewal commitment and end-user nonpayment retain both sides of the evidence', async () => {
  const paid = '松湖教育作为经销商，本季已向云杉科技实际支付口语评测工具的渠道预购款，云杉科技确认到账。';
  const limit = '该款只覆盖本季试点，松湖教育未承诺续购。';
  const school = '青湾学校是该批口语评测账号的实际使用方，松湖教育已向青湾学校开票，青湾学校截至季末仍未向松湖教育付款。';
  const combined = [...fact('').refs, ...fact('', 2).refs];
  const data = {
    ...answer(),
    pro: [
      fact('截至季末，青湾学校在口语评测账号项目上仍未向松湖教育付款，开票不等于实付。', 3),
      { ...fact('松湖教育作为经销商就口语评测工具渠道预购款向云杉科技实际付款，云杉科技确认到账。'), refs: combined },
      fact('本季服务商的实际收款来自经销商渠道预购，不能证明终端学校已付款或愿意长期付费。'),
    ],
    contra: [
      { ...fact('松湖教育在本季就口语评测工具的渠道预购款向云杉科技付款，且该款仅覆盖试点、未承诺续购。'), refs: combined },
      fact('青湾学校是实际使用方、松湖教育已向其开票，但截至季末学校仍未向松湖教育付款。', 3),
    ],
    claim: '我预计青湾学校未直接付费，学校长期付费意愿待续购凭据验证。',
    rationale: '已有确认到账的试点预购实付，先查该款；学校未付款且无续购承诺，其余暂缓。',
    signal: { ...signal, subject: '青湾学校本季实付' },
  };
  for (const roles of [false, true]) {
    const { explore } = await review(paid + limit + school, data, { roles });
    const findings = [...explore!.roles.business!.findings, ...explore!.roles.challenge!.findings];
    assert.deepEqual(findings.map((f) => f.inference), [...data.pro, ...data.contra].map((f) => f.inference));
    assert.deepEqual(explore!.brief!.contra, ['challenge:0', 'challenge:1']);
    assert.deepEqual(findings.slice(-2).map((f) => f.refs.map((r) => r.quote)), [[paid, limit], [school]]);
    assert.equal(explore!.brief!.rationale, data.rationale);
    assert.equal(explore!.brief!.claim, data.claim);
  }
});

test('a paid installation and another free trial are a joint claim, with a counterexample on either side', async () => {
  const text = '同批客户已支付设备安装费，合同约定安装服务一次交付。平台仍在免费试用，试用结束可停用。';
  const job = await review(text, {
    ...answer(),
    claim: '我预计应先核实安装费实付与交付，平台尚无付费留存。',
    pro: [fact('已付安装费，对应约定的交付。')],
    contra: [fact('平台仅在免费试用。', 2)],
    rationale: '安装费已有实付凭据但仅约定交付，平台仍在免费试用。',
    signal: {
      ...signal,
      subject: '安装与平台服务',
      basis: '安装费付款回单和验收单',
      supports: '安装费付款与验收原件齐全且平台无付费记录',
      weakens: '出现平台付费凭证或安装费被冲销退款',
    },
  });
  const brief = job.explore!.brief!;
  assert.equal(brief.signalWarning, undefined);
  assert.match(brief.claim!, /预计.+验收.+试用/);
  assert.match(brief.signal.basis, /验收.+试用/);
  assert.match(brief.signal.supports, /验收.+未|验收.+没有/);
  assert.match(brief.signal.weakens, /未交付|未通过验收|验收失败/);
  assert.match(brief.signal.weakens, /实付|单独付费/);
});

test('a pair of allowance-only paths needs actual payment for either, with terms cited from the matching adjacent sentence only', async () => {
  const lead = '甲团队的客服调用量翻倍，席位数不变。';
  const limit = '合同约定客服调用仍在赠额内，不另收费。';
  const other = '本季计算用量仍在包年闲置额度内，团队没有额外支付服务费。';
  const data = {
    ...answer(),
    decision: 'defer',
    claim: '我预计两项服务均无新增实付。',
    rationale: '用量处在额度内。',
    pro: [fact('客服用量增加，合同约定赠额内不另收费。'), fact('计算额度尚未用完。', 3)],
    signal: {
      ...signal,
      subject: '计算和客服费用',
      supports: '均无新增收费',
      weakens: '任一产品超额计费或实付',
    },
  };
  const job = await review(lead + limit + other, data, { roles: true });
  const state = job.explore!;
  assert.deepEqual(
    state.roles.business!.findings[0]!.refs.map((r) => r.quote),
    [lead, limit]
  );
  assert.match(state.brief!.signal.basis, /分项/);
  assert.match(state.brief!.signal.weakens, /实付/);
  assert.doesNotMatch(state.brief!.signal.weakens, /计费或/);
  for (const changed of [limit.replace('客服', '账单'), limit.replace('合同', '乙团队合同')]) {
    const denied = await review(lead + changed + other, data, { roles: true });
    const f = denied.explore!.roles.business!.findings[0]!;
    assert.deepEqual(
      f.refs.map((r) => r.quote),
      [lead]
    );
    assert.doesNotMatch(f.inference, /约定赠额内不另收费/);
  }
});

test('future tense alone never negates a positive recurring-payment prediction', async () => {
  const data = {
    ...answer(),
    claim: '我预计未来仍会继续实付。',
    signal: { ...signal, supports: '客户再次实付', weakens: '客户退出' },
  };
  const ok = await review('客户已经实付。', data);
  assert.equal(ok.explore!.brief!.signal.supports, data.signal.supports);
  const neg = await review('客户已经实付。', { ...data, claim: '我预计客户不会继续实付。' });
  assert.equal(neg.explore!.brief!.signal.supports, data.signal.weakens);
});

test('a combined pro finding cannot swallow a separately cited non-renewal or multiply a renewal', async () => {
  const paid = '一位客户按年续费并实际付款，单价与去年相同。',
    loss = '另一位客户没有续费，改用免费服务。';
  const both = { ...fact('客户中有续费也有退出。'), refs: [...fact('').refs, ...fact('', 2).refs] };
  for (const roles of [false, true]) {
    const result = await review(
      paid + loss,
      {
        ...answer(),
        pro: [both, fact('客户已续费。')],
        contra: [fact('另一位客户未续费，改用免费服务。', 2)],
      },
      { roles }
    );
    const state = result.explore!;
    assert.deepEqual(state.brief!.pro, ['business:1']);
    assert.deepEqual(state.brief!.contra, ['challenge:0']);
    assert.equal(state.roles.business!.findings[0]!.refs.length, 2);
  }
});

test('historical receipts and allowance limitations remain visible in a negative payment hypothesis', async () => {
  const line = '甲团队为额外工时实际付款。',
    reversal = '该笔款项随后已全额退款。';
  const data = {
    ...answer(),
    decision: 'defer',
    claim: '我怀疑没有未撤销的付款。',
    rationale: '款项已全部退回。',
    contra: [fact('随后全部退款。', 2)],
  };
  const reversed = await review(line + reversal, data);
  assert.deepEqual(reversed.explore!.brief!.pro, ['business:0']);
  assert.deepEqual(reversed.explore!.brief!.contra, ['challenge:0']);
  assert.equal(reversed.explore!.roles.business!.findings[0]!.refs[0]!.quote, line);
  const unchanged = await review(line + '另一笔款项随后已全额退款。', data);
  assert.deepEqual(unchanged.explore!.brief!.pro, ['business:0']);
  const allowance = '本期仍在包年额度内，没有额外支付服务费。';
  const only = await review(
    allowance,
    { ...data, pro: [fact('没有额外支付服务费。')], contra: [] },
    { roles: true }
  );
  assert.deepEqual(only.explore!.brief!.pro, ['business:0']);
  assert.equal(only.explore!.roles.business!.findings[0]!.refs[0]!.quote, allowance);
});

test('a metered payment remains verifiable even if an uncited alternative product is removed from the summary', async () => {
  const paid = '本月新增测试分钟已单独结算，甲团队实际多付了测试费。';
  const term = '采购合同中，助手调用仍在席位赠额内，不另收费。';
  const data = {
    ...answer(),
    rationale: '测试服务有实际多付凭据，助手调用仍在赠额内。',
    signal: { ...signal, subject: '甲团队测试分钟' },
  };
  const options = { question: '编程助手与云测哪个先跟踪？' };
  const result = await review(paid + term, data, options);
  assert.match(result.explore!.brief!.rationale, /实付|多付/);
  assert.deepEqual(result.explore!.brief!.contra, []);
  assert.doesNotMatch(result.explore!.brief!.rationale, /助手调用仍在赠额内/);
  const other = await review(paid + '乙团队' + term, data, options);
  assert.equal(other.explore!.context, undefined);
  assert.doesNotMatch(other.explore!.brief!.rationale, /助手调用仍在赠额内/);
});

test('a documented payment without an explicit reversal check cannot certify non-reversal', async () => {
  const line = '甲团队为额外工时实际付款。';
  const data = {
    ...answer(),
    rationale: '已有未撤销的额外实付。',
    pro: [fact('已构成未撤销的增量实付凭据。')],
  };
  const unknown = await review(line, data);
  assert.doesNotMatch(unknown.explore!.roles.business!.findings[0]!.inference, /构成未撤销/);
  assert.doesNotMatch(unknown.explore!.brief!.rationale, /已有未撤销/);
  const paid = await review('甲团队为额外工时实际付款，款项未退款。', data);
  assert.match(paid.explore!.brief!.rationale, /实付/);
});

test('a cohort assertion for settlements needs an explicit linked scope and cannot merge the following period', async () => {
  const known = '本期新增实收 20 万美元，对应新增维护费用 30 万元人民币。';
  const note = '上述两项覆盖同一批客户，尚无实际结汇汇率。';
  const data = { ...answer(), claim: '本期实收预计能够覆盖成本。', pro: [fact('实收和费用对应同批客户。')] };
  const result = await review(known + note, data);
  assert.deepEqual(
    result.explore!.roles.business!.findings[0]!.refs.map((r) => r.quote),
    [known, note]
  );
  const unrelated = await review(known + note.replace('上述', '下期'), data);
  assert.equal(unrelated.explore!.roles.business!.findings[0]!.refs.length, 1);
  assert.doesNotMatch(unrelated.explore!.roles.business!.findings[0]!.inference, /对应同批客户/);
});

test('currency codes and fiscal labels cannot be laundered as literal product names from filings', async () => {
  for (const phrase of ['USD120', 'Q3', 'FY25', 'RMB 350']) {
    const text = 'Our subscription disclosures include ' + phrase + '.';
    const job = await review(
      text,
      { ...answer(), pro: [fact('另一项服务确认收款 ' + phrase + '。')] },
      { filing: true }
    );
    assert.equal(job.status, 'failed', phrase);
  }
});

test('a cited calendar period survives in a finding and a hypothesis without authorizing other numbers', async () => {
  const bill = '星河团队本合同席位不变，2026年第二季度实际付款3180.50元。';
  const other = '星河团队2027年第二季度实际付款900元。';
  const inference = '星河团队在2026年第二季度有一笔实际付款，且合同和席位未变。';
  const claim = '我预计星河团队2026年第二季度实际付款未增加。';
  const data = { ...answer(), claim, pro: [fact(inference)], signal: { ...signal, subject: '星河团队' } };
  for (const roles of [false, true]) {
    const job = await review(bill + other, data, { roles });
    const finding = job.explore?.roles.business?.findings[0];
    assert.equal(finding?.inference, inference, job.error);
    assert.equal(finding?.refs[0]?.quote, bill);
    assert.equal(job.explore?.brief?.claim, claim, job.error);
    for (const wrong of [
      inference.replace('2026年', '2027年'),
      inference.replace('2026年', '二〇二七年'),
      inference.replace('第二季度', '第三季度'),
      inference.replace('付款', '付款3180.50万元'),
      inference.replace('付款', '付款2026元'),
      inference.replace('付款', '付款三万元'),
      inference.replace('付款', '付款环比上升'),
      inference.replace('付款', '付款且利润增长'),
    ]) {
      const rejected = await review(bill + other, { ...data, pro: [fact(wrong)] }, { roles });
      assert.equal(rejected.status, 'failed', wrong);
      assert.equal(rejected.explore?.brief, undefined);
    }
    for (const wrong of [claim.replace('2026', '2027'), claim.replace('付款', '付款900元')]) {
      const rejected = await review(bill + other, { ...data, claim: wrong }, { roles });
      assert.equal(rejected.status, 'failed', wrong);
    }
    const conditional = await review('预计' + bill, data, { roles });
    assert.equal(conditional.status, 'failed');
  }
});

test('one gap may be a string and must pass the same bounds and claim checks as an array element', async () => {
  const quote = '客户按原价续费并实际支付服务费。';
  const gap = '同产品上期与本期实付金额及退款明细的可核对原件。';
  for (const roles of [false, true]) {
    const run = (gaps: unknown) => review(quote, Object.assign(answer(), { gaps }), { roles });
    const job = await run(gap);
    assert.equal(job.explore?.brief?.gaps[0], gap, job.error);
    for (const bad of [null, {}, 2, '', ' ', '缺'.repeat(301), '实收增加 10 元。', [gap, {}]]) {
      assert.equal((await run(bad)).status, 'failed', JSON.stringify(bad));
    }
  }
});

test('an uncited deferral discards numeric product identifiers in an unused signal without producing a draft', async () => {
  const data = { ...answer(), decision:'defer', pro:[], contra:[], rationale:'没有实付证据。',
    signal:{...signal,subject:'同一客户的 Nimbus 360 Studio'} };
  for (const roles of [false, true]) {
    const job = await review('Nimbus 360 Studio revenue includes bundled services.', data, {roles, filing:true});
    assert.equal(job.status,'partial');
    assert.equal(job.explore?.outcome,'insufficient');
    assert.equal(job.explore?.brief,undefined);
    assert.equal(job.resumable,false);
  }
});
