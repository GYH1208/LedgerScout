import { Decimal } from 'decimal.js';
import { applyEconomics } from './observation-economics.js';
import { disclosureOnly } from './observation-grounding.js';
import { parties } from './observation-parties.js';
import type { DiscoveryJob } from '../../equity-data/src/discovery-types.js';
import type {
  Brief,
  Comparison,
  ExploreInput,
  Finding,
  ObservationVersion,
  Passage,
  Ref,
} from '../../equity-data/src/observation-types.js';
import { checkRefs, materialSentences } from './observation-evidence.js';

// An opt-in is a pointer to one exact, previously cited quote. Never accept a
// replacement string from a client or synthesize a baseline from a personal view.
export function assertBaseline(input: ExploreInput, previous?: DiscoveryJob) {
  const baseline = input.baseline;
  if (!baseline) return;
  const state = previous?.explore;
  if (
    !state ||
    previous?.id !== input.priorJobId ||
    state.context?.some((r) => r.passageId === baseline.passageId && r.quote === baseline.quote) ||
    previous.input.explore?.observationId !== input.observationId ||
    !Object.values(state.roles).some((role) =>
      role.findings.some((f) =>
        f.refs.some((ref) => ref.passageId === baseline.passageId && ref.quote === baseline.quote)
      )
    )
  )
    throw Error('INVALID_BASELINE');
  checkRefs([baseline], state.passages);
}

function cited(brief: Brief, items: Finding[]) {
  const ids = new Set([...brief.pro, ...brief.contra]);
  const unique = new Map<string, Ref>();
  for (const f of items)
    if (ids.has(f.id)) for (const r of f.refs) unique.set(JSON.stringify([r.passageId, r.quote]), r);
  return [...unique.values()];
}

// Compare the same metric in successive quarters only when its scope is
// independently identifiable on BOTH lines. Never order evidence by fetch time.
const hypothetical =
  /预计|估算|假设|如果|可能|将|计划|未签|预测|约为|大约|至少|至多|补贴|取消|冲销|退回|已退|更正|作废|不含|不包括|不一致|(?:不|难以)可?比|口径变更/;
const quarter = /(?:(\d{4})年?)?(?:第?([一二三四1234])季度?|Q([1-4]))/i;
// “同一季度” is relative, whereas “本合同一季度实付” names Q1.
const relativeQuarter = /(?:上一|下一|这一|前一|(?<!合)同一)季度?/g;
const quarterLabel = new RegExp(quarter.source + '的?', 'i');
const billQuarter = new RegExp(quarterLabel.source + '账单', 'i');
function period(text: string) {
  const match = quarter.exec(text.replace(relativeQuarter, ''));
  if (!match) return;
  const q = match[2] ?? match[3]!;
  return { year: match[1], q: Number(q) || '一二三四'.indexOf(q) + 1 };
}

function normalize(text: string) {
  return text
    .normalize('NFKC')
    .replace(/\s/g, '')
    .replace(/(?:实际(?:付款|支付|付费)|实付款?|付款|支付|付费)(?:总金额|金额|总额|额)?/g, '实付')
    .replace(/[。.]$/, '');
}

// Parse one complete monetary token. Grouping is optional, never discard a
// sign or accept only the last three digits of a conflicting bill.
const decimal = /^(?:\d{1,15}|\d{1,3}(?:,\d{3}){1,4})(?:\.\d{1,4})?$/;
const paidAmount = /已?实付(?:为|了|共计?|合计|:)?(?:人民币|¥)?(\d[\d,.]*)(万元|元|美元|亿元)(?=[,;]|$)/;
function amount(text: string) {
  const s = normalize(text);
  const time = period(s);
  const m = paidAmount.exec(s);
  if (
    !time ||
    !m ||
    !decimal.test(m[1]!) ||
    hypothetical.test(s) ||
    /没有|未|并非|不曾|减免|退款|返还|含税价调整|调整后/.test(s)
  )
    return;
  const scope = s.replace(quarterLabel, '').replace(m[0], '').replace(/[,;:]/g, '');
  if (!scope || quarter.test(scope) || /[0-9]/.test(scope)) return;
  return { ...time, unit: m[2]!, scope, value: new Decimal(m[1]!.replaceAll(',', '')) };
}
type Payment = NonNullable<ReturnType<typeof amount>>;

function periodAmount({ year, q, value }: Payment) {
  return { period: (year ? year + ' 年' : '') + '第 ' + q + ' 季度', amount: value.toFixed() };
}

// Recognize only a single quarter-on-quarter comparison. A growth rate,
// customer count, threshold or second condition must remain unresolved.
function sign(condition: string, subject: string) {
  const trend = normalize(condition)
    .replace(subject, '')
    .replace(/的?(?:本季度?|本期|季度)?实付/, '')
    .replace(/^(?:[较比][上前]一?个?(?:季度?|期)|与[上前]一?个?(?:季度?|期)相比),?/, '环比');
  if (/^环比(?:增长|增加|提高|上升|上涨|增多|走高)$/.test(trend)) return 1;
  if (/^环比(?:减少|下降|下滑|降低|回落|下跌)$/.test(trend)) return -1;
  return 0;
}

const differentMetric =
  /同比|人均|户均|每(?:个|位|一)?(?:席|人|户|次|笔|月|年|日|单|客户|用户)|单价|增速|增幅|降幅|比例|比率|客户数|用户数|笔数|次数|至少|至多|门槛|超过|(?:且|同时).{0,20}(?:成本|费用|支出|收入|利润)/;

function signalDirection(signal: ObservationVersion['signal'], point: Payment) {
  const subject = normalize(signal.subject).replace(/的?(?:季度)?实付$/, '');
  const basis = normalize(signal.basis).replace(subject, '');
  const when = normalize(signal.period).replace(/(?:末|结束时|结算时)$/, '');
  // Check relative language first. The 一 in 下一季度 is not a quarter number.
  if (!/^(?:下一?个?|次|本|每个?)季度?$/.test(when)) {
    const target = period(when);
    if (
      !target ||
      when.replace(quarter, '') ||
      target.q !== point.q ||
      (target.year && target.year !== point.year)
    )
      return 0;
  }

  // A generic word such as "团队" must not match the end of "甲团队".
  const qualifiers =
    /同一份?|相同|本|原|该|合同|合约|席位数?|口径|范围|不变|固定|保持|季度|账单|结算单|记录|显示|的|在|下|和|与|及|、|,/g;
  if (
    !subject ||
    differentMetric.test(subject) ||
    !point.scope.startsWith(subject) ||
    point.scope.slice(subject.length).replace(qualifiers, '') ||
    basis.replace(qualifiers, '') !== '实付' ||
    (/合同|合约/.test(basis) && !/合同|合约/.test(point.scope)) ||
    (basis.includes('席位') && !point.scope.includes('席位'))
  )
    return 0;
  const good = sign(signal.supports, subject);
  return good === -sign(signal.weakens, subject) ? good : 0;
}

// Only an independently labelled bill can be excluded. A name mentioned
// in commentary, joint payment or a reference like 该笔 does not establish
// that another customer owns the charge.
function billScope(scope: string) {
  const [payer, other] = parties(scope);
  if (!payer || other || !scope.startsWith(payer)) return;
  const rest = scope.slice(payer.length).replaceAll(',', '');
  const terms = /^的?(?:(?:同一份?|本|原|该)?(?:合同|合约)([A-Za-z]+)?)?(?:席位数?(?:不变|固定)?)?$/.exec(rest);
  if (terms) {
    const basis = rest
      .replace(/^的/, '')
      .replace(/^(?:同一份?|本)(?=合同|合约)/, '本')
      .replace(/席位数/, '席位')
      .replace(/席位固定$/, '席位不变');
    return { payer, contract: terms[1], basis };
  }
}

function sameScope(a: Payment, b: Payment) {
  if (a.scope === b.scope) return true;
  const first = billScope(a.scope);
  const second = billScope(b.scope);
  return !!first && first.payer === second?.payer && first.basis === second.basis;
}

function adjacent(before: Payment, after: Payment) {
  return (
    sameScope(before, after) &&
    before.unit === after.unit &&
    (before.year && after.year
      ? (+after.year - Number(before.year)) * 4 + after.q - before.q === 1
      : !before.year && !after.year && after.q === before.q + 1)
  );
}

function separateBill(text: string, target: ReturnType<typeof billScope>, outsidePeriod: boolean) {
  if (!target) return false;
  const scope = text
    .replace(/^另一(?:位)?客户/, '')
    .replace(quarterLabel, '')
    .replace(/最终(?=已?实付)/, '')
    .replace(paidAmount, '')
    .replace(/退[款费]率(?:为|是|:|=)?\d+(?:\.\d+)?%$/, '')
    .replace(/(?:最终)?(?:没有|未曾?|无)?实付(?:为?零元|未发生)?$/, '')
    .replace(/(?:扣款|交易|实付|款项)(?:申请)?(?:失败|(?:被|遭)(?:银行)?(?:拒绝|驳回))(?:,银行拒绝执行)?(?:,(?:商户)?(?:最终)?(?:未到账|未入账|入账为零))?$/, '')
    .replace(/(?:账单|款项|结算|实付口径|口径)?(?:已经?)?(?:全额|部分)?(?:退款|退费|退回|冲销|作废|重述|重列|变更|调整|改变|变化)$/, '');
  const bill = billScope(scope);
  if (!bill) return false;
  // A later refund date can still refer to the bill under review. Only
  // exclude the record when the quarter explicitly labels the bill itself.
  if (outsidePeriod && billQuarter.test(text)) return true;
  if (bill.payer !== target.payer)
    return !bill.payer.includes(target.payer) && !target.payer.includes(bill.payer);
  return !!(bill.contract && target.contract && bill.contract !== target.contract);
}

// A separately labelled deposit is not part of an itemized service fee.
// A net total, an unspecified refund or a joint adjustment remains ambiguous.
function separateDeposit(s: string, scope: string) {
  if (!/费用?$/.test(scope) || /保证金|押金/.test(scope) || !/保证金|押金/.test(s)) return false;
  const clause = s.replace(quarterLabel, '').replace(/^(?:次日|随后)/, '');
  const [payer, other] = parties(clause);
  if (other) return false;
  const charge = payer && clause.startsWith(payer) ? clause.slice(payer.length) : clause;
  const item = charge.replace(/(保证金|押金)(?:人民币)?\d+(?:\.\d+)?(?:万元|元)/, '$1');
  return /^(?:另一笔|另)?(?:(?:保证金|押金)(?:已经?)?(?:全额)?(?:退回|退还|退款)|(?:已经?)?(?:全额)?(?:退回|退还)(?:保证金|押金))$/.test(item);
}

const adjustment =
  /退[款费回还至清票]|已退|返还|冲[销回抵正账减]|撤[回销]|贷项|贷记|抵扣|抵免|减免|作废|更正|(?:交易|款项|实付)(?:已经?)?取消|refund|revers(?:ed|al)|chargeback|credit(?:ed|issued|memo)|corrected/i;
const noAdjustment =
  /(?:无|(?:未|没有)(?:被|有|发生过?)?)(?:任何)?(?:退款|退费|退回|退还|冲销|冲正|更正|重述|重列)(?!率)|(?:退款|退费)(?:率|金额|额)?(?:为|是|:|=)?(?:零|0(?:\.0+)?)(?:%|元)?(?=[,;]|$)/g;
const denied =
  /(?:没有|未曾?|并非|不曾|无)(?:发生|进行|完成)?(?:实付|实收|收款|扣款|到账|付)(?!记录|凭据|证明|回单|增加|增长)/;
const failedPayment =
  /(?:实付|实收|收款|扣款|款项|交易|转账|划款)(?:尚|并|后来|凭证|申请)?(?:未发生|未到账|未入账|未执行|未成功|不存在|不成立|失败|(?:被|遭)(?:银行)?(?:拒绝|驳回))|(?:银行|支付机构|发卡行)(?:已经?)?(?:拒绝执行|拒绝|驳回)(?=扣款|付款|实付|支付|转账|划款|交易|汇款|该笔|此笔|这笔|,|$)|拒付(?!率)/;
const zeroReceipt = /(?:入账|到账)(?:金额|款项)?(?:为|是|:)?(?:人民币)?(?:零|0(?:\.0+)?)(?:万元|元)?(?=[,;]|$)/;
const estimatedPayment = /(?:实付|款项|金额).{0,12}(?:只是|仅是|仅为|是)(?:预计|计划|暂估|预估)/;
const scopeChanged =
  /(?:口径|范围|合同|合约|席位数?)(?:已经?|发生|有)?(?:不同|变化|变更|调整|改变|切换|更换|翻倍|增加|减少)|不可比|notcomparable|changein(?:scope|basis|methodology)/i;
const termsChanged =
  /席位数?(?:已经?)?(?:从|由)[^,;]{1,12}(?:调|变|改|增加|减少)|(?<!未|没有)调整了?(?:结算|计费)?范围|已改为按[^,;]{1,10}计[价费]/;
const restated = /重列|重述|更正披露|restat(?:ed|ement)/i;

function revision(s: string) {
  if (scopeChanged.test(s) || termsChanged.test(s)) return 'not-comparable';
  if (restated.test(s)) return 'restated';
}

// Classify only the selected new sentences. An unselected sentence may
// separately veto a trend in settlementConflict, never add visible evidence.
export function materialChange(sentences: string[], baseline?: Ref) {
  const point = baseline && amount(baseline.quote);
  const target = point && billScope(point.scope);
  let changed = false;
  for (const text of sentences) {
    const s = normalize(text).replace(noAdjustment, '');
    const hint = revision(s);
    if (!hint || separateBill(s, target, false)) continue;
    if (hint === 'not-comparable') return hint;
    changed = true;
  }
  return changed ? 'restated' : 'new';
}

const settlementNumber =
  /([负+−-]?)([¥$€]?)([负+−-]?\d[\d,.]*|[零〇一二三四五六七八九十百千]+)(万元|元|美元|亿元|欧元|日元|港元|英镑|万美元)?/g;

function conflictReason(text: string, own: Payment, other: Payment, target: ReturnType<typeof billScope>) {
  const s = text
    .replace(noAdjustment, '')
    .replace(/(?:未|没有|无)(?:发生|遭遇)?拒付(?!率)|(?:扣款|交易|实付)失败率/g, '');
  const adjusted = adjustment.test(s) || revision(s);
  const unpaid = denied.test(s) || failedPayment.test(s) || estimatedPayment.test(s);
  const zero = zeroReceipt.test(s);
  if (!adjusted && !unpaid && !zero && !/实付|实收|收款|账单|结算|款项|金额/.test(s)) return;
  const time = period(s);
  if (time && quarter.test(s.replace(quarter, ''))) return '同一条记录涉及多个季度，请分别核实每季的最终账单。';
  const expected = time
    ? [own, other].find((p) => p.q === time.q && (!time.year || !p.year || p.year === time.year))
    : own;
  if (separateBill(s, target, !expected) || separateDeposit(s, own.scope)) return;
  if (adjusted) return '有退款、更正或口径变化的记录，请先核对最终结算。';
  if (!expected) return;
  if (unpaid || (zero && !expected.value.isZero()))
    return '有关是否实付的记录冲突，请核对扣款结果与收款方最终入账。';
  for (const [, sign, symbol, value, unit] of s.matchAll(settlementNumber)) {
    if (!unit && !symbol) continue;
    if (
      sign ||
      !value ||
      !decimal.test(value) ||
      expected.unit !== unit ||
      (symbol && (symbol !== '¥' || unit === '美元')) ||
      !expected.value.eq(value.replaceAll(',', ''))
    )
      return '存在不同的结算金额或单位，请核对同一季度的最终账单。';
  }
}

function conflictCitation(passages: Passage[], passageId: string | undefined, quote: string) {
  if (!passageId || quote.length > 1000 || passages.filter((p) => p.id === passageId).length !== 1) return;
  try {
    return checkRefs([{ passageId, quote }], passages)[0];
  } catch (error) {
    // A clipped or ambiguous reference is still a reason to withhold a
    // trend. Never display the unverified text or request a model retry.
    if (!(error instanceof Error && error.message === 'INVALID_REFERENCE')) throw error;
  }
}

// The full originals may veto a comparison, never supply a missing number
// or a new quote. Only selected, frozen passages can be opened in the UI.
function settlementConflict(job: DiscoveryJob, own: Payment, other: Payment) {
  const state = job.explore!;
  const target = billScope(own.scope);
  const bodies = new Map<string, string | undefined>(state.passages.map((p) => [p.text, p.id]));
  for (const { text } of [...(job.input.explore?.notes ?? []), ...(state.collection?.pages ?? [])])
    if (!bodies.has(text)) bodies.set(text, undefined);
  for (const [body, passageId] of bodies) {
    for (const quote of materialSentences(body)) {
      for (const part of normalize(quote).split(';')) {
        const reason = conflictReason(part, own, other, target);
        if (!reason) continue;
        return { reason, ref: conflictCitation(state.passages, passageId, quote) };
      }
    }
  }
}

export function compareEvidence(
  job: DiscoveryJob,
  prior: ObservationVersion,
  brief: Brief,
  items: Finding[],
  previousJob?: DiscoveryJob
): Comparison {
  return compareReferences(job, prior, cited(brief, items), previousJob);
}

// A local check cannot become a finding or a new baseline. Only pair the
// selected prior with exact whole receipts in this run's frozen user notes.
export function localPaymentCheck(job: DiscoveryJob, prior: ObservationVersion, previousJob: DiscoveryJob) {
  const baseline = job.input.explore?.baseline;
  const before = baseline && amount(baseline.quote);
  if (!before) return;
  const refs: Ref[] = [];
  for (const p of job.explore!.passages) {
    if (p.kind !== 'note') continue;
    for (const quote of materialSentences(p.text)) {
      const point = amount(quote);
      if (!point || !adjacent(before, point) || !signalDirection(prior.signal, point)) continue;
      const ref = conflictCitation([p], p.id, quote);
      if (!ref) return;
      refs.push(ref);
    }
  }
  if (!refs.length) return;
  const check = compareReferences(job, prior, refs, previousJob);
  if (check.current && (check.amounts || check.conflictPeriod)) return check;
}

function compareReferences(
  job: DiscoveryJob,
  prior: ObservationVersion,
  refs: Ref[],
  previousJob?: DiscoveryJob
): Comparison {
  const previous = job.input.explore?.baseline;
  const insufficient = (
    reason: string,
    current?: Ref,
    conflictPeriod?: Comparison['conflictPeriod'],
    conflict?: Ref
  ): Comparison => ({
    direction: 'insufficient',
    reason,
    ...(previous ? { previous } : {}),
    ...(current ? { current } : {}),
    ...(conflictPeriod ? { conflictPeriod } : {}),
    ...(conflict ? { conflict } : {}),
  });
  const state = job.explore!;
  if (state.change === 'not-comparable' || state.change === 'restated') {
    const current = refs.find((r) => revision(normalize(r.quote).replace(noAdjustment, '')));
    return {
      direction: 'not-comparable',
      reason:
        state.change === 'restated'
          ? '本轮可能更正了同一期账单，请先核实有效版本。'
          : '材料提示范围或口径变化，请先核对两期口径。',
      ...(previous ? { previous } : {}),
      ...(current ? { current } : {}),
    };
  }
  if (!previous) return insufficient('未选择上期基准引文，暂不判断变化方向。');
  const candidates = refs.filter((r) => !materialSentences(previous.quote).includes(r.quote));
  const before = amount(previous.quote);
  const possible = candidates.flatMap((ref) => {
    const point = amount(ref.quote);
    return point ? [{ ref, point }] : [];
  });
  if (!before || !possible.length)
    return insufficient(
      '缺少可配对的季度实付金额，需核对同一主体、期间与单位。',
      candidates.length === 1 ? candidates[0] : undefined
    );
  const eligible = possible.filter(({ point }) => adjacent(before, point));
  const conflicting = eligible.find(({ point }) => !point.value.eq(eligible[0]!.point.value));
  if (conflicting)
    return insufficient(
      '同一付款方的本季度实付记录金额冲突。请取得双方确认的最终结算单，再与上季比较。',
      eligible[0]!.ref,
      'current',
      conflicting.ref
    );
  // Equivalent renderings (e.g. 100 and 100.00) supply one comparable
  // value. Keep the actual first citation and all original role findings.
  if (!eligible.length)
    return insufficient(
      '未唯一匹配同主体、同口径和相邻季度的实付记录。',
      possible.length === 1 ? possible[0]!.ref : undefined
    );
  const { ref: current, point } = eligible[0]!;
  const good = signalDirection(prior.signal, point);
  if (!good) return insufficient('请核对已确认的主体、季度付款金额和环比增减条件。', current);
  if (!previousJob?.explore || previousJob.id !== prior.jobId)
    return insufficient('未找到上期付款记录的完整上下文，无法核对基准。', current);
  const past = settlementConflict(previousJob, before, point);
  if (past) return insufficient('上期材料中' + past.reason, current, 'previous');
  const present = settlementConflict(job, point, before);
  if (present) return insufficient('本期材料中' + present.reason, current, 'current', present.ref);
  const delta = point.value.minus(before.value);
  const amounts = {
    unit: before.unit,
    previous: periodAmount(before),
    current: periodAmount(point),
    delta: delta.toFixed(),
    percent: before.value.isZero() ? null : delta.times(100).div(before.value).toFixed(),
  };
  const change = point.value.comparedTo(before.value);
  if (!change) return { direction: 'flat', previous, current, amounts, reason: '两期同口径的金额相同。' };
  const direction = good === change ? 'supports' : 'weakens';
  return {
    direction,
    previous,
    current,
    amounts,
    reason:
      '同口径金额较上季' +
      (change > 0 ? '增加' : '减少') +
      '，符合已确认的' +
      (direction === 'supports' ? '支持' : '削弱') +
      '条件。',
  };
}

// The model only sees an opt-in excerpt of the previous bill. It can still
// ask for originals, but its missing-baseline guess must not override a
// verified pair or turn conflicting amounts into a directional conclusion.
function reconcileBrief(brief: Brief, comparison: Comparison, prior: ObservationVersion, support: Ref[]) {
  if (!comparison.previous || brief.calculation) return;
  const before = amount(comparison.previous.quote);
  if (!before) return;
  const point = comparison.current && amount(comparison.current.quote);
  const good = point && signalDirection(prior.signal, point);
  if (comparison.direction === 'not-comparable' || comparison.direction === 'insufficient') {
    // A veto in an earlier or unselected original cannot become a citation.
    // Its absence from the citation list does not make this pair usable.
    if (
      comparison.direction === 'insufficient' &&
      !comparison.conflict &&
      !(point && good && adjacent(before, point))
    )
      return;
    brief.decision = 'defer';
    brief.focus = '暂缓判断，先核实最终结算单';
    brief.claim = '两期结算记录仍需核实，暂不判断实付增减。';
    brief.rationale = comparison.reason;
    brief.alternative = '记录可能对应不同结算版本，需核对范围、更正、退款及生效时间。';
    if (good) {
      brief.signal = { ...prior.signal, period: '取得本季最终结算单时' };
      delete brief.signalWarning;
      brief.reviewNote = (brief.reviewNote ?? '') + '记录冲突时沿用已确认的增减条件，不选取任一金额判断方向。';
    }
    return;
  }
  // The confirmed test, not the wording of the next model response, supplies
  // the sign. Carry it forward only for a verified pair and preserve all gaps.
  if (!good) return;
  const increased = comparison.direction === (good > 0 ? 'supports' : 'weakens');
  const trend = comparison.direction === 'flat' ? '相同' : increased ? '增加' : '减少';
  const investigate =
    increased &&
    support.some((r) => r.passageId === comparison.current?.passageId && r.quote === comparison.current.quote);
  brief.decision = investigate ? 'investigate' : 'defer';
  brief.focus = investigate ? '先查实付增加能否持续' : '暂缓判断持续性，复核下季实付';
  brief.rationale = '两期引文显示同口径实付金额' + trend + '，仍需核对完整账单与退款记录。';
  brief.claim = '下季度同口径实付是否' + (good > 0 ? '增加' : '减少') + '，仍需用下一期账单验证。';
  brief.alternative = '结算时间或折扣变化也可能影响单季实付。';
  brief.signal = { ...prior.signal, period: '下季度' };
  delete brief.signalWarning;
  brief.reviewNote = (brief.reviewNote ?? '') + '已按选定的上期引文和本轮原句复核增减，沿用已确认的支持与削弱条件。';
}

// Only replace a first draft's test if the whole question asks for this
// specific bill's simple quarterly increase or decrease. Unknown modifiers,
// payees, thresholds and additional metrics must survive unchanged.
function firstBillScope(job: DiscoveryJob, support: Ref[], signal: Brief['signal']) {
  const points = support.flatMap((r) => amount(r.quote) ?? []);
  if (points.length !== 1) return;
  const point = points[0]!;
  const question = normalize(job.input.question);
  const checks = [question, signal.subject, signal.basis, signal.supports, signal.weakens];
  if (checks.some((s) => differentMetric.test(s))) return;
  const trend =
    /实付(?:下一?季度?)?(?:是否|有没有|会不会|能否)?(?:会|能)?(?:继续)?(?:环比)?(增长|增加|上升|减少|下降)(?:吗|呢)?(?:[?,。](?:应该?|该)?(?:如何|怎么)复核)?[?。]?$/.exec(question);
  if (!trend || !/季度|下季|环比/.test(question)) return;
  const target = billScope(point.scope);
  const subject = target && !target.contract ? target.payer : point.scope;
  const prefix = question.slice(0, trend.index);
  if (!prefix.includes(subject) || parties(subject).length !== 1) return;
  const qualifiers =
    /同一份?|相同|本|原|该|合同|合约|席位数?|同口径|不变|固定|保持|后续|下季(?:度)?|季度|条件|时|的|在|下|和|与|及|、|,/g;
  if (prefix.replace(subject, '').replace(qualifiers, '')) return;
  for (const term of ['合同', '合约', '席位'])
    if (question.includes(term) !== point.scope.includes(term)) return;
  if (settlementConflict(job, point, point)) return;
  return { subject, terms: point.scope.slice(subject.length), down: /下降|减少/.test(trend[1]!) };
}

export function finishAnalysis(
  job: DiscoveryJob,
  brief: Brief,
  items: Finding[],
  prior?: ObservationVersion,
  previousJob?: DiscoveryJob
) {
  const refs = cited(brief, items);
  const support = items.filter((f) => brief.pro.includes(f.id)).flatMap((f) => f.refs);
  if (disclosureOnly(support, job.explore!.passages)) {
    // A role can accurately quote the filing without having a payment.
    // Keep it auditable but separate from signed evidence and baselines.
    brief.pro = [];
    job.explore!.context = refs.filter((r) =>
      support.some((s) => s.passageId === r.passageId && s.quote === r.quote)
    );
  } else applyEconomics(job, brief, refs, support);
  // A paid renewal may be smaller than the preceding quarter. Only generate
  // a signed amount test for one precisely identified scope and an explicit
  // request to track successive quarterly amounts, never counts or rates.
  if (!prior && !brief.calculation && brief.pro.length && !brief.signalWarning) {
    const baseline = firstBillScope(job, support, brief.signal);
    if (baseline) {
      const { subject, terms, down } = baseline;
      const deferred = brief.decision === 'defer';
      brief.claim = deferred
        ? '下季度核验同口径实付是否' + (down ? '减少。' : '增加。')
        : '我预计' + subject + '下季度同口径实付环比' + (down ? '减少。' : '增加。');
      brief.alternative = '即便继续续费，用量、单价或折扣的变化仍可能使实付金额走向相反。';
      brief.signal = {
        subject,
        basis: (terms ? terms + '，' : '') + '季度实付',
        period: '下季度',
        supports: down ? '实付环比减少' : '实付环比增加',
        weakens: down ? '实付环比增加' : '实付环比减少',
        ifMissing: '缺少同口径金额或记录冲突时，索取双方确认的最终付款单，暂不判断增减。',
      };
      brief.reviewNote = (brief.reviewNote ?? '') + (deferred
        ? '本期实付可作为下季度的比较基准，尚不能判断此前的增减。'
        : '本机按同一主体的季度实付金额设置检查。仅有续费记录无法判断金额增减。');
    }
  }
  if (prior) {
    let comparison = compareReferences(job, prior, refs, previousJob);
    // The model may cite only the bank's rejection. Show the opposing note
    // as context only if the cited rejection actually vetoes that receipt.
    if (
      previousJob && comparison.direction === 'insufficient' && !comparison.conflictPeriod &&
      brief.contra.length && !refs.some(r => amount(r.quote))
    ) {
      const local = localPaymentCheck(job, prior, previousJob);
      const conflict = local?.conflict;
      if (
        local?.current && conflict && items.some(f => brief.contra.includes(f.id) &&
          f.refs.some(r => r.passageId === conflict.passageId && r.quote === conflict.quote))
      ) {
        comparison = local;
        (job.explore!.context ??= []).push(local.current);
      }
    }
    job.explore!.comparison = comparison;
    reconcileBrief(brief, comparison, prior, support);
  }
}
