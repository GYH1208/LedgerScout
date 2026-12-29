import { Decimal } from 'decimal.js';
import { alignPaymentSignal, scopeSignal } from './observation-signal.js';
import type { DiscoveryJob } from '../../equity-data/src/discovery-types.js';
import type { Brief, Passage, Ref } from '../../equity-data/src/observation-types.js';
import { checkRefs, materialSentences } from './observation-evidence.js';
import { charge, parties } from './observation-parties.js';

// Accept only a single actual receipt followed by its listed costs and an
// explicit common scope. Other originals may veto, never supply, amounts.
const money = String.raw`(\d{1,12}(?:\.\d{1,4})?)\s*(亿元|万元|元)`;
const receipt = new RegExp('新增实收(?:为)?\\s*' + money + '$');
const cost = new RegExp('^新增([\\p{Script=Han}]{1,10}?(?:费用|成本|支出))(?:为)?\\s*' + money + '$', 'u');
const excluded =
  /预计|估算|假设|如果|可能|计划|未签|预测|约为|大约|至少|至多|补贴|取消|冲销|冲回|退回|退费|退还|退款|已退|更正|作废|不含|不包括|不一致|不同|未核实|未确认|(?:不|难以)可?比|口径变更|每|人均|户均|日均|月均|单价|单位|分摊|[\/／%％]|美元|欧元/;
const scopePattern =
  /^(?:新增实收无退款[，,])?(?:以上|上述)?([二两三四五])项(?:均|全部)?(?:覆盖|对应|来自|属于)(?:同一批|同批|相同一批)客户(?:[，,](?:账款|款项)?均?已结清(?:且|[，,])(?:没有|无|未发生|未)退款)?[。.]?$/;
const noRefund = /(?:没有|无|未发生|未)退款(?=[，,。.;；\s]|$)/g;
const otherPeriod = /(?:前|往|以前|上|下|跨|历史)(?:一|个|一个)?(?:结算|服务|账)?(?:期|季|周|月|年)|去年|补缴|补交|补付|补记|追缴|跨期/;
const voided = /(?:作废|撤销|冲销|撤回|失效|冲回|已取消|更正|退回|退款|退费|退还)/;
const unsettled = /(?:尚?未|仍未|没有)(?:实际)?(?:入账|到账|结算|结清|确认|核实)|待(?:核实|确认|结算)|仍在核对/;

const periodIssue = '费用归属期不一致或当期费用尚未结算，暂不能判断同期实收能否覆盖支出。';
const invalidBill = '结算记录可能已作废、撤销或调整，需先核对有效结算单与实际到账凭据。';
const serviceName = /^(?:本季度?|本月|本期|当期|本年|本周)([^，,、。]{1,32})新增实收/;

// A correction on a separate project must not cancel the bill under review.
// Require an explicit project label and check that the service is different.
function independentBill(line: string, service?: string) {
  if (service && line.includes(service)) return false;
  if (/^(?:另一个|另一|其他|独立)(?:项目|业务|合同)/.test(line) && /无关|无重叠|不涉及|单独结算/.test(line))
    return true;
  const other = /^(?:去年|上季度?|上月|上期)的?独立(?:业务|项目)([\p{Script=Han}]{2,24}?)(?:原始)?(?:结算单|账单)/u.exec(line);
  return !!(service && other && !service.includes(other[1]!) && !/本季|本期|本月|该笔|此笔|同时|以及/.test(line));
}

function billIssue(raw: string, service?: string) {
  const line = raw.replace(/\s/g, '').replace(noRefund, '')
    .replace(/(?:未|没有|无)(?:被|发生)?(?:作废|撤销|冲销|更正)(?=[，,。.;；]|$)/g, '');
  if (independentBill(line, service)) return;
  if (voided.test(line) && /结算|账单|原单|原表|实收|回款|款项|费用|收入|支出|收款|该笔|此笔/.test(line))
    return invalidBill;
  if (
    /费用|成本|支出|补缴|补交|归属|计入/.test(line) &&
    (unsettled.test(line) || /归属|归入|计入|属于|对应|发生在/.test(line) && otherPeriod.test(line))
  ) return periodIssue;
  if (/实收|回款|账款|实到|到账|收款|应收/.test(line) && unsettled.test(line))
    return '实际到账金额尚未核实，暂缓计算收支差额。';
}

function costIssue(job: DiscoveryJob, quote: string) {
  if (otherPeriod.test(quote)) return periodIssue;
  const service = serviceName.exec(quote.replace(/\s/g, ''))?.[1];
  const materials = new Set(job.explore!.passages.map(p => p.text));
  for (const { text } of [...(job.input.explore?.notes ?? []), ...(job.explore?.collection?.pages ?? [])])
    materials.add(text);
  for (const text of materials) {
    for (const raw of materialSentences(text)) {
      const reason = billIssue(raw, service);
      if (reason) return reason;
    }
  }
}

export function withholdCalculation(brief: Brief, reason: string) {
  delete brief.calculation;
  brief.decision = 'defer';
  brief.focus = '暂缓判断，先核对同期结算单';
  brief.claim = '实收与支出尚待核实，暂不判断能否覆盖。';
  brief.rationale = reason;
  brief.alternative = '收付日期可能与服务发生期不同，需要对照有效账单的费用归属。';
  brief.reviewNote = '本机未采用待核对的金额。';
  brief.signal = {
    subject: '同批客户本期的实收与所列支出',
    basis: '有效到账凭据和同一服务期的费用明细',
    period: '取得最终结算单时',
    supports: '核实后，本期实收减去所列支出的差额为零或正数。',
    weakens: '核实后，本期实收减去所列支出的差额为负数。',
    ifMissing: '保留待核状态，不按旧单或其他期间的金额核算。',
  };
  delete brief.signalWarning;
  brief.gaps = [...new Set(['需补同批客户的到账凭据与同期费用明细。', ...brief.gaps])];
}

// Without findings, only display context from the selected notes. The
// originals used to veto a calculation cannot provide new citations.
export function pendingCostContext(job: DiscoveryJob) {
  const notes = job.explore!.passages.filter(p => p.kind === 'note');
  const refs = notes.flatMap(p => materialSentences(p.text).map(quote => ({ passageId: p.id, quote })));
  const amounts = refs.filter(r => /新增实收.+对应新增/.test(r.quote) && /\d/.test(r.quote));
  if (amounts.length !== 1) return;
  const amount = amounts[0]!;
  const service = serviceName.exec(amount.quote.replace(/\s/g, ''))?.[1];
  for (const ref of refs) {
    if (ref === amount) continue;
    const reason = billIssue(ref.quote, service);
    if (reason === periodIssue) {
      if (ref.passageId !== amount.passageId || !otherPeriod.test(amount.quote)) continue;
    } else if (reason !== invalidBill || !service || !ref.quote.includes(service)) continue;
    try {
      return { refs: checkRefs([amount, ref], notes), reason };
    } catch (error) {
      if (!(error instanceof Error && error.message === 'INVALID_REFERENCE')) throw error;
    }
  }
}

// Link a settlement statement to the items it explicitly enumerates. This
// is for checking a finding's wording only. The citations stay separate.
export function settlementQuotes(refs: Ref[], passages: Passage[]) {
  const quotes = refs.map(r => r.quote);
  if (refs.length !== 2 || refs[0]!.passageId !== refs[1]!.passageId) return quotes;
  const listed = quotes.find(q => /新增实收.+对应新增/.test(q));
  if (!listed || excluded.test(listed) || otherPeriod.test(listed)) return quotes;
  const doc = passages.find(p => p.id === refs[0]!.passageId);
  if (!doc) return quotes;
  const lines = materialSentences(doc.text);
  const index = lines.indexOf(listed);
  const scope = index >= 0 && lines[index + 1];
  if (!scope || !quotes.includes(scope) || !scope.includes('已结清')) return quotes;
  const count = scopePattern.exec(scope.replace(/\s/g, ''))?.[1];
  if (!count || listed.match(/\d\s*(?:亿元|万元|元)/g)?.length !== '零一二三四五'.indexOf(count.replace('两', '二')))
    return quotes;
  return [listed.replace(/[。.]$/, '') + '；' + scope];
}

export function contribution(job: DiscoveryJob, refs: Ref[], support: Ref[]) {
  const income = refs.filter((r) => r.quote.includes('新增实收') && /\d/.test(r.quote));
  if (income.length !== 1) return;
  const target = income[0]!,
    doc = job.explore!.passages.find((p) => p.id === target.passageId);
  if (!doc) return;
  const lines = materialSentences(doc.text);
  const index = lines.indexOf(target.quote);
  if (index < 0) return;
  const scope = lines[index + 1];
  if (!scope) return;
  const count = scopePattern.exec(scope.replace(/\s/g, ''))?.[1];
  if (!count) return;
  const [paid, expenses, ...extra] = target.quote.replace(/[。.]$/, '').split(/[，,]对应/);
  if (!paid || !expenses || extra.length) return;
  const periods = paid.match(/本季度?|本月|本期|当期|本年|本周/g);
  if (periods?.length !== 1) return;
  const amount = receipt.exec(paid);
  if (amount) {
    const reason = costIssue(job, target.quote);
    if (reason) return { reason };
  }
  if (excluded.test(doc.text.replace(noRefund, ''))) return;
  // A challenge can point to a superseded bill. At least the original amount
  // or its immediately following scope sentence must also be cited in support.
  if (!support.some(r => r.passageId === target.passageId && (r.quote === target.quote || r.quote === scope)))
    return;
  if (!amount || /上季|下季|上月|下月|上期|下期|去年|明年|将|并非|不是|未|不|否认|尚|拟|或|若/.test(paid))
    return;
  if (/新增实收|\d\s*(?:亿元|万元|元)/.test(paid.slice(0, amount.index))) return;
  const unit = amount[2]!,
    received = amount[1]!,
    items: { name: string; amount: string }[] = [];
  for (const item of expenses.split(/[、，,]/)) {
    const part = cost.exec(item);
    if (
      !part ||
      part[3] !== unit ||
      items.some((item) => item.name === part[1]) ||
      /季|月|年|[本上下当同](?:期|周)|次日|预计|估计|总计|合计/.test(part[1]!)
    )
      return;
    items.push({ name: part[1]!, amount: part[2]! });
  }
  if (items.length + 1 !== '零一二三四五'.indexOf(count.replace('两', '二'))) return;
  const scopeRef = { passageId: target.passageId, quote: scope };
  checkRefs([scopeRef], [doc]);
  const net = items.reduce((v, item) => v.minus(item.amount), new Decimal(received));
  const values = [received, ...items.map((item) => item.amount)];
  return {
    net,
    calculation: {
      label: '实收扣除所列新增支出的差额，净利润仍待核实',
      expression:
        values.map((v) => v + ' ' + unit).join(' − ') + ' = ' + net.toFixed().replace(/^-/, '−') + ' ' + unit,
      refs: [target, scopeRef],
      breakdown: { period: periods[0]!, unit, received, expenses: items, balance: net.toFixed() },
    },
  };
}

const reversed =
  /(?:已|全额|全部)(?:被|经)?(?:全额)?(?:退回|退还|退费|退款|撤销|冲销|作废)|(?:实际(?:支付|收款|付款)|实付)(?:为)?\s*(?:0(?:\.0+)?|零)\s*元/;
const uncertainPayment =
  /若|如果|假如|假设|预计|预期|可能|计划|拟|待确认|尚未|并未|未曾|没有|并非|不是|否认|是否/;
function paidReplacement(text: string) {
  return text
    .split(/[，,；;]/)
    .some(
      (s) =>
        /更正|重开|重新|再次/.test(s) &&
        /已(?:付款|支付|到账)|实际(?:付款|支付)|实付/.test(s) &&
        !uncertainPayment.test(s) &&
        !/未|将|尚|撤销|退回|冲销|作废/.test(s)
    );
}

function confirmedReversal(text: string, receipt?: string) {
  const match = reversed.exec(text);
  if (!match) return false;
  // “未再扣款” describes what happened after the refund. Keep conditional
  // and partial refunds out, including a condition before the comma.
  const head = text.slice(0, match.index + match[0].length);
  if (
    uncertainPayment.test(head) ||
    /部分|另一|其他|另笔|未|不曾|并不|非全额|待核|申请|(?:可以?|将会?)全额/.test(head)
  )
    return false;
  const tail = text.slice(head.length);
  if (/^的?申请|部分|非全额|待核|尚待|可能|未生效|未核实|未确认/.test(tail)) return false;
  // A fresh, completed charge can replace the reversed one. Reissuing an
  // invoice alone, or predicting another payment, is insufficient.
  if (paidReplacement(tail) && !reversed.test(tail)) return false;
  const context =
    receipt ??
    head
      .split(/[，,；;]/)
      .slice(0, -1)
      .join('，');
  if (!context) return true;
  const clause = head.split(/[，,；;]/).at(-1)! + tail.split(/[，,；;]/)[0]!;
  if (/(?:原|旧|首笔)(?:账单|单|款|付款)/.test(clause) && paidReplacement(context)) return false;
  const deposit = /保证金|押金/.exec(clause);
  if (deposit && !context.includes(deposit[0])) return false;
  const fee = /(?:退回|退还|退款)([\p{Script=Han}]{1,24}费)用?[。.]?$/u.exec(clause)?.[1];
  if (fee && !context.includes(fee)) return false;
  const bill = /[本上下当](?:季度?|月|期)(?=账单)/.exec(clause);
  if (bill && !context.includes(bill[0])) return false;
  const subject = clause.replace(/^(?:次日|随后)/, '').split(/已|全额|全部/)[0]!;
  const item = charge(context);
  if (item && /费用?$/.test(subject) && !subject.endsWith(item)) return false;
  return parties(subject).every((name) => context.includes(name));
}

// Keep the history and the original citations readable even if all cited
// payments were cancelled. Do not present those as valid retained payments.
function superseded(job: DiscoveryJob, reference: Ref) {
  if (confirmedReversal(reference.quote)) return true;
  const passage = job.explore!.passages.find((p) => p.id === reference.passageId);
  if (!passage) return false;
  const sentences = materialSentences(passage.text);
  const i = sentences.indexOf(reference.quote);
  const next = i < 0 ? undefined : sentences[i + 1];
  return !!next && /(?:该笔|此笔|这笔)|^(?:次日|随后)/.test(next) && confirmedReversal(next, reference.quote);
}

// Do not let a narrative guess override a verified balance or turn a
// same-price renewal into incremental revenue. The original role findings
// stay visible. A separate note identifies the local interpretation.
export function applyEconomics(job: DiscoveryJob, brief: Brief, refs: Ref[], support: Ref[]) {
  if (brief.decision === 'investigate' && support.length && support.every((ref) => superseded(job, ref))) {
    brief.decision = 'defer';
    brief.focus = '暂缓，先核实最终结算';
    brief.claim = '目前没有足够证据确认该笔款项最终留存。';
    brief.rationale = '所引记录包含款项撤销或零实付线索，需以最终结算为准。';
    brief.alternative = '冲销也可能来自重新开单，需要核对替代账单。';
    brief.reviewNote = '本机已将撤销或零实付的记录排除出有效付款，原文保留供核对。';
    brief.signal = {
      subject: '同一笔交易的最终实付',
      basis: '同一客户的结算记录与退款明细',
      period: '下一次结算时',
      supports: '记录确认款项确已撤销或实付为零。',
      weakens: '更正后的有效账单和支付凭据表明有实际收款。',
      ifMissing: '不把原先款项计为新增实付。',
    };
    delete brief.signalWarning;
    return;
  }
  const result = contribution(job, refs, support);
  if (result?.reason) return withholdCalculation(brief, result.reason);
  if (result?.calculation) {
    brief.calculation = result.calculation;
    if (brief.decision === 'investigate') {
      const shortfall = result.net.lt(0);
      delete brief.signalWarning;
      brief.reviewNote = '根据引文中的实收、支出和客户范围在本机核算。检查条件只适用于列出的项目。';
      brief.focus = '先查同批客户下期的实收与新增支出';
      brief.claim = shortfall
        ? '我预计下期同一批客户的新增实收仍不足以覆盖所列新增支出。'
        : '我预计下期同一批客户的新增实收仍能覆盖所列新增支出。';
      brief.rationale =
        (shortfall ? '本期新增实收不足以覆盖' : '本期新增实收能覆盖') +
        '所列新增支出。还需核对其他成本和后续结算。';
      brief.alternative = shortfall
        ? '本期可能集中承担了一次性支出，下期实收或可覆盖支出。'
        : '本期差额可能来自暂时的成本优惠。';
      const covered = '下期新增实收扣除所列新增支出的差额为零或为正。';
      const uncovered = '下期新增实收扣除所列新增支出的差额为负。';
      brief.signal = {
        subject: '同批客户的实收与所列支出差额',
        basis: '同一批客户、同一产品、相同费用项目的结算台账',
        period: '下一结算期',
        supports: shortfall ? uncovered : covered,
        weakens: shortfall ? covered : uncovered,
        ifMissing: '缺少同口径的实收或任一费用，保留问题。',
      };
    }
    return;
  }
  const text = support.map((r) => r.quote).join('\n');
  // A linked price limitation or a named unresolved cost may narrow the
  // proposed test. Keep its full sentence separately and never feed it to
  // receipt arithmetic or infer additional revenue from it.
  const context: Ref[] = [];
  for (const passage of job.explore!.passages) {
    const lines = materialSentences(passage.text);
    for (const [index, quote] of lines.entries()) {
      if (context.length >= 2 || refs.some((r) => r.quote === quote)) continue;
      const adjacentPrice =
        /^(?:重开价|该价格|此价格|该单价|此单价).{0,12}首(?:月|期)/.test(quote) &&
        support.some((r) => r.passageId === passage.id && lines[index - 1] === r.quote);
      const pending = quote.match(/(本期|本季|本月)(?:实际)?([\p{Script=Han}]{1,6}(?:费用|成本))尚?未结算/u);
      const namedCost =
        pending &&
        /实收|到账/.test(text) &&
        text.includes(pending[1]!) &&
        [brief.alternative, brief.rationale, ...brief.gaps].some((s) => s.includes(pending[2]!));
      if (adjacentPrice || namedCost)
        context.push(...checkRefs([{ passageId: passage.id, quote }], [passage]));
    }
  }
  if (context.length) job.explore!.context = context;
  if (
    scopeSignal(
      brief,
      [...refs, ...context].map((r) => r.quote),
      support.map((r) => r.quote)
    )
  ) {
    delete brief.signalWarning;
    return;
  }
  const renewal = support.some(
    (r) =>
      /续费|续约|续签/.test(r.quote) &&
      /实际付款|实际付费|实付|实际支付/.test(r.quote) &&
      /(?:单价|价格)(?:与(?:上期|去年|上年)相同|不变|持平)|原价续[约费]/.test(r.quote) &&
      !uncertainPayment.test(r.quote) &&
      !/(?:未|不|取消|无)(?:实际)?(?:续约|续签|续费|付款|付费|支付|实付)|退款|冲销|作废/.test(r.quote)
  );
  if (renewal && brief.decision === 'investigate' && !/增购|额外支付|加购|提价|扩容|新增席位/.test(text)) {
    delete brief.signalWarning;
    brief.reviewNote = '原文只确认了按原价续费。本机将下次检查设为同批客户留存。';
    brief.focus = '先查同批客户的续付与退出';
    brief.claim = '我预计已续费的客户在下期仍愿意按原价付费。';
    brief.rationale = '同价续费可验证留存，尚不能据此判断新增收入。';
    brief.alternative = '本次续费可能来自合同惯性，替代方案成熟后客户仍可能退出。';
    brief.signal = {
      subject: '原合同客户的续付和退出情况',
      basis: '同批客户逐户续费结算单，保留未续费者和原单价',
      period: '下一合同续约期',
      supports: '原付费客户继续按原价实付，退出未增加。',
      weakens: '更多客户退出、改用免费替代或需降价才续约。',
      ifMissing: '未找到同批客户的逐户付款记录，暂不判断留存变化。',
    };
    return;
  }
  if (
    /已(?:形成|实现|构成).{0,4}(?:可确认|确认)收入/.test(brief.claim ?? '') &&
    !/确认收入|收入确认/.test(text)
  ) {
    brief.claim = '这笔付款能否形成收入，仍取决于交付、验收和合同条款。';
    brief.reviewNote = '付款记录无法单独确认收入，需核对履约依据。';
  }
  if (
    brief.decision === 'investigate' &&
    /约定|合同规定|须|应当/.test(text) &&
    /交付|验收/.test(text) &&
    !/已(?:经)?(?:完成)?(?:交付|验收)|验收通过|交付完毕/.test(text) &&
    /已确认|已交付|已履约|已验收|交付和验收状态/.test(
      [brief.claim, brief.rationale, brief.signalWarning].join('')
    )
  ) {
    brief.claim = '我预计核对同笔付款的交付和验收记录后，可确认这项服务已经履约。';
    brief.rationale = '合同列明了履约要求。现有收款线索还需与实际交付、验收记录核对。';
    brief.signal = {
      ...brief.signal,
      basis: '同一订单的收款回单、履约条款和交付验收记录',
      supports: '该笔收款对应的服务已按合同交付并通过验收。',
      weakens: '服务尚未交付、验收失败或款项已经退回。',
      ifMissing: '未取得交付和验收凭据，暂不确认收入。',
    };
    delete brief.signalWarning;
    brief.reviewNote = '本机区分了合同约定与已履约事实。';
    return;
  }
  if (
    brief.decision === 'defer' &&
    refs.some((r) => confirmedReversal(r.quote)) &&
    /谁赚|赚到钱|未形成.*付费收入/.test(brief.claim ?? '') &&
    support.every((r) => superseded(job, r))
  ) {
    brief.claim = '我怀疑该笔退款后，收款方没有保留这项服务的净收款。';
    brief.alternative = '退款可能是更换发票的中间步骤，仍需核对重开账单和实际到账。';
    brief.signal = {
      ...brief.signal,
      basis: '同一客户的退款流水、结算更正和重开账单的付款回单',
      supports: '全额退款最终生效，没有同笔业务的替代实付。',
      weakens: '同笔业务另有更正后实付且到账未退。',
      ifMissing: '未取得最终结算时暂不判断净收款，也不推断利润。',
    };
    brief.reviewNote = '本机把核查范围限定在退款后的净收款。';
    delete brief.signalWarning;
    return;
  }
  if (
    brief.decision === 'investigate' &&
    /先|优先|跟踪/.test(job.input.question) &&
    !/临时|一次性|首月|预计|可能|未实际/.test(text) &&
    /额外|超额|新增|追加/.test(text) &&
    /分钟|按量|用量|工时|点数|调用/.test(text) &&
    /实付|实际(?:支付|付款|多付|付费)|已实收/.test(text)
  ) {
    brief.claim = '我预计同一客户下一结算期仍会为额外用量单独付款。';
    brief.rationale = '本期已有额外用量的实付线索。下期能否继续收费，以及收入能否覆盖新增成本，仍需核实。';
    brief.alternative = '本次超额可能只由临时项目引起，后续用量仍可由原套餐覆盖。';
    brief.signal = {
      subject: brief.signal.subject,
      period: '下一结算周期',
      basis: '同一客户、同一计费单位的分项账单与支付回单，另核对服务商对应新增成本',
      supports: '下一期额外用量再次单独结算、实付且未退款。',
      weakens: '用量回到原套餐内，不再额外付款，或该项收费被全额退款。',
      ifMissing: '缺少同口径付款记录时暂不判断持续性，未取得对应成本时不判断盈利。',
    };
    brief.reviewNote = '本机分开核对当期实付、下期是否续付和服务商的新增成本。';
    delete brief.signalWarning;
    return;
  }
  if (
    /赚钱|盈利|利润/.test(job.input.question) &&
    refs.some((r) => /免费|试点|试用/.test(r.quote)) &&
    !/成本|利润/.test(brief.signal.basis)
  ) {
    if (brief.signal.basis.length < 450) brief.signal.basis += '，另核对同一产品的收入和对应成本明细';
    if (brief.signal.ifMissing.length < 450) brief.signal.ifMissing += '。没有产品级收支，暂不判断盈利。';
  }
  alignPaymentSignal(brief, refs.map(r => r.quote));
}
