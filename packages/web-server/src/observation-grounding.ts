import type { Brief, Passage, Ref } from '../../equity-data/src/observation-types.js';
import {
  instructionsOnly,
  lookupOnly,
  normalizeInvoiceClaim,
  parties,
  paymentPartyWarning,
  rebilledCharge,
  settlementTerms,
  unsupportedParty,
} from './observation-parties.js';

// A pricing mechanism or a segment attribution by itself identifies neither
// a payer nor a settled amount. Require an affirmative settlement in the
// selected extracts, never infer one from uncited context.
const disclosure =
  /\b(?:revenues?|fees?|subscriptions?|backlog|performance obligations?|adoption|consumption|upsell|usage)\b|收入|营收|合同承诺|履约义务|订阅|用量|计费方式/i;
const settled =
  /\b(?:paid|collected|cash received|renewed|renewals?|retained customers)\b|实收|实付|实际(?:支付|收款|付费|付款)|已(?:收款|付款|续费|续约|到账)/i;
const unconfirmed =
  /\b(?:not|never|no|unpaid|expected|forecast|may|could|would|if|refunded)\b|未|不曾|尚无|无实付|没有|预计|假设|已退/i;

export function disclosureOnly(refs: Ref[], sent: Passage[]) {
  return (
    refs.length > 0 &&
    refs.every(
      (ref) =>
        sent.find((p) => p.id === ref.passageId)?.kind === 'filing' &&
        disclosure.test(ref.quote) &&
        (!settled.test(ref.quote) || unconfirmed.test(ref.quote))
    )
  );
}

// A product identifier is not a quantity. Both the brand and the version
// must occur as a bounded literal in the cited filing. Never strip bare
// numbers, signed amounts, percentages or a unit following an identifier.
export function withoutProductNames(text: string, sources: string[]) {
  return text.replace(
    /(?<![A-Za-z0-9])(?:[A-Z][A-Za-z]{2,} [0-9]{2,4}(?= [A-Z][a-z]|[，。、\s]|$)|[A-Z]{1,4}[0-9]{1,3})(?![.0-9A-Za-z%％]|\s*(?:万|亿|元|美元|人民币|个|家|倍|成|人|名|户))/g,
    (name) =>
      !/^(?:Q|FY|USD|EUR|RMB|CNY|JPY|HKD|GBP|CAD|AUD|SGD)\s*\d/i.test(name) &&
      sources.some((source) => new RegExp('(?<![A-Za-z0-9])' + name + '(?![A-Za-z0-9]|\\.\\d)').test(source))
        ? '产品'
        : name
  );
}

export const conditionalFact =
  /^(?:如|若)|假设|如果|或将|可能|预计|预期|计划|拟于|尚待|尚未确认|是否|假如|\b(?:may|could|would|if|forecast|expected)\b/i;

export function noReceipt(quotes: string[]) {
  if (instructionsOnly(quotes)) return true;
  const text = quotes.join(' ');
  const guarantee = /保证金|押金/.test(text) && /无权动用|不抵扣|不得动用|全额返还/.test(text);
  const evidence = text.replace(/(?:未|没有|无)(?:发生|被)?(?:退款|撤销|冲销)/g, '');
  if (guarantee && !/(?:另行|另有|额外).{0,6}(?:实付|支付|到账)/.test(text)) return true;
  const negatives =
    /(?:未|没有|不曾|并无|无需|不再)(?:实际|额外|另行|另|新增)?(?:付费|付款|支付|实付|加付|收费)|免费试用|免费赠送|不另收费/g;
  return (
    negatives.test(evidence) &&
    !/(?:已|实际|确认|另行|额外)(?:支付|付款|收款|续费|到账|实付|付费)|实收|实付|加付|多付/.test(
      evidence.replace(negatives, '')
    )
  );
}

export function rejectUnpaid(brief: Brief) {
  brief.decision = 'defer';
  brief.focus = '暂缓，核实独立结算和付款';
  brief.claim = '我怀疑这项服务尚未产生可核对的新增实付。';
  brief.rationale = '所引条款或记录不能证明客户已为这项服务另行付款。';
  brief.alternative = '客户也可能另有独立结算，需核对分项账单。';
  brief.signal = {
    ...brief.signal,
    basis: '同一客户、同一服务的结算单及退款后付款回单',
    supports: '最终结算显示并未另付服务费。',
    weakens: '存在独立服务费实付且退款后仍有收款。',
    ifMissing: '缺少付款依据时暂缓判断，补查服务费回单。',
  };
  brief.reviewNote = '本机未将付款安排、免费、未付款或可退担保款列为有效服务费。';
}

export function reviewFinding(inference: string, refs: Ref[], sent: Passage[]) {
  if (!disclosureOnly(refs, sent)) {
    // A single dated bill establishes that payment, not how its quarter
    // relates to an absent comparison bill. Drop only the relative label.
    if (
      refs.length === 1 &&
      /\d{4}年第?[一二三四1-4]季度?/.test(refs[0]!.quote) &&
      /不能(?:说明|判断|确认)本季/.test(inference)
    )
      return inference.replace(/上季度?(?=存在实际付款)/, '');
    const quotes = refs.map(r => r.quote);
    return rebilledCharge(normalizeInvoiceClaim(inference, quotes), quotes);
  }
  // Do not relax the validator for unsupported margins, amounts or trends.
  // An attributed revenue driver can be retained as background only.
  return inference
    .replace(/(?:收入|营收)增长(?:的)?(?:动因|驱动因素|来源|原因)/g, '收入变动的可能因素')
    .replace(/属于已确认收入口径(?:而非使用量口径)?/g, '未据此确认产品实付')
    .replace(/(?:说明|显示)?存在实付型收入/g, '不能单凭计费方式确认实付');
}

function matchesStatus(fact: string, status: string, named: boolean) {
  if (/^(?:已(?:经)?|实际)(?:支付|付款|实付|付费)$/.test(status))
    return /(?<!未|没有|不曾|没有过)(?:已(?:经)?|实际)(?:向[^，。；]{1,32})?(?:支付|付款|实付|付费)/.test(fact) ||
      (named && /(?:已经?|实际)[向从][^，。；]{1,32}(?:收到|实收|收取)/.test(fact));
  if (/^(?:尚未|未|没有|不曾)(?:实际)?(?:支付|付款|实付|付费)$/.test(status))
    return /(?:未|没有|不曾)(?:向[^，,。；;]{1,32})?(?:实际)?(?:支付|付款|实付|付费)(?!凭证|凭据|证明|记录)/.test(fact);
  if (/^尚?未退款$/.test(status))
    return /(?:未|未发生|没有|无)退款(?=[，,。；;]|且|$)/.test(fact);
  return fact.includes(status);
}

// Test a factual predicate against one sentence at a time: a payer in one
// extract and a settlement in another cannot be combined into a new fact.
export function premiseIssue(value: string, quotes: string[]) {
  const facts = quotes.flatMap((quote) => quote.split(/[。！？\n]/)).map((line) => line.replace(/\s/g, ''));
  const text = value.replace(/\s/g, '');
  if (!text || facts.includes(text.replace(/[。！？]$/, ''))) return;
  if (unsupportedParty(text, facts)) return paymentPartyWarning;
  if (facts.some((f) => f && f.includes(text))) return;
  if (
    /(?:有|构成|形成|确认)未(?:撤销|退款)的?(?:另行|增量|新增|额外)?实付/.test(text) &&
    !facts.some((f) => /(?:没有|无|未)(?:发生|被)?(?:退款|撤销|冲销)/.test(f))
  )
    return '现有付款记录还需核对退款、冲销及最终结算情况。';
  if (
    /(?:对应|覆盖|来自|属于)同一?批客户/.test(text) &&
    !facts.some((f) => /同一?批客户|相同一批客户/.test(f))
  )
    return '实收和费用的客户范围是否一致，仍需核对原始结算明细。';
  if (/赠额内|不另收费/.test(text) && !facts.some((f) => /赠额内|不另收费/.test(f)))
    return '仅有用量变化无法确认额外收费情况，需核对同一服务的计费条款。';
  if (
    noReceipt(quotes) &&
    /(?:已|确认|存在|构成).{0,15}(?:实付|实际付款|实际支付|已付款|已支付|增量收入)/.test(text) &&
    !/未形成|未实际|并未|无法|不构成|不能|不等于|未产生|不算|尚无|仍无|无新增|没有/.test(text)
  )
    return '引文不能证明同一服务已有实际收款，请核对独立的结算与支付记录。';
  if (
    /(?:享受|使用|采用|获得|适用)(?:了)?(?:合同)?折扣/.test(text) &&
    facts.some(f => /(?:可以?|有权|可能)(?:享受?|获得|使用)(?:合同)?折扣/.test(f)) &&
    !facts.some(f => /(?:已经?|实际)(?:享受?|使用|采用|获得|适用)(?:了)?(?:合同)?折扣/.test(f))
  )
    return '报价表只列出可选折扣，不能确认本次已采用折扣。需核对合同和实际结算明细。';
  if (
    /折扣|优惠价/.test(text) &&
    facts.some((f) => /首月|首期/.test(f)) &&
    !facts.some((f) => /折扣|优惠|降价|减价|低于|折让/.test(f))
  )
    return '首期价格有期限，仍需核对常价与首期的单价差异。';
  if (
    /续[约签费]/.test(text) &&
    /(?:增量|新增|额外)(?:的)?(?:收入|实付|收费|费用)/.test(text) &&
    facts.some((f) => /续[约签费]/.test(f) && /(?:单价|价格).{0,8}(?:相同|不变|持平)|原价续/.test(f)) &&
    !facts.some((f) => /提价|扩容|增购|加购|额外支付/.test(f))
  )
    return '同价续约可以核对留存，尚缺判断收入增减的可比账单。';
  if (/(?:先于|早于|晚于|之后才)/.test(text) && !facts.some((f) => /先于|早于|晚于|之后才/.test(f)))
    return '原文没有给出足以确认先后顺序的时间记录。';
  if (
    /(?:同等|同样|完全)满足|效果相同|等效替代/.test(text) &&
    !facts.some((f) => /同等|同样|完全满足|效果相同|等效/.test(f))
  )
    return '改用另一种方案并不能证明两者的使用效果相同。';
  if (
    /(?<!未|没|不)(?:超出|超过|突破).{0,3}(?:席位|赠额|额度)/.test(text) &&
    !facts.some((f) => /(?:超出|超过|突破).{0,3}(?:席位|赠额|额度)/.test(f))
  )
    return '需核对该项服务的原合同计量单位和单独收费条件。';
  if (
    /已(?:经)?(?:完成)?(?:交付|验收|履约)|已通过验收/.test(text) &&
    !facts.some((f) => /已(?:经)?(?:完成)?(?:交付|验收|履约)|已通过验收|交付完毕|验收通过/.test(f))
  )
    return '交付和验收状态需由履约记录核实，不能凭付款或约定推定。';
  for (const part of text.split(/[，。；]/)) {
    if (lookupOnly(part) || /可能|预计|是否|能否|待核|需要|需查|如果|尚未证实/.test(part)) continue;
    const status = part.match(
      /(?:没有|尚未|未|不曾)实际(?:支付|付款|付费)|(?:尚未|未|已经|已)(?:结算|支付|实付|付款|到账|退款|续费|续约)|实际(?:支付|付款|付费)/
    )?.[0];
    if (!status) continue;
    const tags = parties(part), matches = settlementTerms(part);
    if (
      (tags.length || matches) &&
      !facts.some(f => tags.every(t => f.includes(t)) && (!matches || matches(f)) &&
        matchesStatus(f, status, tags.length > 0))
    )
      return '原句未同时确认该主体、期间和结算项目的状态，请逐项核对凭据。';
  }
}
