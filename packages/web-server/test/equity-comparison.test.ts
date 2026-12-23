import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createEquityService } from '../src/equity-service.js';
import { EquityStore } from '../src/equity-store.js';

test('equity comparison reads pinned local profile only, validates inputs and never updates data', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'equity-comparison-'));
  const seed = new EquityStore(dir);
  seed.setPool(['ABC', 'BCD', 'CDE', 'DEF', 'EFG']);
  const profile = (value: number) => seed.evidence('stocks', 'fmp:profile', {
    status: 200, provider: 'fmp', endpoint: 'profile', symbol: 'ABC', fetchedAt: new Date().toISOString(),
    body: [{ symbol: 'ABC', marketCap: value, cik: '0000000123', currency: 'USD', country: 'US', description: 'not-for-ui' }],
  });
  const pinned = await profile(1234);
  const snapshot = {
    security: { symbol: 'ABC', name: 'ABC', cik: '0000000123', exchange: 'NYSE', currency: 'USD', country: 'US', kind: 'common-stock' as const, industry: 'Software' },
    financials: { annual: [], quarterly: [], warnings: [] }, metrics: {}, sourceRefs: [pinned], warnings: [], filings: [], fetchedAt: new Date().toISOString(),
  };
  const id = await seed.saveCompany(snapshot);
  await seed.saveCompany({ ...snapshot, security: { ...snapshot.security, symbol: 'BCD' } });
  seed.setProfileRef('ABC', await profile(5678));
  seed.close();
  let calls = 0;
  const service = createEquityService({
    directory: dir,
    config: () => ({ outputDirectory: dir, timeoutMs: 100, maxRetries: 0, fmpKey: '', secUserAgent: '', dailyLimit: 200 }),
    request: async () => { calls++; throw Error('Unexpected model call'); },
    fetch: async () => { calls++; throw Error('Unexpected provider call'); },
  });
  try {
    const read = (query: string) => service.route('GET', '/comparison', {}, new URLSearchParams(query));
    const base = 'symbol=ABC&frequency=quarterly';
    const result = (await read(base + '&peer=BCD&peer=CDE&assumedCap=900')).value as any;
    assert.equal(result.columns[0].snapshotId, id);
    assert.equal(result.columns.length, 3);
    assert.equal(result.valuation.cap.value, 1234);
    assert.equal(result.valuation.assumption, 900);
    assert.equal(result.valuation.ps.value, null);
    assert.doesNotMatch(JSON.stringify(result), /not-for-ui/);
    assert.equal(((await read(base)).value as any).valuation.assumption, undefined);
    assert.equal(((await read('symbol=BCD&frequency=annual')).value as any).valuation.cap, undefined);
    for (const suffix of ['&peer=BCD&peer=CDE&peer=DEF&peer=EFG', '&peer=XXX', '&peer=BCD&peer=BCD',
      '&symbol=BCD', '&peer=ABC', '&assumedCap=0', '&assumedCap=NaN', '&assumedCap=1e6', '&foo=1']) {
      await assert.rejects(read(base + suffix), { status: 400 });
    }
    assert.equal(calls, 0);
  } finally {
    await service.close();
    await rm(dir, { recursive: true, force: true });
  }
});
