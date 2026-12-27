import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeFinancials } from '../src/financials.js';
import { deriveMetrics } from '../src/metrics.js';
import { screenCompanies } from '../src/screening.js';
import { compareEquity } from '../src/comparison.js';
import type { CompanySnapshot, Filing, Financials, Security } from '../src/types.js';

const security: Security = { symbol:'ACME', name:'Acme', exchange:'NASDAQ', cik:'0000000001',
  currency:'USD', country:'US', kind:'common-stock', industry:'Software' };
const now = '2026-12-27T12:00:00Z';
const fact = (start:string|undefined, end:string, val:number, filed:string, accn:string, fp:string) =>
  ({ start, end, val, filed, accn, fp, form:fp==='FY'?'10-K':'10-Q' });
const fy = fact('2025-01-01','2025-12-31',400,'2026-02-06','fy','FY');
const ytd = fact('2025-01-01','2025-09-30',290,'2025-10-31','first','Q3');
const repeat = {...ytd, filed:'2026-10-30', accn:'repeat'};
const quarters = [
  fact('2026-01-01','2026-03-31',95,'2026-04-30','q1','Q1'),
  fact('2026-04-01','2026-06-30',105,'2026-07-31','q2','Q2'),
  fact('2026-07-01','2026-09-30',120,'2026-10-30','q3','Q3'),
];
const raw = (rows:Record<string,unknown[]>)=>({facts:{'us-gaap':Object.fromEntries(
  Object.entries(rows).map(([tag,v])=>[tag,{units:{USD:v}}]))}});
const make = (financials:Financials, filings:Filing[]=[]):CompanySnapshot => ({
  security, financials, filings, sourceRefs:[], warnings:[], fetchedAt:now, metrics:deriveMetrics(security,financials),
});

test('an unchanged re-disclosure keeps the prior eligible YTD proof for Q4 and trailing revenue',()=>{
  const f=normalizeFinancials(raw({Revenues:[fy,ytd,repeat,...quarters]}));
  const q4=f.quarterly.find(p=>p.end===fy.end);
  assert.equal(q4?.value,110);
  assert.deepEqual(q4?.derivedFrom,[
    'us-gaap:Revenues|fy|2025-01-01/2025-12-31|USD',
    'us-gaap:Revenues|first|2025-01-01/2025-09-30|USD',
  ]);
  assert.equal(deriveMetrics(security,f).revenueTtm?.value,430);
});

test('do not infer Q4 using a changed, ambiguous, missing or future-only baseline',()=>{
  for (const baseline of [[ytd,{...repeat,val:300}], [ytd,{...ytd,val:300},repeat],[repeat],[]]) {
    const f=normalizeFinancials(raw({Revenues:[fy,...baseline,...quarters]}));
    assert.equal(f.quarterly.some(p=>p.end===fy.end),false);
    assert.equal(deriveMetrics(security,f).revenueTtm?.value,null);
  }
});

test('10-Q trailing periods cannot overwrite fiscal years, create FY balance anchors or infer quarters',()=>{
  const rolled=quarters.map((p,i)=>({...p,start:['2025-04-01','2025-07-01','2025-10-01'][i],val:450+i}));
  const f=normalizeFinancials(raw({Revenues:[fy,...rolled,{...fy,form:'10-Q',fp:'Q1',filed:'2026-04-30',val:900}],
    Assets:[{...quarters[2],start:undefined,val:500},{...fy,start:undefined,val:350}]}));
  assert.deepEqual(f.annual.map(p=>[p.metric,p.end,p.value]),[['assets',fy.end,350],['revenue',fy.end,400]]);
  assert.equal(f.quarterly.some(p=>p.metric==='revenue'),false);
  assert.equal(compareEquity({symbol:'ACME',snapshot:make(f)},[],'annual',now).columns[0]?.end,fy.end);
});

test('same-day FY and derived Q4 use single-quarter revenue, margin and cash flow by default',()=>{
  const f=normalizeFinancials(raw({Revenues:[fy,ytd],NetIncomeLoss:[{...fy,val:70},{...ytd,val:48}],
    NetCashProvidedByUsedInOperatingActivities:[{...fy,val:160},{...ytd,val:100}],
    PaymentsToAcquirePropertyPlantAndEquipment:[{...fy,val:50},{...ytd,val:30}]}));
  const m=deriveMetrics(security,f);
  assert.equal(m.revenue?.value,110);
  assert.equal(m.revenue?.period,'2025-10-01/2025-12-31');
  assert.equal(m.netMargin?.value,20);
  assert.equal(m.freeCashFlow?.value,40);
  assert.equal(deriveMetrics(security,normalizeFinancials(raw({Revenues:[fy]}))).revenue?.value,null);
});

test('missing current capex, balance or quarter cannot fall back to old points or four older quarters',()=>{
  const past=[fact('2016-04-01','2016-06-30',15,'2016-07-31','a','Q2'),
    fact('2016-07-01','2016-09-30',16,'2016-10-30','b','Q3'),
    fact('2016-10-01','2016-12-31',17,'2017-02-01','c','FY'),
    fact('2017-01-01','2017-03-31',18,'2017-04-30','d','Q1')];
  const f=normalizeFinancials(raw({Revenues:quarters,PaymentsToAcquirePropertyPlantAndEquipment:past,
    PaymentsToAcquireProductiveAssets:quarters,Liabilities:[{...past[3],start:undefined}]}));
  const m=deriveMetrics(security,f);
  for (const k of ['capex','capexTtm','liabilities']){
    assert.equal(m[k]?.value,null);
    assert.ok(m[k]?.reason);
    assert.notEqual(m[k]?.period,'2016-04-01/2017-03-31');
  }
  const annualOnly=normalizeFinancials(raw({Revenues:[...past,fy]}));
  assert.equal(deriveMetrics(security,annualOnly).revenue?.value,null);
});

test('a new snapshot cannot make a stale quarter or a superseded period screenable',()=>{
  const old=make(normalizeFinancials(raw({Revenues:[fy,ytd]})));
  const late=make(normalizeFinancials(raw({Revenues:quarters})),[
    {accession:'late',form:'10-Q',filed:'2026-12-21',reportDate:'2026-11-30',primaryDocument:'x.htm',url:''}]);
  const bad=make(normalizeFinancials(raw({Revenues:[{...quarters[2],filed:'2027-01-03'}]})));
  for (const c of [old,late,bad]){
    const match=screenCompanies([c],[{field:'revenue',op:'gt',value:0}],{now});
    assert.equal(match.missing,1);
    assert.equal(match.matches.length,0);
    assert.ok(match.excluded[0]?.reason);
  }
});

test('screening recomputes current quarterly values and all five trailing metrics from verified periods',()=>{
  const series=[fy,ytd,repeat,...quarters];
  const scale=(n:number)=>series.map(p=>({...p,val:p.val*n}));
  const c=make(normalizeFinancials(raw({Revenues:series,NetIncomeLoss:scale(2),NetCashProvidedByUsedInOperatingActivities:scale(4),PaymentsToAcquirePropertyPlantAndEquipment:scale(3)})));
  c.metrics.revenue!.value=400;
  c.metrics.revenue!.period='2025-01-01/2025-12-31';
  assert.equal(screenCompanies([c],[{field:'revenue',op:'gt',value:200}],{now}).matches.length,0);
  const r=screenCompanies([c],[],{now,sortBy:'revenueTtm'}).matches[0];
  for (const [field,value] of Object.entries({revenueTtm:430,netIncomeTtm:860,operatingCashFlowTtm:1720,capexTtm:1290,freeCashFlowTtm:430})) {
    assert.equal(r?.metrics[field]?.value,value);
    assert.equal(screenCompanies([c],[{field,op:'gte',value}],{now}).matches.length,1);
    assert.equal(screenCompanies([c],[{field,op:'gt',value}],{now}).matches.length,0);
  }
  assert.equal(r?.metrics.revenue?.value,120);
});

test('screening rejects metrics-only legacy annual values and old closes in a newly fetched stock cache',()=>{
  const c=make({annual:[],quarterly:[],warnings:[]});
  c.metrics.revenue={value:450,unit:'USD',definition:'legacy',period:'2025-01-01/2025-12-31',sourceRefs:[]};
  c.prices={symbol:'ACME',adjustment:'split-adjusted',source:'twelve-data:stock_time_series:adjust=splits',
    fetchedAt:now,bars:[{date:'2026-11-23',close:10},{date:'2026-11-24',close:20}]};
  for (const field of ['revenue','return1d']) {
    const result=screenCompanies([c],[],{now,sortBy:field});
    assert.equal(result.missing,1);
    assert.equal(result.matches.length,0);
  }
});

test('a legacy annual view must reject rolling 10-Q contexts without hiding a 10-K',()=>{
  const f=normalizeFinancials(raw({Revenues:[fy]}));
  f.annual.unshift({...f.annual[0]!,start:'2025-10-01',end:'2026-09-30',value:450,form:'10-Q',filed:'2026-10-30',fiscalPeriod:'Q3'});
  const report=compareEquity({symbol:'ACME',snapshot:make(f)},[],'annual',now);
  assert.equal(report.columns[0]?.end,'2025-12-31');
  assert.equal(report.columns[0]?.metrics?.revenue.value,400);
});

test('a screen cannot use a statement filed after the cached snapshot even across NY midnight',()=>{
  const cached=make(normalizeFinancials(raw({Revenues:[{...quarters[2],filed:'2026-12-27'}]})));
  cached.fetchedAt='2026-12-27T03:00:00Z';
  const result=screenCompanies([cached],[],{now,sortBy:'revenue'});
  assert.equal(result.missing,1);
  assert.equal(result.matches.length,0);
});

test('when an explicit single quarter conflicts on its publication day a YTD difference cannot hide the conflict',()=>{
  const q4={...fy,start:'2025-10-01',val:115};
  const f=normalizeFinancials(raw({Revenues:[fy,ytd,q4,{...q4,val:120}]}));
  assert.equal(f.quarterly.some(p=>p.end===fy.end),false);
  assert.ok(f.warnings.length);
});
