import type { RuntimeTool } from '../types.js';
import { validWebOrigin, type WebGrant, type WebHit, type ResearchCheckpoint } from './contracts.js';
import { contentHash, createTextEvidence } from './evidence.js';

export type WebReader = {
  search: (grant: WebGrant, signal: AbortSignal) => Promise<WebHit[]>;
  read: (url: string, signal: AbortSignal) => Promise<{ text: string; fetchedAt: string; truncated: boolean }>;
};
export function validGrant(v: unknown): v is WebGrant {
  if (!v || typeof v !== 'object' || Object.keys(v).length !== 2) return false;
  const { provider, query } = v as WebGrant;
  return (
    (provider === 'brave' || provider === 'wiki') &&
    typeof query === 'string' &&
    !!query.trim() &&
    query.length <= 200 &&
    query.trim().split(/\s+/).length <= 75
  );
}
export function validHits(grant: WebGrant, hits: WebHit[]) {
  return (
    Array.isArray(hits) &&
    hits.length <= 5 &&
    hits.every(
      (hit) =>
        hit &&
        typeof hit.title === 'string' &&
        hit.title.length <= 200 &&
        typeof hit.excerpt === 'string' &&
        hit.excerpt.length <= 2000 &&
        validWebOrigin({ url: hit.url, provider: grant.provider, retrievedAt: '2000-01-01T00:00:00.000Z' }),
    )
  );
}
export function webTools(
  cp: ResearchCheckpoint,
  reader: WebReader,
  reserve: () => Promise<void>,
): RuntimeTool[] {
  const grant = cp.task.web!;
  return [
    {
      name: 'web_search',
      description: '仅搜索本轮用户预先指定的关键词。摘要用来选取页面，不可引用。返回序号从1开始。',
      parameters: { type: 'object', properties: { query:{type:'string',enum:[grant.query]} }, additionalProperties: false },
      execute: async (args, _id, signal) => {
        if(args.query!==undefined&&args.query!==grant.query)throw Error('Unapproved query');
        if (!cp.webHits) {
          await reserve();
          const hits = await reader.search(grant, signal!);
          signal!.throwIfAborted();
          if (!validHits(grant, hits)) throw Error('Invalid web results');
          cp.webHits = hits;
        }
        const matches = cp.webHits.map(({ title, url, excerpt }, i) => ({
          index: i + 1,
          host: new URL(url).hostname,
          title: title.slice(0, 60),
          excerpt: excerpt.slice(0, 90),
        }));
        return { records: [], hasMore: false, nextCursor: null, matches };
      },
    },
    {
      name: 'read_webpage',
      description: '按web_search结果index读取正文，每轮最多3页。返回首段和来源ID，后续可按该ID检索。',
      parameters: {
        type: 'object',
        properties: { index: { type: 'integer', minimum: 1, maximum: 5 } },
        required: ['index'],
        additionalProperties: false,
      },
      execute: async (args, _id, signal) => {
        const hit = cp.webHits?.[Number(args.index) - 1];
        if (!hit || cp.sources.filter((s) => s.pageSnapshot).length >= 3) throw Error('Page unavailable');
        await reserve();
        const page = await reader.read(hit.url, signal!);
        signal!.throwIfAborted();
        const text = page.text.replace(/\s+/gu, ' ').trim();
        const input = {
          title: hit.title.slice(0, 100),
          text,
          web: { provider: grant.provider, url: hit.url, retrievedAt: page.fetchedAt },
        };
        const material = createTextEvidence(cp.task.sessionId, [input], new Date(page.fetchedAt));
        const source = material.sources[0]!;
        source.pageSnapshot = true;
        if (page.truncated) source.warnings = ['网页正文已截取，仅覆盖已保存范围。'];
        source.hash = contentHash(source, [text], []);
        for (const e of material.evidence) e.sourceHash = source.hash;
        cp.sources.push(source);
        cp.evidence.push(...material.evidence);
        cp.task.sourceIds.push(source.id);
        cp.task.resourceIds.push(source.id);
        return {
          records: material.evidence.slice(0, 1),
          hasMore: material.evidence.length > 1,
          nextCursor: null,
          fragments: material.evidence.length,
          truncated: page.truncated,
        };
      },
    },
  ];
}
