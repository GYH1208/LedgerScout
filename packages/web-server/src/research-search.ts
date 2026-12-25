import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { workspaceRoot } from '@ledgerscout/agent-runtime';
import { raceSignal, redact } from '@ledgerscout/chain-data';

export type SearchOptions = { key?: () => string; fetch?: typeof fetch };
export class SearchError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
export function searchKey() {
  if (process.env.BRAVE_SEARCH_API_KEY !== undefined) return process.env.BRAVE_SEARCH_API_KEY.trim();
  try { return parseEnv(readFileSync(join(workspaceRoot, '.env'), 'utf8')).BRAVE_SEARCH_API_KEY?.trim() ?? ''; }
  catch { return ''; }
}

function plain(value: unknown) {
  return typeof value === 'string'
    ? value.replace(/<[^>]*>/g, '').replaceAll('&quot;', '"').replaceAll('&#39;', "'")
      .replaceAll('&amp;', '&').replace(/\s+/g, ' ').trim() : '';
}

export async function boundedJson(response: Response, signal: AbortSignal) {
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(()=>{});
    if (response.status === 429) throw new SearchError(429, '搜索额度用尽或请求过快，请稍后再试');
    if ([401,403].includes(response.status)) throw new SearchError(502, '搜索服务拒绝了请求，请检查访问权限');
    throw new SearchError(502, '搜索服务暂不可用');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const {value,done} = await raceSignal(reader.read(),signal);
      if (done) break;
      if ((bytes += value.byteLength) > 512 * 1024) throw new SearchError(502, '搜索结果过大，请缩小检索范围');
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally { await reader.cancel().catch(()=>{}); }
}

export async function searchSources(body:Record<string,unknown>, options:SearchOptions,
  secrets:string[], cancelled:AbortSignal) {
  const provider = body.provider;
  const query = typeof body.query === 'string' ? body.query.trim() : '';
  if (!['brave','wiki'].includes(String(provider)) || typeof provider!=='string' ||
    !query || query.length>200 || query.split(/\s+/).length>75 || Object.keys(body).some(k=>k!=='query' && k!=='provider'))
    throw new SearchError(400,'请选择搜索来源，关键词限 200 个字符、75 个词');
  const key = (options.key ?? searchKey)();
  const sensitive = [...secrets,key].filter(Boolean);
  if (redact(query,sensitive) !== query) throw new SearchError(400,'关键词中含本地密钥，请移除');
  const signal = AbortSignal.any([cancelled,AbortSignal.timeout(12000)]);
  const wiki = provider === 'wiki';
  if (!wiki && !key) throw new SearchError(503,'请在本地 .env 配置 BRAVE_SEARCH_API_KEY，或选择中文维基百科');
  const url = new URL(wiki ? 'https://zh.wikipedia.org/w/api.php' : 'https://api.search.brave.com/res/v1/llm/context');
  const init:RequestInit = { signal, redirect:'error', headers:{
    Accept:'application/json', 'User-Agent':'LedgerScout/0.1 (https://github.com/GYH1208/LedgerScout)',
  }};
  if (wiki) {
    url.search = new URLSearchParams({action:'query',list:'search',srsearch:query,srlimit:'5',format:'json',utf8:'1'}).toString();
  } else {
    init.method = 'POST';
    init.headers = {...init.headers,'Content-Type':'application/json','X-Subscription-Token':key};
    init.body = JSON.stringify({ q:query, maximum_number_of_urls:5, maximum_number_of_tokens:3072, enable_local:false });
  }
  try {
    const response = await raceSignal((options.fetch ?? fetch)(url,init),signal);
    const data = await boundedJson(response,signal);
    const rows = wiki ? data?.query?.search : data?.grounding?.generic;
    if (!Array.isArray(rows)) throw new SearchError(502,'搜索服务未返回可用结果');
    const results = [];
    const seen = new Set<string>();
    for (const row of rows.slice(0,5)) {
      const title = plain(row?.title);
      const excerpt = plain(wiki ? row?.snippet : Array.isArray(row?.snippets) ? row.snippets.join(' … ') : '');
      const href = wiki && Number.isSafeInteger(row?.pageid) ? 'https://zh.wikipedia.org/?curid='+row.pageid : wiki ? '' : row?.url;
      if (!title || !excerpt || typeof href!=='string' || href.length>600 || !URL.canParse(href)) continue;
      const link = new URL(href);
      if (link.protocol!=='https:' || link.username || link.password || seen.has(link.href) ||
        link.href.length > 600 || redact(link.href,sensitive) !== link.href) continue;
      seen.add(link.href);
      results.push({ title:Array.from(title).slice(0,85).join(''),url:link.href,
        excerpt:Array.from(excerpt).slice(0,900).join('') + (Array.from(excerpt).length > 900 ? '…' : '') });
    }
    return redact({provider, fetchedAt:new Date().toISOString(),results},sensitive);
  } catch (error) {
    if (error instanceof SearchError) throw error;
    if (signal.aborted) throw new SearchError(504,'搜索超时或已取消');
    throw new SearchError(502,'无法连接搜索服务，请检查网络或更换来源');
  }
}
