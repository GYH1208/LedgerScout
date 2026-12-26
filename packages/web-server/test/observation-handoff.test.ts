import test from 'node:test';
import assert from 'node:assert/strict';
import { frame, observationServer } from './observation-support.js';
import { DiscoveryStore } from '../src/discovery-store.js';
import { EquityStore } from '../src/equity-store.js';
import { buildDocument } from '../../equity-data/src/documents.js';
const symbol = 'MSFT',
  cik = '0000789019',
  quote = 'AI customers paid additional fees for testing.';
test('ticker in pasted text is inert, cached verified company can prefill only with cited filing, cache replaced blocks', async (t) => {
  let calls = 0;
  const s = await observationServer(
    t,
    async (r) => {
      calls++;
      const { role, passages } = JSON.parse(r.messages[1]!.content);
      if (role === 'synthesis') {
        const { suggestedQueries, ...brief } = frame;
        return {
          content: JSON.stringify({ ...brief, decision: 'investigate', pro: ['business:0'], contra: [] }),
        };
      }
      const p = passages.find((p: any) => p.text.includes(quote));
      return {
        content: JSON.stringify({
          hypothesis: '核实收费',
          gaps: [],
          findings:
            role === 'business'
              ? [{ inference: '可能发生额外付费', attribution: 'issuer', refs: [{ passageId: p.id, quote }] }]
              : [],
        }),
      };
    },
    async (dir) => {
      const store = new DiscoveryStore(dir),
        equity = new EquityStore(dir);
      try {
        store.setUniverse([{ symbol, cik, themes: ['workflow'], verification: 'verified', sources: [] }], 0);
        await equity.saveCompany({
          security: {
            symbol,
            cik,
            name: symbol,
            currency: 'USD',
            country: 'US',
            exchange: 'NASDAQ',
            kind: 'common-stock',
          },
          financials: { annual: [], quarterly: [], warnings: [] },
          metrics: {},
          filings: [],
          sourceRefs: [],
          fetchedAt: new Date().toISOString(),
          warnings: [],
        });
        await store.saveDocument(
          buildDocument({
            id: 'd_paid',
            symbol,
            cik,
            sourceKind: 'sec',
            url: 'https://www.sec.gov/Archives/edgar/data/789019/proof.htm',
            html: '<h1>Business</h1><p>' + quote + ' Reporting limitations remain. '.repeat(15) + '</p>',
          })
        );
      } finally {
        store.close();
        equity.close();
      }
    }
  );
  const p = await s.create('AI testing fees'),
    input = { mode: 'verify', expectedVersion: 0 };
  const pasted = await s.run(p, { ...input, notes: [{ title: symbol, text: quote }] });
  assert.deepEqual(pasted.candidates, []);
  await s.send(p + '/prefill', { jobId: pasted.id, symbol }, 422);
  const job = await s.run(p, { ...input, symbols: [symbol] });
  assert.deepEqual(job.candidates, [symbol], JSON.stringify(job));
  const before = calls;
  const result = await s.send(p + '/prefill', { jobId: job.id, symbol }, 200);
  assert.equal(result.discoveryContext, undefined);
  assert.equal(result.symbol, symbol);
  assert.ok(result.question.includes('AI testing fees'));
  assert.equal(calls, before);
  const u = (await s.get('/state')).universe;
  await s.send('/universe', { members: [], expectedVersion: u.version }, 200);
  await s.send(p + '/prefill', { jobId: job.id, symbol }, 422);
  assert.equal(calls, before);
});
