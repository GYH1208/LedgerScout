import { Decimal } from 'decimal.js';
import { applyEconomics } from './observation-economics.js';
import { disclosureOnly } from './observation-grounding.js';
import type { DiscoveryJob } from '../../equity-data/src/discovery-types.js';
import type {
  Brief,
  Comparison,
  ExploreInput,
  Finding,
  ObservationVersion,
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

function amount(text: string) {
  const s = normalize(text);
  const time = period(s);
  const m = /实付(?:为|了|共计|合计|:)?(?:人民币)?(\d{1,15}(?:\.\d{1,4})?)(万元|元|美元|亿元)(?=[,;]|$)/.exec(
    s
  );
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

// Frozen originals can veto a comparison, never supply a missing number.
// No surrounding text from the earlier job enters a model request or a gap.
function settlementConflict(job: DiscoveryJob, own: Payment, other: Payment) {
  const state = job.explore!;
  const bodies = new Set([
    ...(job.input.explore?.notes ?? []).map((n) => n.text),
    ...(state.collection?.pages ?? []).map((p) => p.text),
    ...state.passages.map((p) => p.text),
  ]);
  for (const body of bodies) {
    const text = body.replace(/(?:无|未发生|没有)(?:退款|退费|冲销|更正)/g, '');
    if (
      /退[款费回还]|已退|返还|冲[销回抵正账减]|撤[回销]|贷项|贷记|抵扣|抵免|减免|作废|重[列述]|更正|口径变更|范围变更|不可比|refund|revers(?:ed|al)|chargeback|credit(?:ed|\s+(?:issued|memo))|restat(?:ed|ement)|corrected/i.test(
        text
      )
    )
      return '有退款、更正或口径变化的记录，请先核对最终结算。';
    for (const sentence of materialSentences(body)) {
      const s = normalize(sentence);
      if (!/实付|实收|收款|账单|结算|款项|金额/.test(s)) continue;
      const time = period(s);
      const expected = time
        ? [own, other].find((p) => p.q === time.q && (!time.year || !p.year || p.year === time.year))
        : own;
      if (!expected) continue;
      for (const match of s.matchAll(/(\d{1,15}(?:\.\d{1,4})?)(万元|元|美元|亿元)/g)) {
        if (expected.unit !== match[2] || !expected.value.eq(match[1]!))
          return '存在不同的结算金额，请核对同一季度的最终账单。';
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
  const insufficient = (reason: string, current?: Ref): Comparison => ({
    direction: 'insufficient',
    reason,
    ...(previous ? { previous } : {}),
    ...(current ? { current } : {}),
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
  if (eligible.length > 1 && eligible.some(({ point }) => !point.value.eq(eligible[0]!.point.value)))
    return insufficient('同一主体的本季度实付记录金额冲突。请取得双方确认的最终结算单，再与上季比较。');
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
  if (past) return insufficient('上期材料中' + past, current);
  const present = settlementConflict(job, point, before);
  if (present) return insufficient('本期材料中' + present, current);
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
  if (
    brief.decision === 'investigate' &&
    !brief.calculation &&
    /季度|下季|环比/.test(question) &&
    /实付.{0,10}(?:增长|增加|上升|减少|下降)/.test(question) &&
    !/同比|增速|人均|每|客户数|用户数|比例|率|单价/.test(question)
  ) {
    const scopes = new Set(support.map((r) => amount(r.quote)?.scope).filter(Boolean));
    const subject = [...scopes][0];
    if (
      subject &&
      scopes.size === 1 &&
      question.replaceAll('的', '').includes(subject.replaceAll('的', ''))
    ) {
      const down = /实付.{0,10}(?:下降|减少)/.test(brief.claim ?? question);
      brief.claim = '我预计' + subject + '下季度同口径实付环比' + (down ? '减少。' : '增加。');
      brief.alternative = '即便继续续费，用量、单价或折扣的变化仍可能使实付金额走向相反。';
      brief.signal = {
        subject,
        basis: subject + '实付',
        period: '下季度',
        supports: down ? '实付环比减少' : '实付环比增加',
        weakens: down ? '实付环比增加' : '实付环比减少',
        ifMissing: '缺少同口径金额或记录冲突时，索取双方确认的最终付款单，暂不判断增减。',
      };
      delete brief.signalWarning;
      brief.reviewNote = '本机按同一主体的季度实付金额设置检查。仅有续费记录无法判断金额增减。';
    }
  }
  if (prior) job.explore!.comparison = compareEvidence(job, prior, brief, items, previousJob);
}
