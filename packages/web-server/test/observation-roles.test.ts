import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { RequestModel } from '../../agent-runtime/src/types.js';
import type { DiscoveryJob } from '../../equity-data/src/discovery-types.js';
import type {
  Brief,
  ObservationVersion,
  Passage,
  Ref,
  Role,
} from '../../equity-data/src/observation-types.js';
import { DiscoveryBudget, newDiscoveryJob } from '../src/discovery-runtime.js';
import { runRoles } from '../src/observation-roles.js';
import { observationCases } from './fixtures/observations.js';

const sample = observationCases.find((c) => c.id === 'testing-paid')!;
const [free, paid] = sample.notes;
const signal = {
  subject: '同一开发团队',
  basis: '额外测试分钟的收入扣除变动成本',
  period: '下季度',
  supports: '仍为正',
  weakens: '转负或不再另付费',
  ifMissing: '暂缓，寻找结算记录',
};
const prior: ObservationVersion = {
  observationId: 'obs_test',
  version: 1,
  jobId: 'j_prior',
  confirmedAt: '2026-09-30',
  view: 'personal-private',
  signal,
  nextCheck: '2027-04-01',
  horizonMonths: 12,
  gaps: ['续约条款不明'],
};

function makeJob() {
  const job = newDiscoveryJob('explore', {
    members: [],
    companies: [],
    universeVersion: 0,
    question: sample.question,
    explore: { observationId: prior.observationId, mode: 'verify', expectedVersion: 1, notes: sample.notes },
  });
  const passages: Passage[] = sample.notes.map(({ title, text }, i) => ({
    id: 'p_' + i,
    sourceId: 's_' + i,
    kind: 'note',
    title,
    text,
    start: 0,
    fetchedAt: job.createdAt,
    hash: createHash('sha256').update(text).digest('hex'),
  }));
  job.explore = { stage: 'industry', roles: {}, passages };
  return job;
}

const validate = (refs: Ref[], sent: Passage[]) =>
  refs.map((r) => {
    if (!sent.some((p) => p.id === r.passageId && r.quote && p.text.includes(r.quote)))
      throw Error('INVALID_REFERENCE');
    return r;
  });
const finding = (passageId: string, quote: string, inference = '考虑额外付费路径。') => ({
  attribution: 'customer',
  inference,
  refs: [{ passageId, quote }],
});
function replies() {
  const synthesis: Brief = {
    decision: 'investigate',
    focus: '先核对测试服务能否持续收费。',
    alternative: '暂缓助手，赠额可能够用。',
    rationale: '核验同一团队的测试成本。',
    pro: ['business:0'],
    contra: ['challenge:0'],
    signal,
    gaps: [],
  };
  return {
    industry: {
      hypothesis: '关注开发工具的间接受益者。',
      findings: [] as ReturnType<typeof finding>[],
      gaps: ['团队样本有限'],
    },
    business: { hypothesis: 'business-private', findings: [finding('p_1', paid!.text)], gaps: ['成本未知'] },
    challenge: {
      hypothesis: '支出可能不变。',
      findings: [finding('p_0', free!.text, '套餐可能覆盖新增使用。')],
      gaps: [],
    },
    synthesis,
  };
}
type Stage = Role | 'synthesis';
type Options = {
  calls?: Stage[];
  save?: () => void;
  signal?: AbortSignal;
  results?: Partial<Record<Stage, unknown>>;
  inspect?: (role: Stage, content: string) => void;
  previous?: ObservationVersion;
};
async function execute(
  job: DiscoveryJob,
  { calls = [], save = () => {}, signal, results = replies(), inspect, previous }: Options = {}
) {
  const request: RequestModel = async ({ messages, tools }) => {
    assert.deepEqual(tools, []);
    assert.deepEqual(
      messages.map((m) => m.role),
      ['system', 'user']
    );
    const content = messages[1]!.content;
    const role = JSON.parse(content).role as Stage;
    calls.push(role);
    inspect?.(role, content);
    assert.equal(job.counts.modelRequests > 0, true);
    assert.equal(job.reservedMs, 150_000);
    return {
      content: JSON.stringify(results[role] ?? null),
      usage: { inputTokens: 5, outputTokens: 4, totalTokens: 9 },
    };
  };
  const budget = new DiscoveryBudget(job, save, signal);
  try {
    return await runRoles(job, budget, request, validate, previous);
  } finally {
    budget.close();
  }
}

test('blind challenge sees the same authorized passages and neither drafts nor prior; only synthesis sees personal context', async () => {
  const job = makeJob(),
    calls: Stage[] = [],
    saved: DiscoveryJob[] = [];
  job.input.explore!.notes = [...sample.notes, { title: '未发给角色', text: 'forbidden-original' }];
  const result = await execute(job, {
    calls,
    previous: prior,
    save() {
      saved.push(structuredClone(job));
    },
    inspect(role, prompt) {
      assert.ok(!prompt.includes('forbidden-original'));
      const data = JSON.parse(prompt);
      if (role === 'synthesis') {
        assert.deepEqual(data.prior, { view: prior.view, signal: prior.signal });
        assert.equal(data.roles.business.findings[0].id, 'business:0');
        assert.equal(data.roles.challenge.findings[0].refs[0].quote, free!.text);
        return;
      }
      assert.ok(!prompt.includes('personal-private'));
      assert.ok(!prompt.includes('business-private'));
      assert.deepEqual(
        data.passages.map((p: Passage) => p.text),
        sample.notes.map((n) => n.text)
      );
      assert.equal(data.question, sample.question);
    },
  });
  assert.deepEqual(calls, ['industry', 'business', 'challenge', 'synthesis']);
  assert.equal(result.decision, 'investigate');
  assert.deepEqual(result.contra, ['challenge:0']);
  assert.ok(result.gaps.includes('成本未知'));
  assert.ok(result.gaps.includes('续约条款不明'));
  assert.equal(job.tokenUsage.totalTokens, 36);
  assert.equal(job.counts.dataHttpRequests, 0);
  for (const [role, next] of [
    ['industry', 'business'],
    ['business', 'challenge'],
    ['challenge', 'synthesis'],
  ] as const) {
    const firstSaved = saved.find((s) => s.explore!.roles[role]);
    assert.equal(firstSaved?.explore?.stage, next);
  }
  assert.ok(
    saved.some(
      (s) =>
        s.explore?.stage === 'done' &&
        s.explore.outcome === 'draft' &&
        s.explore.brief?.decision === 'investigate'
    )
  );
});

test('resume before synthesis retains the three findings, reserved counts, elapsed time and usage', async () => {
  const job = makeJob(),
    controller = new AbortController(),
    calls: Stage[] = [];
  job.counts.elapsedMs = 3000;
  await assert.rejects(
    execute(job, {
      calls,
      signal: controller.signal,
      save() {
        if (job.explore?.stage === 'synthesis') controller.abort();
      },
    }),
    /CANCELLED/
  );
  assert.deepEqual(calls, ['industry', 'business', 'challenge']);
  assert.equal(job.explore!.brief, undefined);
  assert.equal(job.counts.modelRequests, 3);
  const resume = structuredClone(job),
    resumeCalls: Stage[] = [];
  resume.id = 'j_resume';
  resume.resumeOf = job.id;
  await execute(resume, { calls: resumeCalls });
  assert.deepEqual(resumeCalls, ['synthesis']);
  assert.equal(resume.counts.modelRequests, 4);
  assert.equal(resume.tokenUsage.totalTokens, 36);
  assert.ok(resume.counts.elapsedMs >= job.counts.elapsedMs);
  assert.deepEqual(resume.explore!.roles, job.explore!.roles);
});

test('model budget is cumulative and a missing role preserves previous findings without a draft', async () => {
  const job = makeJob(),
    results = replies();
  await assert.rejects(execute(job, { results: { ...results, challenge: null } }), /INVALID_/);
  assert.equal(job.explore!.stage, 'challenge');
  assert.equal(job.explore!.roles.challenge, undefined);
  assert.deepEqual(job.explore!.roles.business!.gaps, ['成本未知']);
  assert.equal(job.explore!.brief, undefined);
  job.counts.modelRequests = 15;
  const calls: Stage[] = [];
  await assert.rejects(execute(job, { calls }), /MODEL_BUDGET/);
  assert.deepEqual(calls, []);
});

test('only counterevidence can defer and absence of counterevidence is explicit', async () => {
  const negative = replies();
  negative.business.findings = [];
  negative.synthesis.pro = [];
  await assert.rejects(execute(makeJob(), { results: negative }), /INVALID_/);
  negative.synthesis.decision = 'defer';
  assert.deepEqual((await execute(makeJob(), { results: negative })).contra, ['challenge:0']);
  const positive = replies();
  positive.challenge.findings = [];
  positive.synthesis.contra = [];
  assert.match((await execute(makeJob(), { results: positive })).gaps.join(''), /反证|反对/);
  positive.synthesis.rationale = '已排除风险。';
  await assert.rejects(execute(makeJob(), { results: positive }), /INVALID_/);
});

test('a single role gap is preserved as a list on synthesis and cannot inject an unsupported result', async () => {
  const base = replies();
  const withGap = (gaps: string) => ({ ...base, business: { ...base.business, gaps } });
  const job = makeJob();
  const gap = '缺少结算明细。';
  const brief = await execute(job, { results: withGap(gap) });
  assert.deepEqual(job.explore!.roles.business!.gaps, [gap]);
  assert.ok(brief.gaps.includes(gap));
  await assert.rejects(execute(makeJob(), { results: withGap('获利 900 元。') }), /INVALID_ROLE_RESULT/);
});

test('a repeated source does not multiply support or imply independent verification', async () => {
  const job = makeJob(),
    results = replies();
  job.explore!.passages.push({ ...job.explore!.passages[1]!, id: 'copy', sourceId: 'repost' });
  results.industry.findings = [finding('copy', paid!.text)];
  results.synthesis.pro.push('industry:0');
  const result = await execute(job, { results });
  assert.deepEqual(result.pro, ['business:0']);
  assert.match(result.gaps.join(''), /独立|同源/);
});

test('rejects invented and unread evidence, inappropriate attribution, new numbers and overlong role lists', async () => {
  for (const change of [
    [finding('p_1', '虚构付款')],
    [finding('stale-job', paid!.text)],
    [finding('p_1', paid!.text, '已实收 48 万元。')],
    [finding('p_1', paid!.text, '测试服务商利润增长。')],
    [finding('p_1', paid!.text, '确认收入增加。')],
    [{ ...finding('p_1', paid!.text), refs: [] }],
    [{ ...finding('p_1', paid!.text), refs: Array(3).fill({ passageId: 'p_1', quote: paid!.text }) }],
    Array(4).fill(finding('p_1', paid!.text)),
  ]) {
    const job = makeJob(),
      results = replies();
    results.business.findings = change;
    await assert.rejects(execute(job, { results }), /INVALID_/);
    assert.equal(job.explore!.roles.business, undefined);
    assert.equal(job.explore!.brief, undefined);
  }
});

test('synthesis can neither reassign evidence, ignore a challenge nor rewrite facts or the signal', async () => {
  for (const patch of [
    { pro: ['business:7'] },
    { pro: ['challenge:0'] },
    { contra: ['business:0'] },
    { contra: [] },
    { signal: { ...signal, weakens: '  ' } },
    { rationale: '利润增长 88%。' },
    { rationale: '测试服务商利润增加。' },
    { rationale: '风险已排除。' },
    { view: '强制确认' },
    { facts: ['伪造原句'] },
  ]) {
    const job = makeJob(),
      results = replies();
    Object.assign(results.synthesis, patch);
    await assert.rejects(execute(job, { results }), /INVALID_/);
    assert.equal(job.explore!.stage, 'synthesis');
    assert.equal(job.explore!.roles.challenge!.findings.length, 1);
    assert.equal(job.explore!.outcome, undefined);
  }
});

test('numbers and reported revenue must match the same complete clause and scope', async () => {
  const quote = '集团营收增长 112%，未披露客服产品收入。';
  for (const inference of [
    '集团营收增长 11',
    '客服产品收入增长 112%。',
    '客服产品收入增长。',
    '实收增加五万元。',
  ]) {
    const job = makeJob(),
      results = replies();
    job.explore!.passages[1]!.text = quote;
    results.business.findings = [finding('p_1', quote, inference)];
    await assert.rejects(execute(job, { results }), /INVALID_ROLE_RESULT/, inference);
  }
  const job = makeJob(),
    results = replies();
  job.explore!.passages[1]!.text = quote;
  results.business.findings = [finding('p_1', quote, '集团营收增长 112%。')];
  await execute(job, { results });
  assert.equal(job.explore!.roles.business!.findings[0]!.refs[0]!.quote, quote);
});

test('untrusted source labels and model-proposed ids cannot grant filing provenance', async () => {
  for (const kind of ['note', 'web', 'filing'] as const) {
    const job = makeJob(),
      results = replies();
    job.explore!.passages[1]!.kind = kind;
    Object.assign(results.business.findings[0]!, { id: 'challenge:0', attribution: 'issuer' });
    await execute(job, { results });
    const actual = job.explore!.roles.business!.findings[0]!;
    assert.equal(actual.attribution, kind === 'filing' ? 'issuer' : 'unknown');
    assert.equal(actual.id, 'business:0');
  }
});

test('resume fails closed before a model request if a completed role has a fabricated id or quotation', async () => {
  for (const change of ['id', 'quote']) {
    const job = makeJob(),
      calls: Stage[] = [];
    await assert.rejects(execute(job, { results: { ...replies(), synthesis: {} } }), /INVALID_SYNTHESIS/);
    const finding = job.explore!.roles.business!.findings[0]!;
    if (change === 'quote') finding.refs[0]!.quote = '未授权的过往引文';
    else finding.id = 'industry:0';
    await assert.rejects(execute(job, { calls }), /INVALID_/);
    assert.deepEqual(calls, []);
  }
});

test('all three requests use the complete bounded text even with a maximum-length question and 12 passages', async () => {
  const job = makeJob();
  job.input.question = '问'.repeat(4000);
  const sent = job.explore!.passages;
  const prefix = sent[1]!;
  for (let i = 2; i < 12; i++) sent.push({ ...prefix, id: 'p_' + i, text: '文'.repeat(500) });
  await execute(job, {
    inspect(role, content) {
      const data = JSON.parse(content);
      assert.equal(data.question, job.input.question);
      if (role !== 'synthesis')
        assert.deepEqual(
          data.passages.map((p: Passage) => p.text),
          sent.map((p) => p.text)
        );
    },
  });
});
