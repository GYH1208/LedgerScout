import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDocument, retrieveChunks } from '../../equity-data/src/documents.js';
import { runEquityResearch } from '../src/equity-runtime.js';
import type { EquityJob } from '../src/equity-store.js';
import type { CompanySnapshot } from '../../equity-data/src/types.js';

const symbol = 'TEST',
  fetchedAt = '2026-12-24T00:00:00Z';
const filings = ['2026', '2025'].map((year, i) => ({
  accession: 'test' + i,
  form: '10-K',
  filed: year + '-02-01',
  primaryDocument: 'report.htm',
  url: 'https://example.org/report.htm',
}));
const snapshot: CompanySnapshot = {
  security: {
    symbol,
    name: 'Test',
    cik: '0000000001',
    exchange: 'NASDAQ',
    currency: 'USD',
    country: 'US',
    kind: 'common-stock',
  },
  financials: {
    annual: [
      {
        metric: 'revenue',
        value: 100,
        unit: 'USD',
        start: '2025-01-01',
        end: '2025-12-31',
        filed: '2026-01-31',
        accession: 'test0',
        form: '10-K',
      },
    ],
    quarterly: [],
    warnings: [],
  },
  metrics: {},
  filings,
  sourceRefs: [],
  fetchedAt,
  warnings: [],
  prices: {
    symbol,
    bars: [{ date: '2026-12-23', close: 100 }],
    adjustment: 'split-adjusted',
    source: 'fake',
    fetchedAt,
  },
};
function job(): EquityJob {
  return {
    id: 'j_test',
    sessionId: 's_equity',
    runId: 'r_equity',
    researchDomain: 'us-equity',
    symbol,
    question: '竞争风险',
    createdAt: fetchedAt,
    status: 'loading',
    counts: { modelRequests: 0, toolCalls: 0, dataHttpRequests: 0, elapsedMs: 0 },
    tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, unknownRequests: 0 },
    queries: [
      { queryId: 'q_snapshot', symbol, source: 'company_snapshot', fetchedAt, data: {} },
      ...filings.map((f) => ({
        queryId: 'q_' + f.accession,
        symbol,
        source: 'SEC disclosure',
        fetchedAt,
        data: { accession: f.accession },
      })),
    ],
  };
}
const base = { snapshot, peers: [], saveCheckpoint: async () => {} };
test('reading a saved passage never sends the full indexed document to the model', async () => {
  let observed = '';
  const r = await runEquityResearch({
    ...base,
    job: job(),
    readSavedDisclosure: async (queryId) => ({
      queryId,
      source: 'SEC disclosure',
      text: 'checked passage',
      document: document('test0'),
    }),
    request: async (req) => {
      const result = req.messages.find((m) => m.role === 'tool');
      if (!result)
        return {
          content: '',
          toolCalls: [{ id: 'one', name: 'read_saved_disclosure', arguments: { queryId: 'q_test0' } }],
        };
      observed = result.content;
      return {
        content: JSON.stringify({
          claims: [
            { text: 'verified', sourceRefs: ['q_test0'] },
            { text: 'unread', sourceRefs: ['q_test1'] },
          ],
        }),
      };
    },
  });
  assert.match(observed, /checked passage/);
  assert.doesNotMatch(observed, /intro|document/);
  assert.match(r.answer!.analysis, /verified/);
  assert.doesNotMatch(r.answer!.analysis, /unread/);
  assert.equal(r.status, 'partial');
});
test('a comparison cannot claim both periods based on a single citation', async () => {
  const r = await runEquityResearch({
    ...base,
    job: job(),
    readDisclosure: async (f) => ({
      text: 'intro',
      document: document(f.accession),
      queryId: 'q_' + f.accession,
    }),
    request: async (req) =>
      req.messages.some((m) => m.role === 'tool')
        ? { content: JSON.stringify({ claims: [{ text: '竞争加剧', sourceRefs: ['q_test0'] }] }) }
        : {
            content: '',
            toolCalls: [
              {
                name: 'compare_filings',
                id: 'two',
                arguments: { accession: 'test0', otherAccession: 'test1', query: '竞争风险' },
              },
            ],
          },
  });
  assert.equal(r.status, 'partial');
  assert.match(r.answer!.dataGaps.join(''), /双方|两期/);
});
const document = (id: string) =>
  buildDocument({
    id,
    symbol,
    cik: snapshot.security.cik,
    sourceKind: 'sec',
    url: filings[0]!.url,
    html:
      '<p>' +
      'intro '.repeat(1300) +
      '</p><h2>Item 1A. Risk Factors</h2><p>Competition ' +
      id +
      ' increased. ' +
      'Product costs rose. '.repeat(6) +
      '</p>',
  });
test('Chinese topic retrieves relevant English disclosure beyond the opening', () => {
  assert.match(
    retrieveChunks(document('d1'), '公司面临哪些竞争风险', { limit: 1 }).chunks[0]!.text,
    /Competition/,
  );
});
test('a listed but unread disclosure cannot support a completed answer', async () => {
  const r = await runEquityResearch({
    ...base,
    job: job(),
    request: async () => ({ content: JSON.stringify({ analysis: '风险 [q_test0]', sourceRefs: ['q_test0'] }) }),
  });
  assert.equal(r.answer?.analysis, '');
  assert.equal(r.status, 'partial');
});
for (const [name, args] of [
  ['search_filing', { accession: 'test0', query: '竞争风险' }],
  ['read_filing_section', { accession: 'test0', section: 'risk' }],
  ['compare_filings', { accession: 'test0', otherAccession: 'test1', query: '竞争风险' }],
] as const) {
  test(name + ' supplies citable passages from authorized filings', async () => {
    let observed = '';
    const r = await runEquityResearch({
      ...base,
      job: job(),
      readDisclosure: async (f) => ({
        text: 'intro',
        document: document(f.accession),
        queryId: 'q_' + f.accession,
      }),
      request: async (req) => {
        const tool = req.messages.find((m) => m.role === 'tool');
        if (!tool) return { content: '', toolCalls: [{ name, id: 'c1', arguments: args }] };
        observed = tool.content;
        const refs = name === 'compare_filings' ? ['q_test0', 'q_test1'] : ['q_test0'];
        return { content: JSON.stringify({ claims: [{ text: '竞争风险', sourceRefs: refs }] }) };
      },
    });
    assert.match(observed, /Competition test0/);
    if (name === 'compare_filings') assert.match(observed, /Competition test1/);
    assert.match(r.answer!.analysis, /q_test0/);
  });
}
