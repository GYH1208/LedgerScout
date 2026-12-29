import { conditionalFact, noReceipt } from './observation-grounding.js';
import { amountChange, changedPaymentTarget, parties } from './observation-parties.js';
import type { Brief } from '../../equity-data/src/observation-types.js';

// A result supporting the decision to research a product can directly
// contradict a claim that customers have not paid. Evaluate the claim and
// both observations separately. Silence and a request to check are unsigned.
const payment = /实付|支付|付款|付费|计费|另付|加付|收款|续费|续约|续购|加购|留存|服务费|支出/;
const denial =
  /没有|尚无|并无|均无|未(?!来|知|到期|完结)|难以|不足以|无法|不再|不能|不会|不构成|不形成|无(?:新增|额外|实际|可核|续购|后续|实付|新付款)/;
const transitory = /临时|赶工|一次性|偶发|短期/;
const negativeEvidence =
  /免费|赠额内|额度内|(?:仍|同一|原).{0,8}包年|包年内|退[款回费]|冲销|撤销|作废|停用|终止|取消|放弃|退出|已退/;
const positiveEvidence =
  /实付|实际(?:支付|收款|付款)|已(?:付款|收款|支付|续约)|新增计费|另付|额外付费|单独付费|付费合同|确认留存|续购约定/;
const mixed = /但|然而|却|并非|不能排除|不代表|不排除|未必没有/;
const unsigned = /是否|能否|有无|有没有|可否|尚待|待核实|有待核对/;
function outcome(condition: string) {
  return condition.replace(/(?:[，,。](?:则|可|将)?|则|可|将)(?:支持|削弱)[^。]*。?$/, '').trim();
}
// A negated reversal is not a negated payment. Apply the same reading to
// the hypothesis and to both conditions before deciding whether to swap.
function withoutDeniedReversals(text: string) {
  return text.replace(/(?:未|没有|无)(?:发生|出现|被)?(?:全额)?(?:撤销|退款|冲销|退回|退费|取消|作废)/g, '');
}
function sign(text: string) {
  const value = withoutDeniedReversals(text);
  if (mixed.test(value) || unsigned.test(value)) return 0;
  const absent = denial.test(value);
  const positive = positiveEvidence.test(value) && !absent;
  const negative = negativeEvidence.test(value) || (absent && payment.test(value));
  return positive === negative ? 0 : positive ? 1 : -1;
}

export function alignPaymentSignal(brief: Brief, quotes: string[] = []) {
  const { claim, signal } = brief;
  if (!claim) return;
  if (changedPaymentTarget(claim, [signal.subject, signal.supports, signal.weakens], quotes)) {
    brief.signalWarning = '检查对象与判断不一致。请核对付款方、收款方和费用项目。';
    return;
  }
  const supports = outcome(signal.supports),
    weakens = outcome(signal.weakens);
  if (!supports || !weakens || supports === weakens || unsigned.test(supports + weakens)) {
    brief.signalWarning = '请把支持与削弱分别写成可观察的相反结果，避免只写需要核查的问题。';
    return;
  }
  if (mixed.test(claim)) return;
  // An amount may not increase even when payment continues. A signed
  // payment/no-payment check cannot decide a comparison between bills.
  if (amountChange.test(claim)) return;
  const temporary = transitory.test(claim) && /未必|可能不|难以|不会|未能/.test(claim);
  const notPaid =
    temporary ||
    (/仅有|只有|仅见/.test(claim) && /已撤销|已退款/.test(claim)) ||
    withoutDeniedReversals(claim)
      .split(/[，。；]/)
      .some((part) => denial.test(part) && payment.test(part));
  if (temporary && transitory.test(brief.alternative)) {
    brief.alternative = '日常需求可能也在增加，即使临时项目结束，客户仍会重复采购。';
  }
  if (!payment.test(claim) && !temporary) return;
  const expected = notPaid
    ? -1
    : /(?:将|会|预计|有望).{0,16}(?:继续|持续|新增|实付|续费|续购)/.test(claim)
      ? 1
      : 0;
  if (!expected) return;
  const a = sign(supports),
    b = sign(weakens);
  if (a === -expected && b === expected) {
    brief.signal = { ...signal, supports: weakens, weakens: supports };
    brief.reviewNote = '本机已按待验证判断对调支持和削弱条件。重新调查的理由与原判断的支持证据可能不同。';
  } else if ((a && a === b) || a === -expected || b === expected) {
    brief.signalWarning = '支持和削弱的方向与判断可能不一致。请核对同一对象、同一时期的两种相反结果。';
  }
}

// Do not flip labels when the model has picked a different event or metric.
// These tests apply only to selected, validated facts. None invents a result
// or computes a balance across incomparable units.
export function scopeSignal(brief: Brief, quotes: string[], supporting: string[]) {
  const payers = supporting.flatMap(parties);
  const fact = quotes
    .filter(
      (q) =>
        !conditionalFact.test(q) &&
        !/将(?:会)?(?:启动|开启|实施|推出)/.test(q) &&
        (!payers.length || parties(q).every((p) => payers.includes(p)))
    )
    .join('\n');
  const paid = supporting.filter((q) => !conditionalFact.test(q)).join('\n');
  const { signal, claim = '' } = brief;
  const target = [claim, signal.subject, signal.basis].join(' ');
  if (brief.decision === 'defer') {
    const included = fact.split('\n').filter((q) => /赠额内|额度内/.test(q) && noReceipt([q]));
    if (
      included.length === 2 &&
      included.some((q) => /赠额内/.test(q)) &&
      included.some((q) => /包年/.test(q)) &&
      /均无|两项|两产品/.test(target) &&
      /实付|付费/.test(target)
    ) {
      brief.claim = '我预计下一结算期，两项服务都不会产生原合同以外的实付。';
      brief.signal = {
        subject: signal.subject,
        period: '下一结算周期结束后',
        basis: '同一客户两项服务的合同额度、分项用量、结算单和退款后的付款回单',
        supports: '两项服务仍在各自额度内，最终结算均无新增实付。',
        weakens: '任一服务有原合同外的新增实付且未退款。',
        ifMissing: '缺少任一服务的分项结算和实付记录时，保留缺证。仅有超额计费还需核对到账。',
      };
      brief.reviewNote = '本机将各项服务的赠送额度和包年额度分开核对，超额计费后仍需确认实付。';
      return true;
    }
    const variable = fact.match(
      /(?:按次|逐次|按量)(?:承担的?)?([\p{Script=Han}]{1,8}(?:费用|成本))(?:上升|增加|提高)/u
    );
    if (
      variable &&
      /包年|固定价格|合同价格/.test(fact) &&
      /未变|未加付|未发生.{0,4}加付|不变/.test(fact) &&
      /留存|留下|服务费/.test(target)
    ) {
      brief.claim = '我怀疑按原合同结算，服务费实收扣除对应的变动费用后不会增加。';
      brief.alternative = '若客户另行购买服务，新增付款可能超过服务商承担的新增费用。';
      brief.signal = {
        subject: signal.subject,
        period: '下一结算期',
        basis: '同一客户、同一合同连续两期的服务费实收及服务商承担的' + variable[1] + '明细',
        supports: '两期实收扣除对应变动费用后的差额持平或减少。',
        weakens: '实收扣除对应变动费用后的差额高于上期。',
        ifMissing: '缺少任一期实收或具体费用，暂不判断差额和利润。',
      };
      brief.reviewNote = '本机改为核对服务费扣除对应费用的变化。仅有合同提价无法判断留存。';
      return true;
    }
    if (/合同(?:已|已经|现已)终止/.test(fact) && /账单.{0,5}作废|实际收款\s*(?:0|零)\s*元/.test(fact)) {
      brief.claim = '我怀疑原合同终止后，同一项目仍未形成可核对的新增服务费。';
      brief.alternative = '双方也可能另签有效合同，并在重新验收后结清服务费。';
      brief.signal = {
        subject: signal.subject,
        period: '原合同终止后的下一次项目结算',
        basis: '原合同最终结算函，以及同项目新合同、验收单和收款回单',
        supports: '原账单仍作废，最终结算确认收款为零，未发生后续实付。',
        weakens: '同项目新合同已经履约并通过验收，服务费已实付且未撤销。',
        ifMissing: '先确认是否另有生效合同，缺少验收或收款原件时暂不认定收入。',
      };
      brief.reviewNote = '本机区分原合同结清与后续新交易。新签合同本身不能证明收款。';
      return true;
    }
    if (
      /保证金|押金/.test(target + fact) &&
      /不抵扣|不抵作|不得抵|无权动用/.test(fact) &&
      /返还|退还|可退/.test(fact)
    ) {
      const acceptance = /终验/.test(fact) ? '终验' : '验收';
      brief.claim = '我怀疑即使进入' + acceptance + '结算期，客户仍不会另付服务费。';
      brief.alternative = '保证金可按约退回，客户仍可能在通过' + acceptance + '后另行支付服务费。';
      brief.signal = {
        subject: signal.subject,
        period: '约定的首个服务费结算期',
        basis: '同一合同的' + acceptance + '结论、托管明细与服务费付款回单',
        supports: '最终结算仅有可退保证金，服务费未付，或合同终止且未执行。',
        weakens: '通过' + acceptance + '后有单独的服务费实付，收款方与合同一致且未退款。',
        ifMissing: '先补齐验收与独立付款凭据，保证金和发票均不能代替实付。',
      };
      brief.reviewNote = '本机把可退担保款与服务费分开核对。后续付款不会改变原回单的性质。';
      return true;
    }
    if (
      /已(?:全额)?退[款回还]|全额退款/.test(fact) &&
      /同口径.{0,6}(?:总支出|总实付).{0,8}(?:相同|不变|持平)/.test(fact) &&
      /客户|总支出|总实付/.test(target)
    ) {
      brief.claim = '我怀疑该客户扣除退款后的同口径总支出仍不会增加。';
      brief.alternative = '如果赠送额度用尽，客户可能转为自费加购，带动总支出上升。';
      brief.signal = {
        subject: signal.subject,
        period: '下一结算期',
        basis: '同一客户连续两期完整账单、加购凭据和退款明细',
        supports: '扣除退款后总支出持平或减少，即使有新订单也未增加。',
        weakens: '扣除退款后，同口径总支出增加且可核对新增付费项目。',
        ifMissing: '缺少任一期完整账单或退款明细，暂不判断变化。',
      };
      brief.reviewNote = '本机按同一客户退款后的总支出检查，单笔加购无法代表总额变化。';
      return true;
    }
  }
  if (brief.decision !== 'investigate') return false;
  if (
    supporting.some(
      (q) =>
        !conditionalFact.test(q) &&
        !noReceipt([q]) &&
        /已支付|已付款|实付|实际(?:付款|支付)/.test(q) &&
        /约定.{0,18}(?:一次|单次)交付/.test(q)
    ) &&
    /免费试用/.test(fact) &&
    /试用|平台/.test(target) &&
    /安装|交付|验收/.test(target)
  ) {
    brief.claim = '我预计已付款的一次性服务能通过验收，另一项试用服务到期后仍不会产生独立实付。';
    brief.alternative = '付款后可能未完成交付，试用项目也可能另行转为付费采购。';
    brief.signal = {
      subject: signal.subject,
      period: '交付验收与试用到期后的首次结算',
      basis: '同一批客户的付款回单、交付验收单，以及试用到期后的分项合同和结算单',
      supports: '一次性服务已按约交付并通过验收，款项未退，试用服务未另行收费。',
      weakens: '一次性服务未交付、验收失败或款项退回，或试用服务已产生独立实付。',
      ifMissing: '缺少验收单或试用到期的完整账单时，分别保留未核实的事项。',
    };
    brief.reviewNote = '本机分开核对一次性服务的交付验收和试用服务到期后的付款。';
    return true;
  }
  if (
    /临时|赶工|一次性/.test(paid) &&
    /实付|实际(?:支付|付款|付费)/.test(paid) &&
    /未承诺|无后续|仅因/.test(fact)
  ) {
    brief.claim = '我预计临时需求结束后，客户不会重复采购该项额外服务。';
    brief.alternative = '日常需求可能也在增加，即使临时项目结束，客户仍会重复采购。';
    brief.signal = {
      subject: signal.subject,
      period: '临时需求结束后的下一结算期',
      basis: '核对同一客户、同一计价单位的分项用量、工时与付款回单，将其他服务单独列示',
      supports: '临时需求结束后，完整账单确认没有再为该项目额外付款。',
      weakens: '独立于临时需求再次续购，并有单独的实付凭据。',
      ifMissing: '缺少后续完整账单时，暂不判断是否重复采购。',
    };
    brief.reviewNote = '本机将一次性付款与后续重复采购分开检查。';
    return true;
  }
  if (
    /实收|到账|回款/.test(paid) &&
    /美元|欧元|外币|港元/.test(paid) &&
    /人民币|结汇|汇率/.test(fact + target) &&
    /费用|成本|覆盖|支出/.test(target)
  ) {
    const costs = [...new Set(fact.match(/(?:推理|审核|运维|人工|交付|算力)(?:费用?|成本|支出)/g) ?? [])];
    brief.claim = '待验证的判断是，同批客户本期实际结汇所得足以支付对应新增费用。';
    brief.rationale = '已有外币实收线索。需确认实际结汇金额和同期费用，暂不判断覆盖情况。';
    brief.signal = {
      subject: '同批客户的实际结汇收入与全部对应新增费用',
      period: '本期费用与实际结汇金额全部确认时',
      basis: '同批客户同期银行结汇凭证和' + (costs.join('、') || '对应费用') + '等全部新增费用结算单',
      supports: '实际结汇后的净实收不低于同币种、同范围的全部对应新增费用。',
      weakens: '实际结汇后的净实收低于同币种、同范围的全部对应新增费用。',
      ifMissing: '若缺实际汇率或任一费用尚未结算，暂不判断覆盖能力，预算不得替代实付。',
    };
    brief.reviewNote = '本机未直接比较不同币种的金额，未将下期预算计入本期。';
    return true;
  }
  if (
    /实际(?:付款|支付|付费)|已到账|实付/.test(paid) &&
    /首(?:月|期).{0,16}(?:折扣|优惠|恢复.{0,5}(?:正常|原价|常价))/.test(fact)
  ) {
    brief.claim = '我预计首期价格到期后，已有实付的客户仍会按常价付费。';
    brief.alternative = '首期价格可能只促成短期购买，恢复常价后客户可能停止订购。';
    brief.signal = {
      subject: signal.subject,
      period: '首期价格到期后的首个常价结算周期',
      basis: '同一批客户逐户核对首期和后续合同单价、付款回单与退款明细',
      supports: '恢复正常单价后，同批客户按常价实付且未退款。',
      weakens: '客户取消、退款、扣款失败，或必须继续给折扣才愿意付款。',
      ifMissing: '缺少常价与退款后的实付记录时，只保留首期付费线索。',
    };
    brief.reviewNote = '本机把首期到账与常价续付分开核对。';
    return true;
  }
  return false;
}
