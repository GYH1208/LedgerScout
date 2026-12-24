import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createEquityService } from '../src/equity-service.js';
import { EquityStore } from '../src/equity-store.js';

for (const mode of ['fresh snapshot', 'expired snapshot', 'research refresh', 'empty profile', 'wrong company', 'incomplete profile']) {
  test(`explicit update replaces expired FMP market cap with a pinned, reusable profile (${mode})`, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'equity-profile-'));
    const seed = new EquityStore(dir);
    const profile = { symbol: 'ABC', companyName: 'ABC', cik: '123', currency: 'USD', country: 'US',
      exchange: 'NYSE', industry: 'Software', isEtf: false, isFund: false, isAdr: false, isActivelyTrading: true };
    seed.setPool(['ABC']);
    const old = new Date(Date.now() - 2 * 86_400_000).toISOString();
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse(old) });
    const ref = await seed.evidence('stocks', 'fmp:profile', {
      provider: 'fmp', endpoint: 'profile', status: 200, symbol: 'ABC', fetchedAt: old,
      body: [{ ...profile, marketCap: 1000 }],
    });
    t.mock.timers.reset();
    seed.setProfileRef('ABC', ref);
    const original = await seed.saveCompany({
      security: { ...profile, cik: '0000000123', name: 'ABC', kind: 'common-stock' },
      financials: { annual: [], quarterly: [], warnings: [] }, metrics: {}, sourceRefs: [ref], warnings: [], filings: [],
      fetchedAt: mode === 'expired snapshot' ? old : new Date().toISOString(),
    });
    seed.close();
    const paths: string[] = [];
    const service = createEquityService({
      directory: dir,
      config: () => ({ outputDirectory: dir, timeoutMs: 5000, maxRetries: 0, fmpKey: 'offline-key',
        secUserAgent: 'LedgerScout tests@offline.invalid', dailyLimit: 200 }),
      request: async () => ({ content: '{}' }),
      fetch: async input => {
        const { pathname } = new URL(String(input));
        paths.push(pathname);
        if (pathname.endsWith('/profile')) {
          if (paths.filter(p => p.endsWith('/profile')).length === 1) {
            if (mode === 'empty profile') return Response.json([]);
            if (mode === 'wrong company') return Response.json([{ ...profile, cik: '456' }]);
            if (mode === 'incomplete profile') return Response.json([{ ...profile, companyName: '' }]);
          }
          return Response.json([{ ...profile, marketCap: 2500 }]);
        }
        if (pathname.endsWith('company_tickers_exchange.json'))
          return Response.json({ fields: ['cik','name','ticker','exchange'], data: [[123,'ABC','ABC','NYSE']] });
        if (pathname.startsWith('/submissions/')) return Response.json({ cik: 123, tickers: ['ABC'], exchanges: ['NYSE'],
          filings: { recent: { accessionNumber: [], form: [], filingDate: [], primaryDocument: [] } } });
        if (pathname.includes('companyfacts')) return Response.json({ cik: 123, facts: { 'us-gaap': {} } });
        if (pathname.endsWith('/light')) return Response.json([{ symbol: 'ABC', date: '2025-01-02', price: 5 }]);
        throw Error('Unexpected request');
      },
    });
    try {
      const compare = async () => (await service.route('GET', '/comparison', {},
        new URLSearchParams('symbol=ABC&frequency=quarterly'))).value as any;
      const refresh = () => service.route('POST', '/refresh', { kind: 'stocks', symbols: ['ABC'] }, new URLSearchParams());
      assert.match((await compare()).valuation.capGap, /24 小时/);
      assert.equal(paths.length, 0);
      const retry = ['empty profile', 'wrong company', 'incomplete profile'].includes(mode);
      if (retry) {
        await refresh();
        await service.wait();
        assert.equal((await compare()).columns[0].snapshotId, original);
      }
      if (mode === 'research refresh')
        await service.route('POST', '/research', { symbol: 'ABC', question: '更新公司资料', refresh: true }, new URLSearchParams());
      else await refresh();
      await service.wait();
      const result = await compare();
      assert.equal(result.valuation.cap.value, 2500);
      assert.equal(result.valuation.capGap, undefined);
      assert.notEqual(result.columns[0].snapshotId, original);
      assert.notEqual(result.valuation.cap.sourceId, ref.id);
      assert.equal(paths.filter(path => path.endsWith('/profile')).length, retry ? 2 : 1);
      const before = paths.length;
      await refresh();
      await service.wait();
      assert.equal(paths.length, before);
    } finally {
      await service.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
}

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
