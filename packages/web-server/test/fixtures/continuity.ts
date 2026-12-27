import assert from 'node:assert/strict';
import type { DiscoveryJob } from '../../../equity-data/src/discovery-types.js';
import type { Signal } from '../../../equity-data/src/observation-types.js';
import { newDiscoveryJob } from '../../src/discovery-runtime.js';
import { runObservation } from '../../src/observation-runtime.js';

const question = '在合同和席位不变的条件下，甲团队的季度实际付款有没有增加？应该如何复核？';
const initial = '甲团队本合同席位不变，一季度实际付款80元。';
const current = '甲团队本合同席位不变，二季度实际付款100元。';
const signal: Signal = {
  subject: '甲团队',
  basis: '同一合同和席位下的季度实际付款',
  period: '下季度',
  supports: '实际付款环比上升',
  weakens: '实际付款环比下降',
  ifMissing: '待核实',
};
const draft = {
  decision: 'defer',
  focus: '暂缓比较，先核实账单。',
  claim: '我怀疑本季同口径实付没有增加。',
  rationale: '已有实付记录，还需核对原件。',
  alternative: '付款可能只因临时需求。',
  signal,
  gaps: ['还需原件。'],
};

type Options = {
  previous?: DiscoveryJob;
  strategy?: 'single' | 'roles';
  question?: string;
  reply?: Partial<typeof draft>;
  priorSignal?: Signal;
  second?: 'contra' | 'pro';
};

async function verify(text: string, options: Options = {}) {
  const { previous, strategy = 'single', second } = options;
  const expectedVersion = previous ? previous.input.explore!.expectedVersion + 1 : 0;
  const observationId = 'obs_continuity';
  const baseline = previous?.explore!.roles.business!.findings[0]!.refs[0];
  const job = newDiscoveryJob('explore', {
    question: options.question ?? previous?.input.question ?? question,
    members: [],
    companies: [],
    universeVersion: 0,
    explore: {
      mode: 'verify',
      strategy,
      observationId,
      expectedVersion,
      priorJobId: previous?.id,
      baseline,
      notes: [{ title: '回单', text }],
    },
  });
  const forbidden = async () => {
    throw Error('offline');
  };
  const finding = (sentence: number) => ({
    attribution: 'customer',
    inference: '需要核对原始记录。',
    refs: [{ passageId: 'p_1', sentence }],
  });
  const pro = second === 'pro' ? [finding(1), finding(2)] : [finding(1)];
  const contra = second === 'contra' ? [finding(2)] : [];
  const reply = { ...draft, ...options.reply };
  await runObservation({
    job,
    previous,
    prior: previous && {
      observationId,
      jobId: previous.id,
      version: expectedVersion,
      view: previous.explore!.brief!.claim!,
      signal: options.priorSignal ?? previous.explore!.brief!.signal,
      nextCheck: '2099-06-30',
      horizonMonths: 12,
      confirmedAt: '2026-12-27',
      gaps: [],
    },
    signal: new AbortController().signal,
    save: () => {},
    secrets: [],
    documents: async () => [],
    reader: { search: forbidden, read: forbidden },
    request: async ({ messages }) => {
      assert.doesNotMatch(messages[1]!.content, /私有附言/);
      const { role } = JSON.parse(messages[1]!.content);
      const content =
        role === 'single'
          ? { ...reply, pro, contra }
          : role === 'synthesis'
            ? { ...reply, pro: pro.map((_, i) => 'business:' + i), contra: contra.map((_, i) => 'challenge:' + i) }
            : {
                hypothesis: '核对原件。',
                findings: role === 'business' ? pro : role === 'challenge' ? contra : [],
                gaps: [],
              };
      return { content: JSON.stringify(content) };
    },
  });
  assert.equal(job.explore?.outcome, 'draft', job.error ?? text);
  assert.equal(job.counts.modelRequests, strategy === 'single' ? 1 : 4);
  assert.equal(job.counts.dataHttpRequests, 0);
  return job;
}

export { verify, question, initial, current, signal };
