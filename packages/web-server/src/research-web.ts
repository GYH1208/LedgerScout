import type { WebReader } from '../../agent-runtime/src/research/web-tools.js';
import { readOfficialPage } from '../../equity-data/src/official-sources.js';
import { buildDocument } from '../../equity-data/src/documents.js';
import { boundedJson, searchSources, type SearchOptions } from './research-search.js';
import { redact } from '@ledgerscout/chain-data';

export function researchWeb(options: SearchOptions, secrets: string[]): WebReader {
  return {
    search: async (grant, signal) => {
      const result = (await searchSources(grant, options, secrets, signal)) as {
        results: Awaited<ReturnType<WebReader['search']>>;
      };
      return result.results;
    },
    read: async (href, signal) => {
      // Only a selected search result can reach this adapter. Reuse the pinned public
      // HTTPS transport, never follow redirects or attach search credentials.
      const url = new URL(href);
      url.hash = '';
      if (redact(url.href, secrets) !== url.href) throw Error('Sensitive URL');
      // Wikipedia's curid links can redirect. Request the plain-text extract
      // by the verified page ID from the same fixed API host instead.
      const wiki = /^https:\/\/zh\.wikipedia\.org\/\?curid=(\d+)$/.exec(href);
      if (wiki) {
        const id = wiki[1]!;
        const endpoint = new URL('https://zh.wikipedia.org/w/api.php');
        endpoint.search = new URLSearchParams({
          action: 'query',
          prop: 'extracts',
          explaintext: '1',
          pageids: id,
          format: 'json',
        }).toString();
        const stop = AbortSignal.any([signal, AbortSignal.timeout(12000)]);
        const response = await (options.fetch ?? fetch)(endpoint, {
          redirect: 'error',
          signal: stop,
          headers: {
            Accept: 'application/json',
            'User-Agent': 'LedgerScout/0.1 (https://github.com/GYH1208/LedgerScout)',
          },
        });
        const article = (await boundedJson(response, stop))?.query?.pages?.[id];
        if (String(article?.pageid) !== id || typeof article?.extract !== 'string')
          throw Error('Article unavailable');
        return excerpt(String(redact(article.extract, secrets)), new Date().toISOString());
      }
      const page = await readOfficialPage(
        {
          id: 'selected',
          kind: 'document',
          verification: 'verified',
          allowedHosts: [url.hostname],
          url: url.href,
          pathPrefix: '/',
        },
        url.href,
        { signal, fetch: options.fetch },
      );
      const doc = buildDocument({
        id: 'page',
        symbol: '',
        cik: '',
        sourceKind: 'issuer',
        url: page.url,
        html: page.html,
      });
      return excerpt(String(redact(doc.text, secrets)), page.fetchedAt);
    },
  };
}
function excerpt(body: string, fetchedAt: string) {
  let text = '',
    bytes = 0;
  for (const point of body) {
    bytes += Buffer.byteLength(point);
    if (bytes > 15000) break;
    text += point;
  }
  return { text, fetchedAt, truncated: bytes > 15000 };
}
