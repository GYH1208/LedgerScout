import type { CompanySnapshot } from '../../../equity-data/src/types.js';
import { auditAnswer } from '../../src/equity-answer.js';
import { runEquityResearch } from '../../src/equity-runtime.js';
import type { EquityJob } from '../../src/equity-store.js';

const symbol = 'ACME';
const fetchedAt = '2026-02-12T00:00:00Z';
const snapshot: CompanySnapshot = {
  security: {
    symbol,
    name: 'Test issuer',
    cik: '0000000001',
    exchange: 'NASDAQ',
    currency: 'USD',
    country: 'US',
    kind: 'common-stock',
  },
  financials: { annual: [], quarterly: [], warnings: [] },
  metrics: {},
  sourceRefs: [],
  filings: [],
  warnings: [],
  fetchedAt,
};
export async function replayFiling(
  first: string[],
  second: string[],
  options: { text: string; question: string; truncated?: boolean },
) {
  const queryId = 'q_filing';
  const job: EquityJob = {
    id: 'j_test',
    sessionId: 's_test',
    runId: 'r_test',
    researchDomain: 'us-equity',
    symbol,
    question: '复用已保存的 q_filing，' + options.question,
    createdAt: fetchedAt,
    status: 'loading',
    counts: { modelRequests: 0, toolCalls: 0, dataHttpRequests: 0, elapsedMs: 0 },
    tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, unknownRequests: 0 },
    queries: [{ queryId, symbol, source: 'SEC disclosure', fetchedAt, data: {} }],
  };
  let sent = 0;
  let initial = '';
  const result = await runEquityResearch({
    job,
    snapshot,
    peers: [],
    saveCheckpoint: async () => {},
    readSavedDisclosure: async () => ({ queryId, source: 'SEC disclosure', text: options.text }),
    request: async ({ messages }) => {
      const lines = ++sent === 1 ? first : second;
      const content = JSON.stringify({ claims: lines.map((text) => ({ text, sourceRefs: [queryId] })) });
      if (sent === 1) initial = auditAnswer(content, messages, job).analysis;
      return {
        content,
        truncated: sent === 2 && options.truncated,
      };
    },
  });
  return { result, initial };
}
