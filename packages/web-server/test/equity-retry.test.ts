import assert from 'node:assert/strict';
import test from 'node:test';
import type { CompanySnapshot } from '../../equity-data/src/types.js';
import { runEquityResearch } from '../src/equity-runtime.js';
import type { EquityJob } from '../src/equity-store.js';

const symbol = 'ACME';
const fetchedAt = '2026-02-12T00:00:00Z';
const snapshot: CompanySnapshot = {
  security: {
    symbol, name: 'Test issuer', cik: '0000000001', exchange: 'NASDAQ',
    currency: 'USD', country: 'US', kind: 'common-stock',
  },
  financials: { annual: [], quarterly: [], warnings: [] },
  metrics: {}, sourceRefs: [], filings: [], warnings: [], fetchedAt,
};
const report = [
  'Gross margin percentages (dollars in millions)',
  '2025', '2024', 'Gross margin percentage:',
  'Services', '47%', '44%', 'Products', '38%', '35%',
  'Services gross margin percentage increased due to changes in the service mix.',
].join('\n');
const question = '服务毛利率两年各是多少？相差多少个百分点？公司披露的原因是什么？';
const explanation = '公司披露服务毛利率上升主要来自服务组合变化。';
const rephrased = '据公司披露，服务毛利率上升主要由于服务组合变化。';
const comparison = '服务毛利率从44%升至47%，提高3个百分点。';
const unsupported = '服务毛利率为99%。';
const statement =
  'CONSOLIDATED STATEMENTS OF INCOME\n(in millions)\n2025\n2024\nRevenues\n200\n160\nNet income\n50\n30';

async function retry(
  first: string[],
  second: string[],
  options: { text?: string; question?: string; truncated?: boolean } = {},
) {
  const queryId = 'q_filing';
  const job: EquityJob = {
    id: 'j_test', sessionId: 's_test', runId: 'r_test', researchDomain: 'us-equity',
    symbol, question: '复用已保存的 q_filing，' + (options.question ?? question),
    createdAt: fetchedAt, status: 'loading',
    counts: { modelRequests: 0, toolCalls: 0, dataHttpRequests: 0, elapsedMs: 0 },
    tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, unknownRequests: 0 },
    queries: [{ queryId, symbol, source: 'SEC disclosure', fetchedAt, data: {} }],
  };
  let sent = 0;
  const result = await runEquityResearch({
    job, snapshot, peers: [],
    saveCheckpoint: async () => {},
    readSavedDisclosure: async () => ({ queryId, source: 'SEC disclosure', text: options.text ?? report }),
    request: async () => {
      const lines = ++sent === 1 ? first : second;
      return {
        content: JSON.stringify({ claims: lines.map((text) => ({ text, sourceRefs: [queryId] })) }),
        truncated: sent === 2 && options.truncated,
      };
    },
  });
  assert.equal(result.counts.modelRequests, 2);
  assert.equal(result.counts.toolCalls, 1);
  assert.equal(result.counts.dataHttpRequests, 0);
  assert.deepEqual(result.answer?.sourceRefs, [queryId]);
  return result.answer!;
}

test('equal audit gaps prefer an additional verified rate comparison and preserve the attribution', async () => {
  const answer = await retry([explanation, unsupported], [rephrased, comparison, unsupported]);
  assert.match(answer.analysis, /44%.*47%.*3个百分点/);
  assert.match(answer.analysis, /服务组合变化/);
  assert.doesNotMatch(answer.analysis, /99%/);
  assert.ok(answer.dataGaps.some((gap) => /百分比/.test(gap)));
});

test('a requested verified point difference adds information beyond both endpoints', async () => {
  const endpoints = '服务毛利率从44%升至47%。';
  for (const improved of [comparison, endpoints + '相差3个百分点。']) {
    const answer = await retry([endpoints, unsupported], [improved, unsupported]);
    assert.match(answer.analysis, /3个百分点/);
  }
});

test('a verified monetary difference can break a tie between identical endpoint pairs', async () => {
  const endpoints = '净利润从30百万美元升至50百万美元';
  const bad = '净利润为555百万美元。';
  const answer = await retry([endpoints, bad], [endpoints + '，增加20百万美元。', bad], {
    question: '净利润如何变化？列示两年金额及差额。',
    text: statement,
  });
  assert.match(answer.analysis, /增加20百万美元/);
});

test('a second requested statement row adds coverage even when the same amount error remains', async () => {
  const revenue = '营收为200百万美元。';
  const bad = '净利润为555百万美元。';
  const answer = await retry([revenue, bad], [revenue, '净利润为50百万美元。', bad], {
    question: '本年营收和净利润各是多少？',
    text: statement,
  });
  assert.match(answer.analysis, /营收为200百万美元/);
  assert.match(answer.analysis, /净利润为50百万美元/);
  assert.doesNotMatch(answer.analysis, /555/);
});

test('only values for a requested period can break the tie', async () => {
  const current = '第三季度营收为200百万美元。';
  const wrong = '第三季度营收为777百万美元。';
  const cumulative = await retry([current, wrong], [current, '前九个月累计营收为550百万美元。', wrong], {
    question: '第三季度营收是多少？',
    text: [
      'CONSOLIDATED STATEMENTS OF INCOME', '(in millions)', 'Three Months Ended', 'Nine Months Ended',
      'September 30,', '2024', '2025', '2024', '2025', 'Revenues', '120', '200', '370', '550',
    ].join('\n'),
  });
  assert.equal(cumulative.analysis, current + ' [q_filing]');
  const annual = await retry(['损益表列出两年数字。', wrong], ['2024年净利润为30百万美元。', wrong], {
    question: '2024年净利润是多少？',
    text: statement,
  });
  assert.match(annual.analysis, /2024年净利润为30百万美元/);
});

test('repetition, unrelated product rates and rejected figures cannot win the same audit tie', async () => {
  const answer = await retry([explanation, unsupported], [
    rephrased, rephrased, '产品毛利率从35%升至38%，提高3个百分点。', unsupported, '服务毛利率为98%。',
  ]);
  assert.equal(answer.analysis, explanation + ' [q_filing]');
});

test('repeating the same rate at another precision and substituting a citation error do not improve a tie', async () => {
  const current = '服务毛利率为47%。';
  const duplicate = await retry([current, unsupported], [current, '服务毛利率为47.00%。', unsupported]);
  assert.equal(duplicate.analysis, current + ' [q_filing]');
  const foreign = await retry([current, unsupported], [comparison, '其他证据 [q_wrong]。']);
  assert.equal(foreign.analysis, current + ' [q_filing]');
});

test('a comparison cannot displace the requested reason or a verified endpoint', async () => {
  for (const reason of [explanation, '公司称变化主要来自服务组合调整。']) {
    const missingReason = await retry([reason, unsupported], [comparison, unsupported]);
    assert.equal(missingReason.analysis, reason + ' [q_filing]');
  }
  const current = '服务毛利率为47%。';
  const missingRate = await retry([current, unsupported], ['服务毛利率提高3个百分点。', unsupported]);
  assert.equal(missingRate.analysis, current + ' [q_filing]');
  const droppedRate = await retry([current, unsupported], [explanation]);
  assert.equal(droppedRate.analysis, current + ' [q_filing]');
});

test('a newly truncated correction is not an improvement even if it removes the audit gap', async () => {
  const answer = await retry([explanation, unsupported], [rephrased, comparison], { truncated: true });
  assert.equal(answer.analysis, explanation + ' [q_filing]');
  assert.ok(!answer.dataGaps.some((gap) => /模型输出或请求预算/.test(gap)));
});
