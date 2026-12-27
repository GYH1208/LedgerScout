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
const billQuarter = new RegExp(quarter.source + '的?账单', 'i');
function period(text: string) {
  const match = quarter.exec(text);
  if (!match) return;
  const q = match[2] ?? match[3]!;
  return { year: match[1], q: Number(q) || '一二三四'.indexOf(q) + 1 };
}

function normalize(text: string) {
  return text
    .normalize('NFKC')
    .replace(/\s/g, '')
    .replace(/(?:实际(?:付款|支付|付费)|实付|付款|支付|付费)(?:总金额|金额|总额|额)?/g, '实付')
    .replace(/[。.]$/, '');
}

const paidAmount = /实付(?:为|了|共计|合计|:)?(?:人民币)?(\d{1,15}(?:\.\d{1,4})?)(万元|元|美元|亿元)(?=[,;]|$)/;
function amount(text: string) {
  const s = normalize(text);
  const time = period(s);
  const m = paidAmount.exec(s);
  if (!time || !m || hypothetical.test(s) || /没有|未|并非|不曾|减免|退款|返还|含税价调整|调整后/.test(s))
    return;
  const scope = s.replace(quarter, '').replace(m[0], '').replace(/[,;:]/g, '');
  if (!scope || quarter.test(scope) || /[0-9]/.test(scope)) return;
  return { ...time, unit: m[2]!, scope, value: new Decimal(m[1]!) };
}
type Payment = NonNullable<ReturnType<typeof amount>>;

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

function signalDirection(signal: ObservationVersion['signal'], point: Payment) {
  const subject = normalize(signal.subject).replace(/的?(?:季度)?实付$/, '');
  const basis = normalize(signal.basis).replace(subject, '');
  const when = normalize(signal.period).replace(/(?:末|结束时)$/, '');
  const target = period(when);
  if (target) {
    if (when.replace(quarter, '') || target.q !== point.q || (target.year && target.year !== point.year))
      return 0;
  } else if (!/^(?:下一?个?|次|本|每个?)季度?$/.test(when)) return 0;

  // A generic word such as "团队" must not match the end of "甲团队".
  const qualifiers =
    /同一份?|相同|本|原|该|合同|合约|席位数?|口径|范围|不变|固定|保持|季度|账单|结算单|记录|显示|的|在|下|和|与|及|、|,/g;
  if (
    !subject ||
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
  if (terms) return { payer, contract: terms[1] };
}

function separateBill(text: string, target: ReturnType<typeof billScope>, outsidePeriod: boolean) {
  if (!target) return false;
  const scope = text
    .replace(quarter, '')
    .replace(paidAmount, '')
    .replace(/(?:账单|款项|结算)?(?:已经?)?(?:全额|部分)?(?:退款|退费|退回|冲销|作废)$/, '');
  const bill = billScope(scope);
  if (!bill) return false;
  // A later refund date can still refer to the bill under review. Only
  // exclude the record when the quarter explicitly labels the bill itself.
  if (outsidePeriod && billQuarter.test(text)) return true;
  if (bill.payer !== target.payer)
    return !bill.payer.includes(target.payer) && !target.payer.includes(bill.payer);
  return !!(bill.contract && target.contract && bill.contract !== target.contract);
}

const adjustment =
  /退[款费回还]|已退|返还|冲[销回抵正账减]|撤[回销]|贷项|贷记|抵扣|抵免|减免|作废|重[列述]|更正|口径变更|范围变更|不可比|refund|revers(?:ed|al)|chargeback|credit(?:ed|issued|memo)|restat(?:ed|ement)|corrected/i;
const noAdjustment =
  /(?:无|(?:未|没有)(?:发生)?)(?:任何)?(?:退款|退费|冲销|更正)(?!率)|(?:退款|退费)率(?:为|是|:|=)(?:零|0(?:\.0+)?%?)(?=[,;]|$)/g;

function conflictReason(text: string, own: Payment, other: Payment, target: ReturnType<typeof billScope>) {
  const s = text.replace(noAdjustment, '');
  const adjusted = adjustment.test(s);
  if (!adjusted && !/实付|实收|收款|账单|结算|款项|金额/.test(s)) return;
  const time = period(s);
  if (time && quarter.test(s.replace(quarter, ''))) return '同一条记录涉及多个季度，请分别核实每季的最终账单。';
  const expected = time
    ? [own, other].find((p) => p.q === time.q && (!time.year || !p.year || p.year === time.year))
    : own;
  if (separateBill(s, target, !expected)) return;
  if (adjusted) return '有退款、更正或口径变化的记录，请先核对最终结算。';
  if (!expected) return;
  for (const match of s.matchAll(/(\d{1,15}(?:\.\d{1,4})?)(万元|元|美元|亿元|欧元|日元|港元|英镑|万美元)/g)) {
    if (expected.unit !== match[2] || !expected.value.eq(match[1]!))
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
  const previous = job.input.explore?.baseline;
  const insufficient = (reason: string, current?: Ref, conflict?: Ref): Comparison => ({
    direction: 'insufficient',
    reason,
    ...(previous ? { previous } : {}),
    ...(current ? { current } : {}),
    ...(conflict ? { conflict } : {}),
  });
  const refs = cited(brief, items),
    state = job.explore!;
  if (state.change === 'not-comparable' || state.change === 'restated') {
    const current = refs.find((r) => /变更|不可比|重列|重述|更正/.test(r.quote));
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
  const eligible = possible.filter(
    ({ point: p }) =>
      p.scope === before.scope &&
      p.unit === before.unit &&
      (p.year && before.year
        ? (+p.year - Number(before.year)) * 4 + p.q - before.q === 1
        : !p.year && !before.year && p.q === before.q + 1)
  );
  const conflicting = eligible.find(({ point }) => !point.value.eq(eligible[0]!.point.value));
  if (conflicting)
    return insufficient(
      '同一付款方的本季度实付记录金额冲突。请取得双方确认的最终结算单，再与上季比较。',
      eligible[0]!.ref,
      conflicting.ref
    );
  if (eligible.length !== 1)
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
  if (past) return insufficient('上期材料中' + past.reason, current);
  const present = settlementConflict(job, point, before);
  if (present) return insufficient('本期材料中' + present.reason, current, present.ref);
  const change = point.value.comparedTo(before.value);
  if (!change) return { direction: 'flat', previous, current, reason: '两期同口径的金额相同。' };
  const direction = good === change ? 'supports' : 'weakens';
  return {
    direction,
    previous,
    current,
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
function reconcileBrief(brief: Brief, comparison: Comparison, prior: ObservationVersion) {
  if (!comparison.previous || !comparison.current || brief.calculation) return;
  const point = amount(comparison.current.quote);
  const good = point && signalDirection(prior.signal, point);
  if (comparison.conflict) {
    brief.decision = 'defer';
    brief.focus = '暂缓判断，先核实最终结算单';
    brief.claim = '本期记录存在分歧，实付增减仍待核实。';
    brief.rationale = comparison.reason;
    brief.alternative = '记录可能对应不同结算版本，需核对更正、退款及生效时间。';
    if (good) {
      brief.signal = { ...prior.signal, period: '取得本季最终结算单时' };
      brief.reviewNote = (brief.reviewNote ?? '') + '记录冲突时沿用已确认的增减条件，不选取任一金额判断方向。';
    }
    return;
  }
  if (!good || comparison.direction === 'insufficient' || comparison.direction === 'not-comparable') return;
  const missingBaseline =
    /(?:缺|未见|没有|补齐|未附|未提供).{0,12}(?:上[一期季]|前[期季]|基准|基线)|(?:仅见|只有).{0,10}(?:单季|本期|当季)/;
  const fields = [brief.focus, brief.rationale, brief.alternative, brief.signal.period];
  const guessesTrend = /(?:本季度?|本期|当季).{0,18}(?:实付|实际付款).{0,8}(?:增[加长]|减少|下降|持平)/;
  if (!fields.some((text) => missingBaseline.test(text)) && !guessesTrend.test(brief.claim ?? '')) return;
  const increased = comparison.direction === (good > 0 ? 'supports' : 'weakens');
  const trend = comparison.direction === 'flat' ? '相同' : increased ? '增加' : '减少';
  const investigate = increased && brief.pro.length > 0;
  brief.decision = investigate ? 'investigate' : 'defer';
  brief.focus = investigate ? '先查实付增加能否持续' : '暂缓判断持续性，复核下季实付';
  brief.rationale = '两期引文显示同口径实付金额' + trend + '，仍需核对完整账单与退款记录。';
  brief.claim = '下季度同口径实付是否' + (good > 0 ? '增加' : '减少') + '，仍需用下一期账单验证。';
  brief.alternative = '结算时间或折扣变化也可能影响单季实付。';
  brief.signal = { ...prior.signal, period: '下季度' };
  brief.reviewNote = (brief.reviewNote ?? '') + '已按选定的上期引文和本轮原句复核增减，沿用已确认的支持与削弱条件。';
}

// A first bill can anchor a future check without implying anything about
// the past. Accept reordered contract/seat qualifiers only for a unique payer.
function firstBillScope(job: DiscoveryJob, support: Ref[], question: string) {
  if (support.length !== 1) return;
  const point = amount(support[0]!.quote);
  if (!point || settlementConflict(job, point, point)) return;
  const target = billScope(point.scope);
  if (!target || target.contract) return;
  const names = parties(question);
  if (names.length !== 1 || names[0] !== target.payer) return;
  for (const term of ['合同', '合约', '席位'])
    if (question.includes(term) !== point.scope.includes(term)) return;
  if (/合同[A-Za-z0-9]|合约[A-Za-z0-9]/.test(question)) return;
  return { subject: target.payer, terms: point.scope.slice(target.payer.length) };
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
  const question = normalize(job.input.question);
  const firstBill = !prior && brief.decision === 'defer' && !brief.signalWarning && brief.pro.length > 0;
  if (
    (brief.decision === 'investigate' || firstBill) &&
    !brief.calculation &&
    /季度|下季|环比/.test(question) &&
    /实付.{0,10}(?:增长|增加|上升|减少|下降)/.test(question) &&
    !/同比|增速|人均|每|客户数|用户数|比例|率|单价/.test(question)
  ) {
    const scopes = new Set(support.map((r) => amount(r.quote)?.scope).filter(Boolean));
    const baseline = firstBill ? firstBillScope(job, support, question) : undefined;
    const subject = firstBill ? baseline?.subject : [...scopes][0];
    if (
      subject &&
      scopes.size === 1 &&
      (firstBill || question.replaceAll('的', '').includes(subject.replaceAll('的', '')))
    ) {
      const down = /实付.{0,10}(?:下降|减少)/.test(firstBill ? question : brief.claim ?? question);
      brief.claim = firstBill
        ? '下季度核验同口径实付是否' + (down ? '减少。' : '增加。')
        : '我预计' + subject + '下季度同口径实付环比' + (down ? '减少。' : '增加。');
      brief.alternative = '即便继续续费，用量、单价或折扣的变化仍可能使实付金额走向相反。';
      brief.signal = {
        subject,
        basis: baseline ? (baseline.terms ? baseline.terms + '，' : '') + '季度实付' : subject + '实付',
        period: '下季度',
        supports: down ? '实付环比减少' : '实付环比增加',
        weakens: down ? '实付环比增加' : '实付环比减少',
        ifMissing: '缺少同口径金额或记录冲突时，索取双方确认的最终付款单，暂不判断增减。',
      };
      delete brief.signalWarning;
      brief.reviewNote = (brief.reviewNote ?? '') + (firstBill
        ? '本期实付可作为下季度的比较基准，尚不能判断此前的增减。'
        : '本机按同一主体的季度实付金额设置检查。仅有续费记录无法判断金额增减。');
    }
  }
  if (prior) {
    const comparison = compareEvidence(job, prior, brief, items, previousJob);
    job.explore!.comparison = comparison;
    reconcileBrief(brief, comparison, prior);
  }
}
