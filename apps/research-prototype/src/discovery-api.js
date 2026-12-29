import { screenFields } from './equity-api.js';

export const DISCOVERY_METRICS = Object.fromEntries([
  'revenue', 'netIncome', 'revenueGrowth', 'netMargin', 'operatingCashFlow', 'freeCashFlow',
  'revenueTtm', 'netIncomeTtm', 'operatingCashFlowTtm', 'freeCashFlowTtm', 'pe',
].map(field => [field, screenFields[field].label]));
DISCOVERY_METRICS.priceReturn21 = '21日价格涨跌幅';

export function parseDiscoverySymbols(input, maximum = 30) {
  const symbols = [...new Set(String(input).trim().toUpperCase().split(/[\s,，;；]+/).filter(Boolean))];
  if (symbols.some(symbol => !/^[A-Z][A-Z0-9]{0,9}(?:[.-][A-Z0-9]{1,2})?$/.test(symbol))) throw Error('请输入有效股票代码。');
  if (symbols.length > maximum) throw Error(`本次最多支持 ${maximum} 家公司。`);
  return symbols;
}
export function selectedDiscoverySymbols(symbols, maximum) {
  const selected = parseDiscoverySymbols(symbols.join(' '), maximum);
  if (!selected.length) throw Error(`请明确选择 1 至 ${maximum} 家公司。`);
  return selected;
}
export function universePayload(expectedVersion, members) {
  parseDiscoverySymbols(members.map(m => m.symbol).join(' '));
  if (members.length > 30) throw Error('发现目录最多 30 家公司。');
  return { expectedVersion, members: members.map(member => ({symbol:member.symbol, ...(member.name ? {name:member.name} : {}), themes:[...member.themes], sources:member.sources.map(source => ({id:source.id, kind:source.kind, url:source.url, allowedHosts:[new URL(source.url).hostname], pathPrefix:source.pathPrefix, maxPages:source.kind === 'index' ? Number(source.maxPages || 1) : 1}))})) };
}
export function draftThesis(job, opportunity) {
  return {title:opportunity.title, statement:opportunity.mechanism, theme:opportunity.theme, symbols:[...new Set(opportunity.candidates.map(c => c.symbol))], sourceJobId:job.id, opportunityId:opportunity.id,
    support:opportunity.support.flatMap(c => c.citations), opposing:opportunity.opposing.flatMap(c => c.citations), gaps:[...new Set([...(job.gaps??[]),...opportunity.gaps])],
    conditions:opportunity.checks.map((description,i) => ({id:`check-${i+1}`,kind:'manual',description})), invalidation:opportunity.invalidation, nextCheck:opportunity.nextCheck, horizonMonths:24};
}
export function thesisPayload(input, confirmed, expectedVersion) {
  if (!confirmed) throw Error('请明确确认研究观点及检查条件。');
  if (!input.title.trim() || !input.statement.trim() || ![12,24].includes(input.horizonMonths)) throw Error('请填写观点标题、判断和观察区间。');
  for (const c of input.conditions) if (c.kind === 'metric' && (!Object.hasOwn(DISCOVERY_METRICS,c.field) || !['gt','gte','lt','lte'].includes(c.op) || !Number.isFinite(c.value) || !c.period?.trim())) throw Error('可计算条件需要已支持指标、比较符、数值与准确期间。');
  return {input,expectedVersion};
}
export function citationDocumentId(chunkId) {
  return typeof chunkId === 'string' ? chunkId.match(/^(.+):c\d+$/)?.[1] ?? null : null;
}
export const isDiscoveryRunning = state => Boolean(state?.busy || state?.activeJob?.status === 'loading');

export function quoteLocation(text, { quote, offset }) {
  if (!quote) return -1;
  if (offset === undefined) return text.indexOf(quote);
  return Number.isSafeInteger(offset) && offset >= 0 && text.slice(offset, offset + quote.length) === quote
    ? offset : -1;
}

export function noteBytes(notes) {
  const encoder = new TextEncoder();
  return notes.reduce((total, note) => total + (note.text.trim() ? encoder.encode(note.text).length : 0), 0);
}

export function observationRun({
  mode, expectedVersion, strategy = 'single', baseline, notes = [], symbols = [], webGranted = false, provider, query = '',
}) {
  const body = { mode, expectedVersion };
  if (mode === 'frame') return body;
  if (mode !== 'verify') throw Error('请选择拆解或验证。');
  if (!['single', 'roles'].includes(strategy)) throw Error('请选择验证方式。');
  body.strategy = strategy;
  if (expectedVersion > 0 && baseline)
    body.baseline = { passageId: baseline.passageId, quote: baseline.quote };

  const materials = notes.map(({ title, text }, index) => ({
    title: title.trim() || `材料 ${index + 1}`, text,
  })).filter(note => note.text.trim());
  if (materials.length > 2) throw Error('本轮最多可粘贴 2 份材料。');
  if (noteBytes(materials) > 16000)
    throw Error('两份材料合计最多 16000 字节，请精简后再验证。');
  if (materials.some(m => m.text.trim().replace(/\r\n?/g, '\n').split(/\n[\t ]*\n+/).length > 64))
    throw Error('每份材料最多 64 段，请精简后再验证。');
  if (materials.length) body.notes = materials;
  if (symbols.length) body.symbols = selectedDiscoverySymbols(symbols, 3);
  if (webGranted) {
    const value = query.trim();
    if (!value || value.length > 200 || value.split(/\s+/).length > 75 || /(?:[a-z]+:\/\/|www\.)/i.test(value))
      throw Error('请填写独立关键词，最多 200 个字符、75 个词。');
    if (!['wiki', 'brave'].includes(provider)) throw Error('请选择检索服务。');
    body.web = { provider, query: value };
  }
  if (!body.notes && !body.symbols && !body.web)
    throw Error('请粘贴材料、选择缓存公司或授权一次检索。');
  return body;
}

export function createDiscoveryApi(fetcher = (...args) => fetch(...args)) {
  async function request(path, body, signal) {
    const response = await fetcher(`/api/equity/discovery/${path}`, {signal, ...(body === undefined ? {} : {method:'POST',headers:{'content-type':'application/json','x-ledgerscout-client':'web'},body:JSON.stringify(body)})});
    let value;try {value=await response.json();} catch {throw Error('发现研究服务尚未连接，无法读取真实资料。');}
    if (!response.ok) throw Error(typeof value?.error === 'string' ? value.error : `本地服务请求失败（${response.status}）`);
    return value;
  }
  const observationPath = id => `observations/${encodeURIComponent(id)}`;
  const state = signal => request('state', undefined, signal);
  async function poll(previous, signal) {
    const progress = await request('state?view=progress', undefined, signal);
    // A second tab may start a new run before we see the first one finish.
    const changed = previous.activeJob && previous.activeJob.id !== progress.activeJob?.id;
    if (changed || !isDiscoveryRunning(progress)) return state(signal);
    return { ...previous, busy: progress.busy, activeJob: progress.activeJob };
  }
  return {
    createObservation: question => request('observations', { question }),
    observations: (before, signal, filter = 'all') => {
      const params = new URLSearchParams();
      if (before != null) params.set('before', before);
      if (filter !== 'all') params.set('filter', filter);
      return request('observations' + (params.size ? '?' + params : ''), undefined, signal);
    },
    observation: (id, signal) => request(observationPath(id), undefined, signal),
    runObservation: (id, body) => request(`${observationPath(id)}/run`, body),
    observationPassage: (id, jobId, passageId, signal) => request(
      `${observationPath(id)}/jobs/${encodeURIComponent(jobId)}/passages/${encodeURIComponent(passageId)}`, undefined, signal,
    ),
    decideObservation: (id, body) => request(`${observationPath(id)}/decisions`, body),
    checkObservation: (id, body) => request(`${observationPath(id)}/checks`, body),
    prefillObservation: (id, jobId, symbol) => request(`${observationPath(id)}/prefill`, { jobId, symbol }),
    state, poll,
    document:(id,query='',offset=0)=>request(`documents/${encodeURIComponent(id)}?query=${encodeURIComponent(query)}&offset=${offset}`),thesis:id=>request(`theses/${encodeURIComponent(id)}`),
    universe:body=>request('universe',body),refresh:body=>request('refresh',body),scan:body=>request('scan',body),handoff:body=>request('handoff',body),saveThesis:body=>request('theses',body),review:body=>request('review',body),proposal:(id,body)=>request(`proposals/${encodeURIComponent(id)}`,body),cancel:jobId=>request('cancel',{jobId}),resume:jobId=>request('resume',{jobId})};
}
export const discoveryApi = createDiscoveryApi();

export function needsSignalEdit(brief, view, signal) {
  return Boolean(brief.signalWarning)
    && view.trim() === (brief.claim ?? brief.focus).trim()
    && ['subject','basis','period','supports','weakens'].every(k => signal[k].trim() === brief.signal[k].trim());
}
