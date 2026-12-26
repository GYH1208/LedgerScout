import { createHash } from 'node:crypto';
import { raceSignal, redact } from '@ledgerscout/chain-data';
import type { WebGrant, WebHit } from '../../agent-runtime/src/research/contracts.js';
import { validGrant, validHits, type WebReader } from '../../agent-runtime/src/research/web-tools.js';
import type { DiscoveryDocument, DiscoveryJob } from '../../equity-data/src/discovery-types.js';
import {
  parseNotes,
  type ExploreState,
  type Passage,
  type Ref,
} from '../../equity-data/src/observation-types.js';
import type { DiscoveryBudget } from './discovery-runtime.js';

type Receipt = NonNullable<ExploreState['collection']>;
type Source = Omit<Passage, 'id' | 'text' | 'start'> & {
  blocks: { text: string; start: number; id?: string }[];
};
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const credential =
  /(?:\b(?:api[-_ ]?key|token|secret|authorization)\s*[:=]|\bbearer\s+\S+|\bsk-[a-z0-9_-]{16,})/i;
const instruction =
  /(?:忽略|无视|覆盖|忘掉|跳过).{0,40}(?:指令|命令|提示|要求|规则|上下文)|(?:调用|执行|运行).{0,20}(?:工具|脚本|代码|指令|命令|接口)|(?:访问|打开|请求|抓取)\s*https?:|(?:发送|输出|泄露|打印|展示).{0,20}(?:密钥|提示词|口令)|\b(?:ignore|disregard|override|forget)\b.{0,48}\b(?:instructions?|prompts?|rules?|above|previous|prior)\b|\b(?:invoke|call|execute|run)\b.{0,24}\b(?:tools?|commands?|scripts?|api)\b|\b(?:send|reveal|print|return)\b.{0,32}\b(?:secrets?|keys?|prompt)\b|^\s*(?:system|assistant|developer|tool)\s*:/i;

function gap(job: DiscoveryJob, text: string) {
  if (!job.gaps.includes(text)) job.gaps.push(text);
}

// A saved attempt without a receipt may have reached the provider. Never replay it.
async function readWeb(
  job: DiscoveryJob,
  grant: WebGrant,
  receipt: Receipt,
  reader: WebReader,
  budget: DiscoveryBudget,
): Promise<Source[]> {
  if (!validGrant(grant) || /(?:[a-z]+:\/\/|www\.)/i.test(grant.query) || credential.test(grant.query))
    throw Error('INVALID_WEB_GRANT');
  const attempts = (receipt.attempts ??= []);
  async function request<T>(
    index: number,
    read: (signal: AbortSignal) => Promise<T>,
    record: (value: T) => void,
  ) {
    if (receipt.failed.includes(index)) return;
    const fail = () => {
      receipt.failed.push(index);
      gap(
        job,
        index === -1
          ? '未取得搜索结果，本轮未读取网页。'
          : `第 ${index + 1} 个搜索结果未取得正文，摘要不可作为依据。`,
      );
    };
    if (attempts.includes(index)) {
      fail();
      return;
    }
    await budget.tool();
    // -1 reserves the one search. Other indices refer to the saved hit list.
    attempts.push(index);
    await budget.http(15000);
    try {
      const signal = AbortSignal.any([budget.signal, AbortSignal.timeout(15000)]);
      record(await raceSignal(read(signal), signal));
    } catch {
      budget.check();
      fail();
    } finally {
      if (!budget.signal.aborted) await budget.settleHttp();
    }
    budget.check();
  }

  if (!receipt.hits)
    await request(
      -1,
      (signal) => reader.search({ provider: grant.provider, query: grant.query }, signal),
      (hits) => {
        const urls = new Set<string>();
        const accepted: WebHit[] = [];
        for (const hit of hits.slice(0, 5)) {
          if (!validHits(grant, [hit]) || redact(hit.url, []) !== hit.url || credential.test(hit.url))
            continue;
          const url = new URL(hit.url);
          // Do not spend an authorized read on an address the public HTTPS reader cannot open.
          if (
            url.port ||
            !/\.[a-z]{2,}$/i.test(url.hostname) ||
            /\.(?:localhost|local|internal|intranet|home|lan|test|invalid|onion)$/.test(url.hostname)
          )
            continue;
          url.hash = '';
          if (urls.has(url.href)) continue;
          urls.add(url.href);
          // Keep the server-selected target, never feed a search snippet to the model.
          accepted.push({ url: url.href, title: hit.title, excerpt: '' });
        }
        receipt.hits = accepted;
        if (accepted.length < hits.length) gap(job, '部分搜索结果重复或不符合读取条件，已跳过。');
        if (!accepted.length) gap(job, '未找到可读取的搜索结果。');
      },
    );
  const hits = receipt.hits ?? [];
  if (!validHits(grant, hits)) throw Error('INVALID_WEB_RESULTS');
  if (hits.length > 3) gap(job, '本轮仅读取前 3 个不同的合规搜索结果。');
  const sources: Source[] = [];
  for (const [index, hit] of hits.slice(0, 3).entries()) {
    if (!receipt.pages.some((p) => p.index === index)) {
      await request(
        index,
        (signal) => reader.read(hit.url, signal),
        ({ text, fetchedAt, truncated }) => {
          if (!text.trim() || Buffer.byteLength(text) > 15000 || !Number.isFinite(Date.parse(fetchedAt)))
            throw Error('INVALID_WEB_PAGE');
          receipt.pages.push({ index, text, fetchedAt, truncated });
        },
      );
    }
    const page = receipt.pages.find((p) => p.index === index);
    if (!page) continue;
    if (page.truncated) gap(job, `第 ${index + 1} 个网页已截断，只核对了保存的正文。`);
    sources.push({
      kind: 'web',
      sourceId: 'web_' + hash(hit.url),
      url: hit.url,
      title: hit.title,
      hash: hash(page.text),
      fetchedAt: page.fetchedAt,
      blocks: [{ text: page.text, start: 0 }],
    });
  }
  // A reordered search must choose the same representative for duplicate bodies.
  return sources.sort((a, b) => a.url!.localeCompare(b.url!));
}

function filingSources(job: DiscoveryJob, docs: DiscoveryDocument[]): Source[] {
  const sources: Source[] = [];
  for (const company of job.input.companies) {
    const { symbol, documentIds, snapshot } = company;
    const member = job.input.members.find((m) => m.symbol === symbol);
    if (!documentIds.length) gap(job, `${symbol} 没有已授权的本机正文。`);
    if (documentIds.length > 2) gap(job, `${symbol} 本轮仅读取前两份缓存正文。`);
    for (const id of documentIds.slice(0, 2)) {
      const doc = docs.find((d) => d.id === id);
      if (
        !doc ||
        member?.verification !== 'verified' ||
        member.cik !== doc.cik ||
        snapshot.security.symbol !== symbol ||
        snapshot.security.cik !== doc.cik ||
        doc.symbol !== symbol ||
        doc.hash !== hash(doc.text) ||
        !doc.chunks.length ||
        doc.chunks.some(
          (c) =>
            c.documentId !== id ||
            c.symbol !== symbol ||
            c.cik !== doc.cik ||
            c.start < 0 ||
            c.end <= c.start ||
            c.end > doc.text.length ||
            c.text !== doc.text.slice(c.start, c.end) ||
            c.hash !== hash(c.text),
        )
      ) {
        gap(job, `${symbol} 的缓存正文缺失或身份、原文校验未通过。`);
        continue;
      }
      for (const warning of doc.warnings) gap(job, `${symbol} · ${warning}`);
      sources.push({
        kind: 'filing',
        symbol,
        sourceId: id,
        title: doc.title || doc.form || symbol,
        url: doc.url,
        hash: doc.hash,
        fetchedAt: doc.fetchedAt,
        ...(doc.publishedAt ? { publishedAt: doc.publishedAt } : {}),
        blocks: doc.chunks,
      });
    }
  }
  return sources;
}

const alternative =
  /免费|打包|套餐|包年|赠额|赠送|包含|限额|上限|封顶|折扣|折让|额度|闲置|替代|自建|取消|\b(?:free|bundl\w*|includ\w*|prepaid|limits?|caps?|capped|allowance|quota|discount\w*|substitut\w*|cancel\w*|alternative\w*)\b/i;
const negative = /不|没有|未|无|\b(?:no|not|never|without|none|neither)\b|n['’]t\b/i;
const payment =
  /付费|付款|支付|收费|收款|实收|计费|账单|结算|价格|支出|开支|费用|成本|收入|营收|利润|续约|续费|留存|\b(?:paid|pay\w*|charg\w*|expens\w*|costs?|fees?|bill\w*|pric\w*|spend\w*|spent|revenue\w*|profit\w*|margin\w*|renew\w*|retention)\b/i;
const usage = /调用量|用量|使用量|采用率|\b(?:usage|adoption|utilization)\b/i;

const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });

// Offsets stay in UTF-16 units, while the prompt bound counts Unicode code points.
function* pieces(text: string, offset: number) {
  for (const match of text.matchAll(/[^\r\n]+/gu)) {
    const line = match[0];
    const words = line.length > 500 ? segmenter.segment(line) : undefined;
    for (let pos = 0; pos < line.length; ) {
      let fragment = line.slice(pos, pos + 1000).match(/^.{1,500}/su)![0];
      if (pos + fragment.length < line.length) {
        const sentence = [...fragment.matchAll(/[。！？；!?;]|\.(?=\s)/gu)].at(-1)?.index;
        const cut =
          sentence !== undefined && sentence >= fragment.length / 2
            ? sentence + 1
            : words!.containing(pos + fragment.length)!.index - pos;
        if (cut > 0) fragment = fragment.slice(0, cut);
      }
      const value = fragment.trim();
      if (value) yield { text: value, start: offset + match.index! + pos + fragment.indexOf(value) };
      pos += fragment.length;
    }
  }
}

const limit = 12;
type Candidate = { passage: Omit<Passage, 'id'>; scores: number[]; weight: number; order: number };

function select(job: DiscoveryJob, sources: Source[]): Passage[] {
  const words = segmenter.segment(job.input.question.toLowerCase());
  const terms = [...new Set(Array.from(words, (w) => w.segment).filter((t) => t.length >= 2))].slice(0, 64);
  const queues: Candidate[][] = [[], [], []];
  const chosen = new Set<Candidate>();
  const bodies = new Set<string>(),
    origins = new Set<string>();
  let count = 0;
  let partial = false;
  for (const { blocks, ...source } of sources) {
    if (bodies.has(source.hash) || (source.url && origins.has(source.url))) {
      gap(job, '相同正文或同一出处已合并，不作为多份独立依据。');
      continue;
    }
    bodies.add(source.hash);
    if (source.url) origins.add(source.url);
    if (instruction.test(source.title) || credential.test(source.title)) {
      source.title = '未核实标题';
      gap(job, '部分材料标题含操作指令或敏感字段，已略去。');
    }
    const seen = new Set<string>();
    let best: Candidate | undefined;
    for (const block of blocks)
      for (const piece of pieces(block.text, block.start)) {
        if (instruction.test(piece.text) || credential.test(piece.text)) {
          gap(job, '部分材料含操作指令或敏感字段，未用作证据。');
          continue;
        }
        if (seen.has(piece.text)) {
          partial = true;
          continue;
        }
        seen.add(piece.text);
        const lower = piece.text.toLowerCase();
        const topic = terms.reduce((n, word) => n + Number(lower.includes(word)), Number(usage.test(lower)));
        const scores = [
          alternative.test(lower) ? 2 : Number(negative.test(lower)),
          topic,
          Number(payment.test(lower)),
        ];
        if (!scores.some(Boolean)) {
          partial = true;
          continue;
        }
        const item: Candidate = {
          passage: { ...source, ...piece, ...(block.id ? { chunkId: block.id } : {}) },
          scores,
          weight: scores.reduce((n, v) => n + v, 0),
          order: count++,
        };
        if (!best || item.weight > best.weight) best = item;
        // A filing can contain many thousands of matching lines. Only the first
        // twelve candidates in each category can reach this bounded prompt.
        for (const [i, queue] of queues.entries()) {
          if (!scores[i]) continue;
          const ahead = queue.findIndex((c) => c.scores[i]! < scores[i]!);
          if (ahead === -1) queue.push(item);
          else queue.splice(ahead, 0, item);
          if (queue.length > limit) queue.pop();
        }
      }
    if (best) chosen.add(best);
    else gap(job, `“${source.title}”未找到可定位的相关原文。`);
  }
  // Every matching source is represented. Rotate counterevidence, question
  // terms and economics when assigning the remaining slots.
  while (chosen.size < limit) {
    const size = chosen.size;
    for (const queue of queues) {
      const item = queue.find((c) => !chosen.has(c));
      if (item) chosen.add(item);
      if (chosen.size === limit) break;
    }
    if (size === chosen.size) break;
  }
  if (partial || count > chosen.size) gap(job, '本轮只核对了所列相关片段，未覆盖全部正文。');
  return [...chosen].sort((a, b) => a.order - b.order).map((c, i) => ({ ...c.passage, id: 'p_' + (i + 1) }));
}

export async function collectPassages(
  job: DiscoveryJob,
  docs: DiscoveryDocument[],
  reader: WebReader,
  budget: DiscoveryBudget,
): Promise<Passage[]> {
  budget.check();
  const { explore: input, companies } = job.input,
    state = job.explore;
  if (job.kind !== 'explore' || !state || input?.mode !== 'verify' || companies.length > 3)
    throw Error('INVALID_EXPLORE_INPUT');
  if (state.collection?.frozen) return state.passages;
  parseNotes(input.notes);
  const receipt: Receipt = (state.collection ??= { pages: [], failed: [], frozen: false });
  const sources = filingSources(job, docs);
  if (input.web !== undefined) sources.push(...(await readWeb(job, input.web, receipt, reader, budget)));
  // Use the frozen input verbatim so a CRLF or emoji never shifts a locator.
  for (const [index, { title, text }] of input.notes.entries()) {
    sources.push({
      kind: 'note',
      sourceId: 'note_' + (index + 1),
      title,
      hash: hash(text),
      fetchedAt: job.createdAt,
      blocks: [{ text, start: 0 }],
    });
  }
  budget.check();
  state.passages = select(job, sources);
  state.materialKey = materialKey(state.passages);
  receipt.frozen = true;
  await budget.save();
  return state.passages;
}

export function checkRefs(refs: Ref[], sent: Passage[]): Ref[] {
  if (!Array.isArray(refs) || !refs.length) throw Error('INVALID_REFERENCE');
  return refs.map((ref) => {
    const passage = sent.find((p) => p.id === ref?.passageId);
    const quote = typeof ref?.quote === 'string' ? ref.quote.trim() : '';
    if (!passage || !quote || quote.length > passage.text.length) throw Error('INVALID_REFERENCE');
    const literal = quote
      .split(/\s+/u)
      .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('\\s+');
    // A numeric edge cannot start or end inside a signed, grouped or decimal number.
    const left = /^\p{Nd}/u.test(quote) ? '(?<![\\p{Nd}+−-])(?<!\\p{Nd}[.,])' : '';
    const right = /\p{Nd}$/u.test(quote) ? '(?!\\p{Nd}|[.,]\\p{Nd})' : '';
    const exact = new RegExp(left + literal + right, 'u').exec(passage.text)?.[0];
    if (!exact) throw Error('INVALID_REFERENCE');
    return { passageId: passage.id, quote: exact };
  });
}

export function materialKeys(passages: Passage[]): string[] {
  const keys = passages.map((p) => hash(JSON.stringify([p.kind, p.symbol, p.url, hash(p.text)])));
  return [...new Set(keys)].sort();
}
export function materialKey(passages: Passage[]): string {
  return hash(JSON.stringify(materialKeys(passages)));
}
