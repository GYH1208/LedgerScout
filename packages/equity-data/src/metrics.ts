import { MARKET_SYMBOLS, type Filing, type FinancialPoint, type Financials, type MarketSnapshot, type Metrics, type PriceBar, type PriceSeries, type Security } from './types.js';
import { isFiscalYear, specialIndustry, validDate } from './financials.js';

const DAY = 86_400_000;
const horizons = [1, 5, 21, 63] as const;
const monetary = ['revenue', 'netIncome', 'operatingCashFlow', 'capex', 'cash', 'assets', 'liabilities', 'dilutedEps'] as const;
const period = (p: FinancialPoint) => `${p.start ? `${p.start}/` : ''}${p.end}`;
const length = (p: FinancialPoint) => p.start ? (Date.parse(p.end) - Date.parse(p.start)) / DAY + 1 : 0;
const concept = (p: FinancialPoint) => p.derivedFrom?.[0]?.split('|')[0];
const coherent = (a:FinancialPoint,b:FinancialPoint) => a.unit === b.unit && a.start === b.start && a.end === b.end;
const round = (n:number) => Math.round(n * 1e10) / 1e10;

function cleanBars(series: PriceSeries): PriceBar[] {
  const dates = new Map<string, PriceBar>();
  const conflicts = new Set<string>();
  for (const bar of series.bars) {
    if (!validDate(bar.date) || !Number.isFinite(bar.close) || bar.close <= 0) continue;
    if (dates.has(bar.date) && dates.get(bar.date)!.close !== bar.close) conflicts.add(bar.date);
    dates.set(bar.date,bar);
  }
  return [...dates.values()].filter(bar => !conflicts.has(bar.date)).sort((a,b)=>a.date.localeCompare(b.date));
}

export function commonStockSessions(series:PriceSeries[],benchmark?:PriceSeries):string[]{
  const calendars=series.map(prices=>new Set(cleanBars(prices).map(bar=>bar.date)));
  const dates=[...new Set(calendars.flatMap(days=>[...days]))].sort();
  const end=dates.filter(date=>calendars.every(days=>days.has(date))).at(-1);
  if(!end)return [];
  const benchmarkDates=benchmark?.symbol==='SPY'?cleanBars(benchmark).map(bar=>bar.date):[];
  return [...new Set([...dates,...benchmarkDates])].filter(date=>date<=end).sort();
}

export function derivePriceReturns(prices:PriceSeries|undefined,sourceRefs:string[],sessions?:string[]):Metrics{
  const bars=prices?cleanBars(prices):[];
  const byDate=new Map(bars.map(bar=>[bar.date,bar]));
  const last=sessions?byDate.get(sessions.at(-1)??''):bars.at(-1);
  const result:Metrics={};
  for(const horizon of horizons){
    const first=sessions?byDate.get(sessions.at(-1-horizon)??''):bars.at(-1-horizon);
    const valid=prices?.adjustment==='split-adjusted'&&first&&last;
    result[`return${horizon}d`]={
      value:valid?round((last.close/first.close-1)*100):null,unit:'percent',
      definition:`${horizon}-trading-session split-adjusted price return; excludes dividends.`,
      period:valid?`${first.date}/${last.date}`:last?.date??'unavailable',
      sourceRefs:prices?[...new Set([...sourceRefs,prices.source])]:[...sourceRefs],
      ...(!valid?{reason:'Verified split-adjusted closes for the required trading sessions are unavailable.'}:{}),
    };
  }
  return {...result,priceReturn21:{...result.return21d!}};
}

function trailingQuarterSum(quarters:FinancialPoint[], metric:string, end:string|undefined): {value:number; points:FinancialPoint[]} | undefined {
  const points = quarters.filter(p=>p.metric===metric).sort((a,b)=>b.end.localeCompare(a.end)).slice(0,4).reverse();
  if (points.length!==4 || points[3]!.end!==end) return undefined;
  for (const [index,p] of points.entries()) {
    if (p.unit!=='USD' || concept(p)!==concept(points[0]!) || (metric==='capex' && p.value<0)) return undefined;
    if (index && Date.parse(p.start!) - Date.parse(points[index-1]!.end)! !== DAY) return undefined;
  }
  const duration = (Date.parse(points[3]!.end) - Date.parse(points[0]!.start!))/DAY + 1;
  if (duration<350 || duration>380) return undefined;
  return {value:points.reduce((sum,p)=>sum+p.value,0),points};
}

export const MAX_QUARTER_AGE_DAYS = 155;

export function deriveMetrics(security:Security,financials:Financials,prices?:PriceSeries,sourceRefs:string[]=[],
  {asOf,filedThrough=asOf,filings=[]}:{asOf?:string;filedThrough?:string;filings?:Filing[]}={}):Metrics {
  const result:Metrics = {};
  const ref = (points:FinancialPoint[]) => [...new Set([...sourceRefs,...points.flatMap(p=>p.derivedFrom ?? [`sec:${p.accession}`])])];
  const set = (key:string,value:number|null,unit:string,definition:string,reportPeriod:string,points:FinancialPoint[]=[],reason?:string) => {
    result[key] = {value:value!==null && Number.isFinite(value)?value:null,unit,definition,period:reportPeriod,sourceRefs:ref(points),...(reason?{reason}: {})};
  };
  // A time-of-acquisition and a statement's reporting period are independent.
  // Use one company-wide cutoff, even when a particular tag disappeared.
  const eligible = (p:FinancialPoint) => validDate(p.end) && validDate(p.filed) && p.filed>=p.end
    && (!filedThrough || p.filed<=filedThrough) && Number.isFinite(p.value);
  const quarterly = financials.quarterly.filter(eligible);
  const ends = [
    ...quarterly.map(p=>p.end),
    ...financials.annual.filter(p=>eligible(p) && (!p.start || isFiscalYear(p))).map(p=>p.end),
    ...filings.filter(f=>/^10-[KQ](\/A)?$/.test(f.form) && validDate(f.reportDate)
      && validDate(f.filed) && f.filed>=f.reportDate && (!filedThrough || f.filed<=filedThrough)).map(f=>f.reportDate!),
  ];
  const end = ends.sort().at(-1);
  const stale = end && asOf && (Date.parse(asOf)-Date.parse(end))/DAY>MAX_QUARTER_AGE_DAYS;
  const current = stale ? undefined : end;
  const staleReason = stale ? `最近报告期 ${end} 已超过 ${MAX_QUARTER_AGE_DAYS} 天。` : undefined;
  const instants = new Set(['cash','assets','liabilities']);
  const quarters = quarterly.filter(p=>instants.has(p.metric) ? !p.start : validDate(p.start) && length(p)>=70 && length(p)<=110);
  const latest = (metric:string) => {
    const choices=quarters.filter(p=>p.metric===metric && p.end===current);
    return choices.length===1 && choices[0]!.unit===(metric==='dilutedEps'?'USD/shares':'USD')
      && (metric!=='capex' || choices[0]!.value>=0) ? choices[0] : undefined;
  };
  for (const metric of monetary) {
    const p = latest(metric);
    const instant=instants.has(metric);
    const definition=instant ? `Balance at the latest reporting date: ${metric}.` : `Latest single fiscal quarter: ${metric}.`;
    const prior=quarters.filter(q=>q.metric===metric && end && q.end<end).sort((a,b)=>b.end.localeCompare(a.end))[0];
    const gap=staleReason ?? `缺少${end??'最近报告期'}的可核验${instant?'期末余额':'单季数据'}。${prior?'已排除旧值（'+prior.end+'）。':''}`;
    set(metric,p?.value ?? null,p?.unit ?? (metric==='dilutedEps'?'USD/shares':'USD'),definition,p?period(p):'unavailable',p?[p]:[],p?undefined:gap);
  }
  const exclusion = financials.industryExclusion ?? specialIndustry(security.industry);
  const unsupported = security.kind !== 'common-stock' || security.currency !== 'USD' || security.country !== 'US';
  const ratioReason = exclusion ? `General-company ratios excluded for ${exclusion} reporting.` : unsupported ? 'Only USD US common stocks support these financial comparisons.' : staleReason;
  const revenue=latest('revenue'), net=latest('netIncome'), ocf=latest('operatingCashFlow'), capex=latest('capex');
  const marginOk = revenue && net && coherent(revenue,net) && revenue.unit===security.currency && revenue.value>0;
  set('netMargin',!ratioReason&&marginOk?round(net.value/revenue.value*100):null,'percent','Net income / revenue × 100 for the same period and currency.',revenue?period(revenue):'unavailable',[revenue,net].filter((p):p is FinancialPoint=>!!p),ratioReason ?? (!marginOk?'Matching-period positive revenue and net income unavailable.':undefined));
  const freeOk=ocf&&capex&&coherent(ocf,capex)&&ocf.unit===security.currency&&capex.value>=0;
  set('freeCashFlow',!ratioReason&&freeOk?ocf.value-capex.value:null,'USD','Free cash flow = operating cash flow minus cash capital expenditures (payments to acquire property, plant and equipment).',ocf?period(ocf):'unavailable',[ocf,capex].filter((p):p is FinancialPoint=>!!p),ratioReason ?? (!freeOk?'Matching-period cash flow and nonnegative capital expenditures unavailable.':undefined));
  const prior = revenue?.start ? quarters.filter(p=>p.metric==='revenue' && p.start && p.end<revenue.end && p.unit===revenue.unit && concept(p)===concept(revenue)
    && Math.abs(length(p)-length(revenue))<=7 && Math.abs((Date.parse(revenue.end)-Date.parse(p.end))/DAY-365)<=8)
    .sort((a,b)=>b.end.localeCompare(a.end))[0] : undefined;
  const growthOk=revenue&&prior&&prior.value>0&&revenue.unit===security.currency;
  set('revenueGrowthYoY',!ratioReason&&growthOk?round((revenue.value/prior.value-1)*100):null,'percent','Revenue change from a comparable prior-year period of the same currency, concept and fiscal length.',revenue?period(revenue):'unavailable',[revenue,prior].filter((p):p is FinancialPoint=>!!p),ratioReason ?? (!growthOk?'Comparable prior-year positive revenue unavailable.':undefined));
  result.revenueGrowth = {...result.revenueGrowthYoY!};
  for (const metric of ['revenue','netIncome','operatingCashFlow','capex']) {
    const ttm = trailingQuarterSum(quarters,metric,current);
    set(`${metric}Ttm`,!ratioReason&&ttm?ttm.value:null,'USD',`Sum of four continuous single-quarter ${metric} facts with consistent units and concept.`,ttm?`${ttm.points[0]!.start}/${ttm.points[3]!.end}`:'unavailable',ttm?.points,ratioReason ?? (!ttm?'Four continuous coherent quarters unavailable.':undefined));
  }
  const ttmOcf=trailingQuarterSum(quarters,'operatingCashFlow',current),ttmCapex=trailingQuarterSum(quarters,'capex',current);
  const ttmFreeOk=ttmOcf&&ttmCapex&&ttmOcf.points.every((p,i)=>coherent(p,ttmCapex.points[i]!)&&ttmCapex.points[i]!.value>=0);
  set('freeCashFlowTtm',!ratioReason&&ttmFreeOk?ttmOcf.value-ttmCapex.value:null,'USD','TTM operating cash flow minus TTM capital expenditures on matching quarters.',ttmFreeOk?`${ttmOcf.points[0]!.start}/${ttmOcf.points[3]!.end}`:'unavailable',[...(ttmOcf?.points??[]),...(ttmCapex?.points??[])],ratioReason ?? (!ttmFreeOk?'Matching four-quarter cash flows unavailable.':undefined));
  // Company Facts EPS alone does not establish compatibility with the current price after splits.
  const bars=prices&&prices.symbol===security.symbol?cleanBars(prices):[];
  const last=bars.at(-1);
  const eps=latest('dilutedEps');
  set('pe',null,'multiple','Price / diluted EPS, requiring a verified compatible split/share basis and positive earnings.',`price:${last?.date??'unavailable'}; report:${eps?period(eps):'unavailable'}`,eps?[eps]:[],ratioReason ?? (eps&&eps.value<=0?'P/E unavailable for nonpositive earnings.':'Compatible diluted EPS share/split basis has not been verified.'));
  return {...result,...derivePriceReturns(prices?.symbol===security.symbol?prices:undefined,sourceRefs)};
}

export function buildMarketSnapshot(series:PriceSeries[]):MarketSnapshot {
  const warnings=['ETF proxies: SPY/QQQ and S&P 500 sector ETF samples. Returns are price returns, exclude dividends, and are not total returns.'];
  const bySymbol=new Map<string,{series:PriceSeries;bars:PriceBar[]}>();
  for(const item of series) {
    if (!(MARKET_SYMBOLS as readonly string[]).includes(item.symbol)) continue;
    const previous=bySymbol.get(item.symbol);
    if(!previous||item.fetchedAt>previous.series.fetchedAt) bySymbol.set(item.symbol,{series:item,bars:cleanBars(item)});
  }
  const available=[...bySymbol.values()].filter(v=>v.bars.length);
  const commonDates=available.length?available[0]!.bars.map(b=>b.date).filter(date=>available.every(v=>v.bars.some(b=>b.date===date))).sort():[];
  const commonDate=commonDates.at(-1)??null;
  // SPY supplies the trading-session calendar. An absent peer observation cannot lengthen a return horizon.
  const calendar=(bySymbol.get('SPY')?.bars??available[0]?.bars??[]).map(b=>b.date).filter(date=>commonDate!==null&&date<=commonDate);
  if(!commonDate)warnings.push('No common comparable trading date available.');
  const rows=MARKET_SYMBOLS.map(symbol=>{
    const item=bySymbol.get(symbol),last=item?.bars.find(b=>b.date===commonDate);
    const returns:Record<string,number|null>={},relativeToSpy:Record<string,number|null>={};
    for(const horizon of horizons) {
      const firstDate=calendar.at(-1-horizon),first=item?.bars.find(b=>b.date===firstDate);
      returns[`${horizon}d`]=item?.series.adjustment==='split-adjusted'&&last&&first?round((last.close/first.close-1)*100):null;
      relativeToSpy[`${horizon}d`]=null;
    }
    const reason=!item||!item.bars.length?'Price history missing.':!commonDate?'No common trading date.':item.series.adjustment!=='split-adjusted'?'Verified split adjustment unavailable; returns not compared.':undefined;
    return {symbol,label:`${symbol} ETF proxy${symbol==='SPY'||symbol==='QQQ'?'':' (S&P 500 sector sample)'}`,asOf:last?.date??null,price:last?.close??null,returns,relativeToSpy,...(reason?{reason}: {})};
  });
  const spy=rows.find(row=>row.symbol==='SPY');
  for(const row of rows)for(const horizon of horizons){const key=`${horizon}d`,own=row.returns[key],benchmark=spy?.returns[key];row.relativeToSpy[key]=own!=null&&benchmark!=null?round(own-benchmark):null;}
  const fetchedAt=[...bySymbol.values()].map(v=>v.series.fetchedAt).filter(date=>Number.isFinite(Date.parse(date))).sort().at(-1)??'';
  if(available.length<MARKET_SYMBOLS.length)warnings.push(`Price coverage ${available.length}/${MARKET_SYMBOLS.length} ETF proxies.`);
  return {fetchedAt,commonDate,rows,coverage:rows.filter(r=>r.price!==null).length,total:MARKET_SYMBOLS.length,warnings};
}
