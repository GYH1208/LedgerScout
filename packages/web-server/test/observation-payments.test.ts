import assert from 'node:assert/strict';
import test from 'node:test';
import { newDiscoveryJob } from '../src/discovery-runtime.js';
import { premiseIssue } from '../src/observation-grounding.js';
import { runObservation } from '../src/observation-runtime.js';
import { projection } from '../src/observation-routes.js';
import type { DiscoveryStore } from '../src/discovery-store.js';

const fact = (inference: string, ...sentences: number[]) => ({
  attribution: 'customer',
  inference,
  refs: sentences.map((sentence) => ({ passageId: 'p_1', sentence })),
});
const receipt = '甲团队本月已向乙公司支付云测费。';
function proposal(payer = '甲团队') {
  const rationale = payer + '是云测费的直接付款人，乙公司是收款方。';
  return {
    decision: 'investigate',
    focus: '先查云测费续付回单',
    claim: '我预计' + payer + '下月仍会向乙公司支付云测费。',
    rationale,
    alternative: '本次可能是临时需求。',
    pro: [fact(rationale, 1)],
    contra: [] as ReturnType<typeof fact>[],
    signal: {
      subject: payer + '向乙公司支付的云测费',
      basis: '同一合同的结算单及回单',
      period: '下次结算时',
      supports: payer + '实际支付云测费',
      weakens: '合同终止或不再付款',
      ifMissing: '补查付款回单',
    },
    gaps: ['需补下期结算单。'],
  };
}

test('a named non-payment may use a synonymous verb but not reverse payer, status, period or fee', () => {
  const quote = '甲团队本季尚未向乙公司支付安装费。';
  assert.equal(premiseIssue('甲团队本季未实付安装费。', [quote]), undefined);
  for (const phrase of [
    '乙公司本季未实付安装费。', '甲团队本季已实付安装费。', '甲团队上季未实付安装费。', '甲团队本季未实付服务费。',
  ]) assert.ok(premiseIssue(phrase, [quote]), phrase);
  assert.ok(premiseIssue('甲团队本季未实付安装费。', ['甲团队本季已支付安装费。', '乙团队未付款。']));
});

test('absence of a refund must describe the service fee and not merely a missing voucher', () => {
  const check = (line: string) => premiseIssue('服务费未退款。', [line]);
  assert.equal(check('服务费已到账且截至月末无退款。'), undefined);
  for (const line of ['服务费无退款凭据。', '服务费已经退款。', '设备押金无退款。', '服务费未退款部分待核。'])
    assert.ok(check(line), line);
});

for (const strategy of ['single', 'roles'] as const) {
  // The model is the only stub. Run collection, quote resolution, validation
  // and all local rewrites before asserting on what the reader can confirm.
  async function review(text: string, data = proposal(), other?: string) {
    const job = newDiscoveryJob('explore', {
      members: [],
      companies: [],
      universeVersion: 0,
      question: '本期实际付款能持续吗？',
      explore: {
        mode: 'verify',
        strategy,
        observationId: 'obs_payments',
        expectedVersion: 0,
        notes: [{ title: '本期结算原件', text }, ...(other ? [{ title: '财务记录', text: other }] : [])],
      },
    });
    const forbidden = async () => {
      throw Error('unexpected data request');
    };
    await runObservation({
      job,
      save: () => {},
      secrets: [],
      documents: async () => [],
      signal: new AbortController().signal,
      reader: { search: forbidden, read: forbidden },
      request: async ({ messages }) => {
        const { role, passages } = JSON.parse(messages[1]!.content);
        if (other && passages) {
          const id = passages.find((p: { sourceId: string }) => p.sourceId === 'note_1').id;
          for (const f of [...data.pro, ...data.contra]) for (const ref of f.refs) ref.passageId = id;
        }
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
                  hypothesis: '需核实结算。',
                  gaps: [],
                  findings: role === 'business' ? data.pro : role === 'challenge' ? data.contra : [],
                };
        return { content: JSON.stringify(result) };
      },
    });
    assert.equal(job.explore?.outcome, 'draft', job.error ?? text);
    return { job, brief: job.explore!.brief!, finding: job.explore!.roles.business!.findings[0]! };
  }

  test(strategy + ' no refund is consistent with a positive payment hypothesis', async () => {
    const data = proposal();
    const paid = '甲团队实际支付云测费且未发生退款',
      lost = '甲团队停止付费或全额退款';
    for (const qualifier of ['未退款', '未发生退款', '没有退款', '未被冲销', '未退费']) {
      data.claim = '我预计同一客户下期仍会实付且' + qualifier + '。';
      for (const reversed of [false, true]) {
        data.signal.supports = reversed ? lost : paid;
        data.signal.weakens = reversed ? paid : lost;
        const { brief } = await review(receipt, data);
        assert.equal(brief.signal.supports, paid, data.claim);
        assert.equal(brief.signal.weakens, lost);
        assert.equal(brief.signalWarning, undefined);
      }
    }
  });

  test(strategy + ' a delegated receipt names the remitter, not the requester', async () => {
    for (const quote of [
      '甲团队本月的云测费由丙集团向乙公司支付，回单付款人为丙集团。',
      '甲团队本月已委托丙集团向乙公司支付云测费，回单付款人为丙集团。',
      '甲团队本月已委托丙集团向乙公司支付云测费，甲团队未直接付款，回单付款人为丙集团。',
      '丙集团代甲团队向乙公司实际支付云测费。',
      '甲团队的云测费由丙集团代为向乙公司实际支付云测费。',
    ]) {
      const data = proposal('丙集团');
      const valid = await review(quote, data);
      assert.equal(valid.finding.inference, data.rationale);
      assert.equal(valid.brief.claim, data.claim);
      assert.equal(valid.brief.signalWarning, undefined);
      const wrong = await review(quote);
      assert.notEqual(wrong.finding.inference, proposal().rationale);
      assert.notEqual(wrong.brief.claim, proposal().claim);
      assert.ok(wrong.brief.signalWarning);
      assert.equal(wrong.finding.refs[0]?.quote, quote);
    }
  });

  test(strategy + ' an instruction or proposed payment cannot stand in for a settled transfer', async () => {
    const data = proposal('丙集团');
    for (const quote of [
      '甲团队本月已委托丙集团向乙公司支付云测费。',
      '甲团队本月已委托丙集团向乙公司支付云测费，回单付款人为丁集团。',
      '丙集团下月将向乙公司支付云测费。',
    ]) {
      const { brief, finding } = await review(quote, data);
      assert.equal(brief.decision, 'defer', quote);
      assert.notEqual(finding.inference, data.rationale);
      assert.ok(premiseIssue('丙集团已向乙公司支付云测费。', [quote]));
    }
    const settled = '甲团队委托丙集团向乙公司实际支付云测费，回单付款人为丙集团。';
    assert.equal((await review(settled, data)).brief.decision, 'investigate');
  });

  test(strategy + ' a future change of payer stays a forecast when direct payment was denied', async () => {
    const quote =
      '海湾医院本季已委托澄阳集团向北原科技支付语音录入服务费，海湾医院未直接付款，回单付款人为澄阳集团。';
    const data = proposal();
    data.pro = [fact('本季语音录入服务费由海湾医院委托澄阳集团代付，回单付款人为澄阳集团。', 1)];
    data.rationale = '代付协议到期后需核对结算方。';
    data.claim = '我预计下季语音录入续付由海湾医院直接付款，澄阳集团不再垫付。';
    data.signal = {
      ...data.signal,
      subject: '海湾医院语音录入续付',
      supports: '回单付款人为海湾医院',
      weakens: '回单仍显示澄阳集团代付',
    };
    const { brief, finding } = await review(quote, data);
    assert.equal(brief.signalWarning, undefined);
    assert.equal(brief.claim, data.claim);
    assert.equal(finding.inference, data.pro[0]!.inference);
    assert.ok(premiseIssue('海湾医院本季是直接付款人。', [quote]));
    assert.ok(premiseIssue('回单付款人为海湾医院。', [quote]));
    assert.ok(premiseIssue(data.claim.replace('海湾医院', '绿港医院'), [quote]));
  });

  test(strategy + ' a completed refund overrides renewal despite a later negative clause', async () => {
    const original = '甲团队本月按原价续费并实际付款，单价不变。';
    const data = proposal();
    data.pro = [fact('有续费记录。', 1)];
    data.contra = [fact('需核对退款。', 2)];
    for (const note of [
      '次日该笔云测费已全额退款。',
      '次日该笔云测费已全额退款，未再扣款。',
      '因重复计费，该笔款项次日已全额退回甲团队。',
    ]) {
      const { brief } = await review(original + note, data);
      assert.equal(brief.decision, 'defer', note);
      assert.doesNotMatch(brief.claim!, /仍愿意|原价付费/);
      assert.match(brief.signal.basis, /退款/);
    }
  });

  test(strategy + ' a different deposit, bill or customer cannot cancel a service receipt', async () => {
    for (const tail of [
      '次日乙公司已全额退回保证金。',
      '随后丙团队已全额退款。',
      '次日上月账单已全额退款。',
      '该笔款项可能全额退回。',
      '该笔款项尚未全额退款。',
      '该笔款项仅部分已退款。',
      '次日已全额退回安装费。',
      '随后安装费已全额退款。',
      '该笔款项将全额退款。',
      '该笔款项全额退款的申请正在审核中。',
      '该笔款项已退款但仅退回一部分。',
      '该笔款项已全额退回的说法尚未核实。',
    ]) {
      const { brief } = await review(receipt + tail);
      assert.equal(brief.decision, 'investigate', tail);
      assert.equal(brief.claim, proposal().claim);
    }
    const joint = receipt.replace('。', '，乙公司已全额退回保证金。');
    assert.equal((await review(joint)).brief.decision, 'investigate');
  });

  test(strategy + ' a settled replacement bill survives the original refund', async () => {
    const original = '原账单已全额退款，';
    const newBill = '甲团队已按更正后的账单向乙公司重新实际支付云测费，款项到账且无退款。';
    const result = await review(original + newBill);
    assert.equal(result.brief.decision, 'investigate');
    assert.equal(result.brief.signalWarning, undefined);
    assert.equal(result.finding.inference, proposal().rationale);
    assert.equal((await review(newBill.replace('。', '，原账单已全额退款。'))).brief.decision, 'investigate');
    assert.equal((await review(original + '已重新开票，尚未实际支付。')).brief.decision, 'defer');
  });

  test(
    strategy + ' a corrected transfer stays distinct from the original refund and from renewal',
    async () => {
      const paid =
        '青羽工作室在同一季度已按更正后的账单向北原科技重新实际支付语音转写费，款项到账且截至季末无退款。';
      const scope = '该笔更正后的结算仅覆盖一次性档案整理，双方未签订续约。';
      const data = proposal();
      data.pro = [fact('青羽工作室同季度向北原科技重新实际支付转写费，款项到账且季末无退款。', 1, 2)];
      data.rationale = '本次更正结算仅对应一次性档案整理。';
      data.claim = '我预计服务商本季收到的是更正后语音转写实付款，优先追该款到账凭据。';
      data.signal = {
        ...data.signal,
        subject: '青羽工作室本季语音转写更正后实付款',
        supports: '更正后到账且季末无退款',
        weakens: '更正后到账被冲正或退回',
      };
      const { brief, finding } = await review(paid + scope, data);
      assert.equal(brief.signalWarning, undefined);
      assert.equal(brief.claim, data.claim);
      assert.match(finding.inference, /青羽工作室.*北原科技.*转写费/);
      assert.deepEqual(
        finding.refs.map((r) => r.quote),
        [paid, scope]
      );
      assert.equal(
        premiseIssue('青羽工作室在本季按更正后的账单向北原科技实际支付语音转写费。', [paid]),
        undefined
      );
      assert.ok(premiseIssue('青羽工作室向北原科技实际支付安装费。', [paid]));
      assert.ok(premiseIssue('青羽工作室向山海科技实际支付语音转写费。', [paid]));
      assert.ok(premiseIssue('青羽工作室第一季度向北原科技实际支付语音转写费。', [paid]));
      const refund = '因计费时长重复，该笔款项次日已全额退回青羽工作室。';
      for (const line of [
        '说明原付款因计费问题被退回，冲销该笔收款。',
        '此前付款因重复计费已退回，服务商未留存该次实收。',
      ])
        assert.equal(premiseIssue(line, [refund]), undefined);
    }
  );

  test(
    strategy + ' a settled common scope permits only same-unit, unrefunded contribution arithmetic',
    async () => {
      const amounts =
        '本季智能分拣服务新增实收 84 万元，对应新增推理费用 53 万元、新增人工复核费用 38 万元。';
      const scope = '以上三项覆盖同一批客户，账款均已结清且没有退款。';
      const data = proposal();
      data.pro = strategy === 'single' ? [fact('已结清。', 2)] : [fact('同一批客户实际结清。', 1, 2)];
      data.contra = [fact('新增费用需继续跟踪。', 1)];
      data.claim = '我预计新增实收不足以覆盖同期对应新增支出。';
      data.rationale = '需要核对实收与支出。';
      const { brief } = await review(amounts + scope, data);
      assert.equal(brief.calculation?.expression, '84 万元 − 53 万元 − 38 万元 = −7 万元');
      assert.deepEqual(brief.calculation.breakdown, {
        period: '本季', unit: '万元', received: '84', balance: '-7',
        expenses: [{ name: '推理费用', amount: '53' }, { name: '人工复核费用', amount: '38' }],
      });
      assert.deepEqual(
        brief.calculation.refs.map((r) => r.quote),
        [amounts, scope]
      );
      assert.match(brief.rationale, /不足|低于|未覆盖/);
      assert.match(brief.signal.supports, /低于|负|不足/);
      assert.doesNotMatch(brief.claim!, /持续结余|净亏损/);
      for (const settlement of ['均已结清，无退款', '账款已结清，未发生退款', '款项均已结清且没有退款']) {
        const paid = await review(amounts + '上述三项对应同一批客户，' + settlement + '。', data);
        assert.equal(paid.brief.calculation?.expression, brief.calculation.expression);
      }
      for (const income of ['91', '100']) {
        const covered = await review(amounts.replace('84', income) + scope, data);
        assert.equal(covered.brief.calculation?.breakdown?.balance, income === '91' ? '0' : '9');
        assert.match(covered.brief.signal.supports, /为零或为正/);
        assert.match(covered.brief.signal.weakens, /为负/);
      }
      for (const text of [
        amounts + scope.replace('没有退款', '有退款'),
        amounts + scope.replace('没有退款', '没有退款凭证'),
        amounts + scope.replace('没有退款', '没有退款，次日已部分冲销'),
        amounts + scope + '本次款项已全额退款。',
        amounts + scope.replace('均已结清', '尚未结清'),
        amounts + scope.replace('三项', '两项'),
        amounts.replace('38 万元', '38 美元') + scope,
        amounts.replace('53 万元', '53 元') + scope,
        amounts.replace('本季', '预计本季') + scope,
        amounts.replace('本季', '本季度与本月') + scope,
        amounts.replace('推理费用', '上周推理费用') + scope,
        amounts.replace('人工复核费用', '推理费用') + scope,
      ])
        assert.equal((await review(text, data)).brief.calculation, undefined, text);
    }
  );

  test(strategy + ' historical cost charts require an exact match to the saved equation and evidence', async () => {
    const text = '本季分拣新增实收 84 万元，对应新增推理费用 53 万元、新增人工复核费用 38 万元。以上三项覆盖同一批客户。';
    const data = proposal();
    data.pro = [fact('核对同一批客户的费用。', 1, 2)];
    const { job, brief } = await review(text, data);
    const saved = brief.calculation!;
    const expected = saved.breakdown;
    assert.ok(expected);
    delete saved.breakdown;
    function projected() {
      const result = projection(job, {} as DiscoveryStore);
      return 'explore' in result && result.explore.brief?.calculation?.breakdown;
    }
    assert.deepEqual(projected(), expected);
    assert.equal(saved.breakdown, undefined);
    saved.expression = '不同的历史算式';
    assert.equal(projected(), undefined);
  });

  const amounts = '本季质检服务新增实收50万元，对应新增推理费用34万元、新增带宽费用19万元。';
  const scope = '以上三项对应同一批客户。';
  const invalidation = '本季质检服务原始结算单已作废，原表的50万元包含未到账的应收款。';
  function costData() {
    const data = proposal();
    data.pro = [fact('核对本季同一批客户的新增回款。', 1, 2)];
    data.claim = '我预计本季质检收入可以覆盖新增费用。';
    data.rationale = '本季有新增实收。';
    return data;
  }

  test(strategy + ' only adjacent signed scope can confirm settlement of all listed amounts', async () => {
    const proof = '以上三项属于同一批客户，均已结清且未退款。';
    const inference = '本季质检服务新增实收与对应支出属于同一批客户且已结清未退款，支持覆盖判断。';
    const data = costData();
    data.pro = [fact(inference, 1, 2)];
    const { finding } = await review(amounts + proof, data);
    assert.equal(finding.inference, inference);
    data.pro = [fact(inference, 1, 3)];
    const other = await review(amounts + '另一组独立业务有三笔收支。' + proof, data);
    assert.notEqual(other.finding.inference, inference);
    data.pro = [fact(inference, 1, 2)];
    const mismatch = await review(amounts + proof.replace('三项', '两项'), data);
    assert.notEqual(mismatch.finding.inference, inference);
  });

  test(strategy + ' cost charts omit catch-up payments and unsettled current costs', async () => {
    for (const [line, detail] of [
      [amounts.replace('带宽', '前期补缴带宽'), ''],
      [amounts.replace('带宽', '往期补交带宽'), ''],
      [amounts, '该项带宽费用归属上一结算期，本季带宽费用尚未结算。'],
      [amounts, '本季带宽费用仍在核对，金额尚未确认。'],
    ] as const) {
      const { brief } = await review(line + scope + detail, costData());
      assert.equal(brief.calculation, undefined, line + detail);
      assert.equal(brief.decision, 'defer');
      assert.match(brief.rationale, /归属|跨期|结算|同期/);
      assert.doesNotMatch(brief.claim!, /可以覆盖|不足以覆盖/);
    }
  });

  test(strategy + ' a voided bill cannot be counted across sources or solely from the challenge', async () => {
    for (const separate of [true, false]) {
      const { brief } = await review(amounts + scope + (separate ? '' : invalidation), costData(),
        separate ? invalidation : undefined);
      assert.equal(brief.calculation, undefined);
      assert.equal(brief.decision, 'defer');
      assert.match(brief.rationale, /作废|失效|撤销|到账/);
    }
    const challenge = { ...costData(), decision: 'defer', pro: [], contra: [fact('原单待核。', 1, 2)] };
    assert.equal((await review(amounts + scope, challenge)).brief.calculation, undefined);
  });

  test(strategy + ' independent project corrections do not invalidate a settled bill', async () => {
    for (const detail of [
      '去年的独立业务旧书校正服务原始结算单已作废，银行正在核对。',
      '另一项目结算记录已撤销，与本项目无关。',
      '本季质检服务的结算单未作废，款项无退款。',
    ]) {
      const { brief } = await review(amounts + scope, costData(), detail);
      assert.equal(brief.calculation?.breakdown?.balance, '-3', detail);
    }
    for (const detail of [
      '独立业务质检服务原始结算单已经作废。',
      '另一项目结算记录已撤销。本季质检服务结算单也已作废。',
      '账单记录已作废，财务正在对照去年的独立业务。',
    ]) {
      const { brief } = await review(amounts + scope, costData(), detail);
      assert.equal(brief.calculation, undefined, detail);
    }
  });

  test(strategy + ' negative refund wording permits a settled bill but neither revoked nor stale data', async () => {
    const text = amounts + '以上三项属于同一批客户，均已结清且未退款。';
    const { job, brief } = await review(text, costData(), '独立项目下季计划采购设备，尚未下单。');
    assert.equal(brief.calculation?.breakdown?.balance, '-3');
    const old = structuredClone(job.explore);
    job.input.explore!.notes[1]!.text = '内部附注，' + invalidation;
    const shown = (projection(job, {} as DiscoveryStore) as typeof job).explore!;
    assert.equal(shown.brief?.calculation, undefined);
    assert.equal(shown.brief?.decision, 'defer');
    assert.doesNotMatch(JSON.stringify(shown), /内部附注|不足以覆盖/);
    assert.deepEqual(job.explore, old);
    assert.equal((await review(text.replace('未退款', '未退款部分待核'), costData())).brief.calculation, undefined);
  });

  test(strategy + ' quarter and contract modifiers are not payer names', async () => {
    const text = '丙团队本合同席位不变，2025年第四季度实际付款1.2万元。';
    const data = proposal();
    data.pro = [fact('该句只证明丙团队上季存在实际付款，不能说明本季是否增加。', 1)];
    data.claim = '我预计合同与席位条件不变时，丙团队季度实际付款较上一期未增加。';
    data.signal.subject = '丙团队';
    data.decision = 'defer';
    const { brief, finding } = await review(text, data);
    assert.equal(brief.signalWarning, undefined);
    assert.match(finding.inference, /丙团队.*实际付款/);
    assert.doesNotMatch(finding.inference, /上季/);
    const valid = '该句提供丙团队在合同和席位不变下的本季实际付款凭据。';
    assert.equal(premiseIssue(valid, [text]), undefined);
    assert.ok(premiseIssue(valid.replace('丙团队', '丁团队'), [text]));
    assert.ok(premiseIssue('丙团队上季度已实际付款。', [text]));
    const negative = '丙团队2026年第一季度没有实际付款。';
    assert.equal(premiseIssue('原句记载同季没有实际付款，削弱该付款线索及延续判断。', [negative]), undefined);
    assert.equal(
      premiseIssue('我怀疑合同与席位不变时丙团队本季实际付款并未增加。', [text, negative]),
      undefined
    );
  });
}
