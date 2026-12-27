import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EquityStore } from '../src/equity-store.js';
import { readEquityComparison } from '../src/equity-comparison.js';
import { canReuseCompany } from '../src/equity-profile.js';
import { createEquityService } from '../src/equity-service.js';
import type { CompanySnapshot } from '../../equity-data/src/types.js';

const symbol='AAA', cik='0000000001', fetchedAt='2026-12-27T10:00:00.000Z';
const endpoint='api/xbrl/companyfacts/CIK'+cik+'.json';
const rows = [
  ['2025-01-01','2025-09-30',290,'2025-10-30','first','Q3'],
  ['2025-01-01','2025-09-30',290,'2026-10-30','repeat','Q3'],
  ['2025-01-01','2025-12-31',400,'2026-02-06','annual','FY'],
  ['2026-01-01','2026-03-31',95,'2026-04-30','q1','Q1'],
  ['2026-04-01','2026-06-30',105,'2026-07-31','q2','Q2'],
  ['2026-07-01','2026-09-30',120,'2026-10-30','q3','Q3'],
  ['2025-10-01','2026-09-30',430,'2026-10-30','q3','Q3'],
].map(([start,end,val,filed,accn,fp])=>({start,end,val,filed,accn,fp,form:fp==='FY'?'10-K':'10-Q'}));
const facts={cik:1,facts:{'us-gaap':{Revenues:{units:{USD:rows}}}}};

async function legacy(store:EquityStore, mode='valid') {
  const ref=await store.evidence('stocks','sec:'+endpoint,{
    provider:'sec',endpoint,symbol:mode==='wrongTicker'?'BBB':symbol,status:200,fetchedAt,
    body:mode==='wrongIssuer'?{...facts,cik:2}:facts,
  });
  if(mode==='wrongHash')ref.hash='f'.repeat(64);
  if(mode==='changedBytes')await writeFile(join(store.base,'equity','evidence',ref.id+'.json'),'{}');
  const snapshot:CompanySnapshot={
    security:{symbol,name:symbol,cik,country:'US',currency:'USD',exchange:'NASDAQ',kind:'common-stock',industry:'Software'},
    financials:{annual:[],quarterly:[],warnings:[]},sourceRefs:[ref],filings:[],fetchedAt,warnings:[],
    metrics:{revenue:{value:999,unit:'USD',period:'2025-10-01/2026-09-30',definition:'old',sourceRefs:[ref.id]}},
  };
  return {snapshot,id:await store.saveCompany(snapshot)};
}

test('comparison rebuilds the current financial cache offline once without rewriting historical evidence or its age',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse(fetchedAt)});
  const dir=await mkdtemp(join(tmpdir(),'equity-financial-cache-'));
  const store=new EquityStore(dir);
  try{
    const original=await legacy(store);
    t.mock.timers.tick(48*3600_000);
    const [q,fy]=await Promise.all(['quarterly','annual'].map(f=>readEquityComparison(store,symbol,[],f as 'quarterly'|'annual')));
    const id=store.companyRef(symbol)!;
    assert.notEqual(id,original.id);
    assert.equal(q!.columns[0]!.snapshotId,id);
    assert.equal(fy!.columns[0]!.snapshotId,id);
    assert.equal(q!.historical,'2026-12-27');
    assert.equal(fy!.history[0]?.metrics.revenue.value,400);
    assert.equal(q!.history[3]?.metrics.revenue.value,110);
    const current=(await store.company(symbol))!;
    assert.equal(current.fetchedAt,fetchedAt);
    assert.equal((await store.readEvidence(id)).fetchedAt,fetchedAt);
    assert.equal(await canReuseCompany(store,current),false);
    assert.equal(current.metrics.revenue?.value,120);
    assert.equal(current.metrics.revenueTtm?.value,430);
    assert.deepEqual(current.sourceRefs,original.snapshot.sourceRefs);
    assert.equal((await store.readEvidence(original.id)).data.metrics.revenue.value,999);
    assert.equal(store.companyRef(symbol),id);
  }finally{store.close();await rm(dir,{recursive:true,force:true});}
});

for(const mode of ['wrongHash','wrongTicker','wrongIssuer','changedBytes']){
  test('an unverified legacy SEC receipt cannot authorize re-use or publish old financial metrics: '+mode,async t=>{
    t.mock.timers.enable({apis:['Date'],now:Date.parse(fetchedAt)});
    const dir=await mkdtemp(join(tmpdir(),'equity-financial-proof-'));
    const store=new EquityStore(dir);
    try{
      const original=await legacy(store,mode);
      const c=(await store.company(symbol))!;
      assert.equal(c.metrics.revenue?.value,null);
      assert.equal(await canReuseCompany(store,c),false);
      assert.ok(c.financials.warnings.length);
      assert.equal((await store.readEvidence(original.id)).data.metrics.revenue.value,999);
    }finally{store.close();await rm(dir,{recursive:true,force:true});}
  });
}

test('screen returns the exact locally rebuilt snapshot id and does not call providers',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse(fetchedAt)});
  const dir=await mkdtemp(join(tmpdir(),'equity-financial-screen-'));
  const seed=new EquityStore(dir);
  const before=await legacy(seed);seed.setPool([symbol]);seed.close();
  let calls=0;
  const service=createEquityService({directory:dir,secrets:()=>[],fetch:async()=>{calls++;throw Error('Unexpected provider request');},
    config:()=>({outputDirectory:dir,timeoutMs:500,maxRetries:0,fmpKey:'',secUserAgent:'',dailyLimit:10})});
  try{
    const r=(await service.route('POST','/screen',{filters:[{field:'revenueTtm',op:'gt',value:420}]},new URLSearchParams())).value as any;
    assert.equal(r.matches.length,1);
    assert.notEqual(r.matches[0].snapshotId,before.id);
    const after=new EquityStore(dir);
    try{
      const proof=await after.readEvidence(r.matches[0].snapshotId);
      assert.equal(proof.data.metrics.revenueTtm.value,430);
      assert.equal(proof.data.metrics.revenue.value,120);
      assert.equal(r.matches[0].metrics.revenue.value,120);
      assert.equal(calls,0);
    }finally{after.close();}
  }finally{await service.close();await rm(dir,{recursive:true,force:true});}
});

test('an explicit batch pins its shared SEC directory and respects the latest filing when facts lag',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse(fetchedAt)});
  const dir=await mkdtemp(join(tmpdir(),'equity-financial-batch-'));
  const service=createEquityService({
    directory:dir,secrets:()=>[],request:async()=>{throw Error('Unexpected model request');},
    config:()=>({outputDirectory:dir,timeoutMs:5000,maxRetries:0,fmpKey:'offline-test',secUserAgent:'offline@example.org',dailyLimit:10}),
    fetch:async url=>{
      const u=new URL(String(url));
      const s=u.searchParams.get('symbol') || (u.pathname.includes('0000000001')?'AAA':'BBB');
      const id=s==='AAA'?1:2;
      if(u.pathname.endsWith('/profile'))return Response.json([{symbol:s,companyName:s,cik:id,currency:'USD',country:'US',exchange:'NASDAQ',industry:'Software',isEtf:false,isFund:false,isAdr:false,isActivelyTrading:true}]);
      if(u.pathname.includes('company_tickers'))return Response.json({fields:['cik','ticker','exchange'],data:[[1,'AAA','NASDAQ'],[2,'BBB','NASDAQ']]});
      if(u.pathname.includes('/submissions/'))return Response.json({cik:id,tickers:[s],exchanges:['NASDAQ'],filings:{recent:{accessionNumber:['0000000001-26-000001'],form:['10-Q'],reportDate:['2026-11-30'],filingDate:['2026-12-20'],primaryDocument:['latest.htm']}}});
      if(u.pathname.includes('/companyfacts/'))return Response.json({...facts,cik:id});
      if(u.pathname.includes('/light'))return Response.json([{symbol:s,date:'2026-12-24',price:100}]);
      throw Error('Unexpected URL');
    },
  });
  try{
    await service.route('POST','/pool',{symbols:['AAA','BBB']},new URLSearchParams());
    await service.route('POST','/refresh',{kind:'stocks',symbols:['AAA','BBB']},new URLSearchParams());
    await service.wait();
    const data=(await service.route('GET','/state',{},new URLSearchParams('view=summary'))).value as {companies:CompanySnapshot[]};
    assert.equal(data.companies.length,2);
    const tickerRefs=data.companies.map(s=>s.sourceRefs.find(ref=>ref.source==='sec:tickers')?.id);
    assert.ok(tickerRefs[0] && tickerRefs[0]===tickerRefs[1]);
    for(const c of data.companies){
      assert.equal(c.metrics.revenue?.value,null);
      assert.equal(c.metrics.revenueTtm?.value,null);
      assert.equal(c.financials.annual[0]?.value,400);
    }
  }finally{await service.close();await rm(dir,{recursive:true,force:true});}
});

test('legacy normalized facts without the referenced SEC file cannot refresh the financial clock',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse(fetchedAt)});
  const dir=await mkdtemp(join(tmpdir(),'equity-financial-missing-'));
  const store=new EquityStore(dir);
  try{
    const {snapshot}=await legacy(store);
    snapshot.sourceRefs=[];
    snapshot.financials.quarterly=[{metric:'revenue',value:999,unit:'USD',start:'2026-07-01',end:'2026-09-30',filed:'2026-10-30',accession:'q3',form:'10-Q',
      derivedFrom:['us-gaap:Revenues|q3|2026-07-01/2026-09-30|USD']}];
    const previous=await store.saveCompany(snapshot);
    const current=await store.company(symbol);
    assert.equal(current?.metrics.revenue?.value,null);
    assert.equal(await canReuseCompany(store,current!),false);
    assert.equal((await store.readEvidence(previous)).data.metrics.revenue.value,999);
  }finally{store.close();await rm(dir,{recursive:true,force:true});}
});
