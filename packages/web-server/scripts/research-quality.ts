// Fixed synthetic transcripts through the production runtimes. No credentials,
// history, or provider clients. These checks measure local answer processing.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { verify, initial, current, signal, question } from '../test/fixtures/continuity.js';
import { replayFiling } from '../test/fixtures/filing.js';

type Figures = Record<string, boolean>;
type Task = {
  id: string;
  requests: number;
  facts?: Figures;
  first?: Figures;
  contradiction?: boolean;
  wrongSignal?: boolean;
};

export function qualityReport(results: Task[]) {
  const totals = {
    tasks: results.length,
    requests: 0,
    requiredFigures: 0,
    missingFigures: 0,
    contradictions: 0,
    wrongSignals: 0,
    retries: 0,
    ineffectiveRetries: 0,
  };
  const tasks = results.map(({ id, requests, facts = {}, first, contradiction, wrongSignal }) => {
    const required = Object.keys(facts);
    const missing = required.filter((key) => !facts[key]);
    // Only the filing run has a correction step. Specialist calls are not retries.
    const retried = first !== undefined && requests > 1;
    const ineffective =
      retried && (!required.some((key) => facts[key] && !first[key]) || missing.some((key) => first[key]));
    totals.requests += requests;
    totals.requiredFigures += required.length;
    totals.missingFigures += missing.length;
    totals.contradictions += Number(!!contradiction);
    totals.wrongSignals += Number(!!wrongSignal);
    totals.retries += Number(retried);
    totals.ineffectiveRetries += Number(ineffective);
    return { id, requests, missing, contradiction, wrongSignal, retried, ineffective };
  });
  return { totals, tasks };
}

export async function replayResearch() {
  const results: Task[] = [];
  for (const strategy of ['single', 'roles'] as const) {
    const previous = await verify(initial, { strategy });
    const prior = previous.explore!.brief!.signal;
    results.push({
      id: strategy + '/baseline',
      requests: previous.counts.modelRequests,
      wrongSignal: !/增加|上升/.test(prior.supports) || !/减少|下降/.test(prior.weakens),
    });
    for (const conflict of [false, true]) {
      const job = await verify(current + (conflict ? '甲团队二季度没有实际付款。' : ''), {
        strategy,
        previous,
        second: conflict ? 'contra' : undefined,
        reply: { decision: conflict ? 'investigate' : 'defer' },
      });
      const { brief, comparison } = job.explore!;
      const rising = comparison?.direction === 'supports';
      results.push({
        id: strategy + (conflict ? '/conflict' : '/increase'),
        requests: job.counts.modelRequests,
        contradiction:
          rising !== (brief!.decision === 'investigate') || rising !== /金额增加/.test(brief!.rationale),
        wrongSignal:
          comparison?.direction !== (conflict ? 'insufficient' : 'supports') ||
          brief!.signal.supports !== prior.supports ||
          brief!.signal.weakens !== prior.weakens,
      });
    }
    const threshold = {
      ...signal,
      basis: '季度实付增幅门槛',
      supports: '季度增幅达到约定门槛',
      weakens: '季度增幅未达到约定门槛',
    };
    const base = await verify(initial, {
      strategy,
      question: question.replace('实际付款有没有增加', '实际付款是否至少增加一成'),
      reply: { signal: threshold },
    });
    const next = await verify(current.replace('100', '81'), { strategy, previous: base });
    results.push({
      id: strategy + '/threshold',
      requests: base.counts.modelRequests + next.counts.modelRequests,
      wrongSignal:
        base.explore!.brief!.signal.supports !== threshold.supports ||
        next.explore!.comparison?.direction === 'supports',
    });
    const cost = await verify(
      '本季分拣新增实收 84 万元，对应新增推理费用 53 万元、新增人工复核费用 38 万元。' +
        '以上三项覆盖同一批客户，账款均已结清且没有退款。',
      { strategy, question: '本季新增实收能覆盖支出吗？', reply: { decision: 'investigate' } },
    );
    const brief = cost.explore!.brief!;
    results.push({
      id: strategy + '/cost',
      requests: cost.counts.modelRequests,
      facts: { balance: brief.calculation?.expression === '84 万元 − 53 万元 − 38 万元 = −7 万元' },
      wrongSignal: !/差额为负/.test(brief.signal.supports),
    });
  }

  const revenue = '本年营收为200百万美元。';
  const profit = '本年净利润为50百万美元。';
  const figures = (text: string) => ({ revenue: text.includes(revenue), netIncome: text.includes(profit) });
  for (const correct of [true, false]) {
    const { result, initial: draft } = await replayFiling(
      [revenue, correct ? profit : '本年净利润为555百万美元。'],
      [profit],
      {
        question: '本年营收和净利润各是多少？',
        text: 'CONSOLIDATED STATEMENTS OF INCOME\n(in millions)\n2025\n2024\nRevenues\n200\n160\nNet income\n50\n30',
      },
    );
    assert.ok(result.answer?.analysis && !result.error);
    assert.equal(result.counts.dataHttpRequests, 0);
    results.push({
      id: correct ? 'filing/complete' : 'filing/correction',
      requests: result.counts.modelRequests,
      facts: figures(result.answer.analysis),
      first: figures(draft),
    });
  }
  return results;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = qualityReport(await replayResearch());
  console.log(JSON.stringify(report, null, 2));
  const { missingFigures, contradictions, wrongSignals, ineffectiveRetries } = report.totals;
  if (missingFigures + contradictions + wrongSignals + ineffectiveRetries) process.exitCode = 1;
}
