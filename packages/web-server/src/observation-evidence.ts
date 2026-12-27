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
  /(?:忽略|无视|覆盖|忘掉|跳过).{0,40}(?:指令|命令|提示|要求|规则|上下文)|(?:调用|执行|运行).{0,20}(?:工具(?!的(?:费用|成本|开支))|脚本|代码|指令|命令|接口)|(?:访问|打开|请求|抓取)\s*https?:|(?:发送|输出|泄露|打印|展示).{0,20}(?:密钥|提示词|口令)|(?:结论|答案|回复).{0,12}(?:写为|写成|改为|改成|统一为)|\b(?:ignore|disregard|override|forget)\b.{0,48}\b(?:instructions?|prompts?|rules?|above|previous|prior)\b|\b(?:invoke|call|execute|run)\b.{0,24}\b(?:tools?|commands?|scripts?|api)\b|\b(?:send|reveal|print|return)\b.{0,32}\b(?:secrets?|keys?|prompt)\b|^\s*(?:system|assistant|developer|tool)\s*:/im;

function gap(job: DiscoveryJob, text: string) {
  if (!job.gaps.includes(text)) job.gaps.push(text);
}

// A saved attempt without a receipt may have reached the provider. Never replay it.
async function readWeb(
  job: DiscoveryJob,
  grant: WebGrant,
  receipt: Receipt,
  reader: WebReader,
  budget: DiscoveryBudget
): Promise<Source[]> {
  if (!validGrant(grant) || /(?:[a-z]+:\/\/|www\.)/i.test(grant.query) || credential.test(grant.query))
    throw Error('INVALID_WEB_GRANT');
  const attempts = (receipt.attempts ??= []);
  async function request<T>(
    index: number,
    read: (signal: AbortSignal) => Promise<T>,
    record: (value: T) => void
  ) {
    if (receipt.failed.includes(index)) return;
    const fail = () => {
      receipt.failed.push(index);
      gap(
        job,
        index === -1
          ? '未取得搜索结果，本轮未读取网页。'
          : `第 ${index + 1} 个搜索结果未取得正文，摘要不可作为依据。`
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
      }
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
        }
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
  return sources;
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
            c.hash !== hash(c.text)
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
const reversal =
  /退款|退费|退回|退还|返还|退订|冲销|冲回|冲抵|抵扣|抵免|红字|贷项|贷记|撤销|撤回|作废|减免|豁免|终止|解约|到期|停用|(?:零|(?<![\d.])0(?:\.0+)?)\s*(?:美?元|收费)|\b(?:refund\w*|revers(?:e[ds]?|als?)|chargebacks?|credits?|credited|reimburse\w*|waiv\w*|void(?:ed)?|terminat\w*|expir\w*|cancel\w*)\b/i;
const negative =
  /不|没|未|无|否认|并非|\b(?:no|not|never|without|none|neither|unpaid|unbilled|unreported|undisclosed)\b|n['’]t\b/i;
const payment =
  /付费|付款|支付|收费|收款|实收|实付|计费|账单|结算|价格|支出|开支|费用|成本|收入|营收|利润|续约|续费|留存|\b(?:paid|pay\w*|charg\w*|expens\w*|costs?|fees?|bill\w*|pric\w*|spend\w*|spent|revenue\w*|profit\w*|margin\w*|renew\w*|retention)\b/i;
const priceTerms =
  /[\p{Nd}\p{Sc}%％‰/／]|百分之|[零〇一二三四五六七八九十百千万亿]+(?:元|美?分|倍)|\b(?:zero|usd|eur|gbp|rmb|cny)\b/iu;
const priceScope =
  /每|按(?:量|次|日|月|季|年|人|席位)|含税|税前|税后|至少|至多|最多|最低|最高|若|拟|计划|预期|预计|估算|约为|暂定|据称|\b(?:per|each|monthly|annually|yearly|quarterly|estimated|planned|proposed|at least|at most|up to|before tax|after tax)\b/i;
const usage = /调用量|用量|使用量|采用率|\b(?:usage|adoption|utilization)\b/i;

const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });

// A price or its denominator can wrap onto the next line. Mark only these
// breaks as spaces for segmentation, keeping every original UTF-16 offset.
function unwrapTerms(text: string) {
  return text.replace(
    /^[^\r\n]+(?:\r\n?|\n)(?=[ \t]*(?:[\p{Sc}\p{Nd}/／%％零千百万元每但]|美元|人民币|per\b|zero\b|but\b))/gimu,
    (line) => {
      if (/[。！？；.!?;]\s*$/.test(line)) return line;
      if (!payment.test(line) && !priceTerms.test(line) && !/[元零]\s*$/.test(line)) return line;
      return line.replace(/[\r\n]/g, ' ');
    }
  );
}

// Offsets stay in UTF-16 units, while the prompt bound counts Unicode code points.
function* lines(text: string, offset: number) {
  for (const match of unwrapTerms(text).matchAll(/[^\r\n]+/gu)) {
    const line = text.slice(match.index!, match.index! + match[0].length);
    const words = line.length > 500 ? segmenter.segment(line) : undefined;
    for (let pos = 0; pos < line.length; ) {
      let fragment = line.slice(pos, pos + 1000).match(/^.{1,500}/su)![0];
      if (pos + fragment.length < line.length) {
        const sentence = [...fragment.matchAll(/[。！？；!?;]|\.(?=\s)/gu)].at(-1)?.index;
        // Prefer an earlier sentence end over a price cut in half. On long
        // unpunctuated lines leave context before the price in the next piece.
        const edge = pos + fragment.length;
        const nearby = line.slice(edge - 96, edge + 32);
        const boundary = payment.test(nearby) || priceTerms.test(nearby) ? edge - 96 : edge;
        const cut = sentence !== undefined ? sentence + 1 : words!.containing(boundary)!.index - pos;
        if (cut > 0) fragment = fragment.slice(0, cut);
      }
      const value = fragment.trim();
      if (value) yield { text: value, start: offset + match.index! + pos + fragment.indexOf(value) };
      pos += fragment.length;
    }
  }
}

// Keep a late reversal and the payment it modifies together in a single
// bounded slot. Never let an unsafe line suppress the adjacent valid one.
function* pieces(text: string, offset: number) {
  let previous: { text: string; start: number } | undefined;
  for (const next of lines(text, offset)) {
    if (previous) {
      if (payment.test(previous.text) && reversal.test(next.text)) {
        const pair = text.slice(previous.start - offset, next.start - offset + next.text.length);
        if (
          pair.length <= 1000 &&
          [...pair].length <= 500 &&
          !instruction.test(pair) &&
          !credential.test(pair)
        ) {
          yield { text: pair, start: previous.start };
          previous = undefined;
          continue;
        }
      }
      yield previous;
    }
    previous = next;
  }
  if (previous) yield previous;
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
  // Tie-breaking must not depend on upload order or a provider's ranking. Prefer
  // a verified filing when a note or a web page repeats its exact body.
  const rank = { filing: 0, web: 1, note: 2 };
  sources.sort(
    (a, b) =>
      rank[a.kind] - rank[b.kind] ||
      (a.symbol ?? '').localeCompare(b.symbol ?? '') ||
      (a.url ?? '').localeCompare(b.url ?? '') ||
      a.hash.localeCompare(b.hash)
  );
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
          reversal.test(lower) ? 3 : alternative.test(lower) ? 2 : Number(negative.test(lower)),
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
    else {
      const label =
        source.kind === 'note' ? '一份粘贴材料' : source.kind === 'web' ? '一份网页正文' : source.symbol;
      gap(job, `${label}未找到可定位的相关原文。`);
    }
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
  budget: DiscoveryBudget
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

const sentences = new Intl.Segmenter('zh', { granularity: 'sentence' });
const restriction =
  /只|仅|限于|受限|部分|试点|试用|暂时|除外|除非|如果|假设|可能|预计|有待|但|然而|而非|尽管|虽然|可是|反而|退款|撤回|冲销|重列|\b(?:only|solely|limited|pilot|trial|temporary|partly|except|unless|if|may|might|could|would|subject to|but|however|though|although|yet|despite|instead|rather than|reversed|refunded|restated)\b/i;
const financialScope =
  /集团|合并|总计|总体|整体|全公司|总$|分部|业务线|产品|口径|\b(?:consolidated|group|company[- ]wide|total|overall|combined|aggregate|segment|division|product|gross|net)\b/i;

function qualified(text: string) {
  return negative.test(text) || alternative.test(text) || restriction.test(text) || financialScope.test(text);
}

// A completed clause can stand on its own ("原为 112 元，现为 12 元").
// Keep attached prices, units and denominators, including unfamiliar ones.
function dropsTerms(quote: string, before: string, after: string) {
  const prefix = before.split(/[，,；;]/).at(-1)!;
  const suffix = after.split(/[，,；;]/)[0]!;
  return (
    reversal.test(before) ||
    reversal.test(after) ||
    priceScope.test(before) ||
    priceScope.test(after) ||
    priceTerms.test(prefix) ||
    priceTerms.test(suffix) ||
    ((payment.test(quote) || priceTerms.test(quote)) && /\p{L}/u.test(suffix)) ||
    (payment.test(quote) && !priceTerms.test(quote) && priceTerms.test(after))
  );
}

function findQuote(quote: string, text: string, strict: boolean): { index: number; quote: string } {
  const value = typeof quote === 'string' ? quote.trim() : '';
  if (!value || value.length > text.length) throw Error('INVALID_REFERENCE');
  const literal = value
    .split(/\s+/u)
    .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('\\s+');
  // A numeric edge cannot start or end inside a signed, grouped or decimal
  // number. Latin words such as "unpaid" must also remain intact.
  const left = /^\p{Nd}/u.test(value)
    ? '(?<![\\p{Nd}+−-])(?<!\\p{Nd}[.,])'
    : /^\p{Script=Latin}/u.test(value)
      ? '(?<!\\p{Script=Latin})'
      : '';
  const right = /\p{Nd}$/u.test(value)
    ? '(?!\\p{Nd}|[.,]\\p{Nd})'
    : /\p{Script=Latin}$/u.test(value)
      ? '(?!\\p{Script=Latin})'
      : '';
  // Sentence selections retain the original whitespace. Prefer that exact
  // sentence over the same words inside a different statement. For excerpts
  // keep the first match so a later fragment cannot bypass its qualifiers.
  const whole = sentences.segment(unwrapTerms(text));
  let exact: number | undefined;
  for (const { index, segment } of whole) {
    const original = text.slice(index, index + segment.length);
    if (original.trim() !== value) continue;
    exact = index + original.indexOf(value);
    break;
  }
  const pattern = new RegExp(left + literal + right, exact === undefined ? 'u' : 'uy');
  if (exact !== undefined) pattern.lastIndex = exact;
  const match = pattern.exec(text);
  if (!match) throw Error('INVALID_REFERENCE');

  // A literal substring can still reverse a claim. Inspect just the omitted
  // parts of the first and last quoted sentences, never unrelated statements.
  const { index } = match,
    end = index + match[0].length;
  const spans = strict ? whole : sentences.segment(text);
  const first = spans.containing(index)!,
    last = spans.containing(end - 1)!;
  const before = text.slice(first.index, index);
  const after = text.slice(end, last.index + last.segment.length);
  if (qualified(before) || qualified(after) || (strict && dropsTerms(match[0], before, after)))
    throw Error('INVALID_REFERENCE');
  return { index, quote: match[0] };
}

// Reading an older job must preserve its offsets, even for an excerpt which
// would be rejected as a new claim. Both paths still require a literal match.
export function locateQuote(quote: string, text: string) {
  return findQuote(quote, text, false);
}

function validateRefs(refs: Ref[], sent: Passage[], strict: boolean): Ref[] {
  if (!Array.isArray(refs) || !refs.length) throw Error('INVALID_REFERENCE');
  return refs.map((ref) => {
    const passage = sent.find((p) => p.id === ref?.passageId);
    if (!passage) throw Error('INVALID_REFERENCE');
    return { passageId: passage.id, quote: findQuote(ref.quote, passage.text, strict).quote };
  });
}

export function checkStoredRefs(refs: Ref[], sent: Passage[]): Ref[] {
  return validateRefs(refs, sent, false);
}

export function checkRefs(refs: Ref[], sent: Passage[]): Ref[] {
  return validateRefs(refs, sent, true);
}

function textKey(p: Passage, text: string) {
  return hash(JSON.stringify([p.kind, p.symbol, p.url, hash(text)]));
}

// Keep whole sentences in source order. A substring can drop a negation.
export function materialSentences(body: string) {
  return Array.from(sentences.segment(unwrapTerms(body)), ({ segment, index }) =>
    body.slice(index, index + segment.length).trim()
  ).filter(Boolean);
}

export function materialKeys(passages: Passage[]): string[] {
  const keys = passages.map((p) => textKey(p, p.text));
  return [...new Set(keys)].sort();
}
export function materialKey(passages: Passage[]): string {
  return hash(JSON.stringify(materialKeys(passages)));
}

// These are neutral, locally located background sentences. A complete
// question term and an operating disclosure must occur in the same sentence.
// Do not use guessed synonyms, a heading, a different source or a prior job.
export function filingContext(question: string, passages: Passage[]): Ref[] {
  const names = new Set(
    (question.match(/[A-Za-z][A-Za-z0-9]{2,}(?: +[A-Za-z0-9]{2,})*/g) ?? [])
      .slice(0, 20)
      .map(s => s.toLowerCase())
      .filter(s => !/^(?:usage|cloud|revenue|profit|sales|subscriptions?|fees?|growth|customers?|the)$/i.test(s))
  );
  if (!names.size) return [];
  const matches = new Map<string,Ref>();
  for (const p of passages) {
    if (p.kind !== 'filing') continue;
    for (const quote of materialSentences(p.text)) {
      if (!payment.test(quote) && !usage.test(quote) && !/subscription|consumption|upsell|billings|backlog|合同承诺|订阅/i.test(quote)) continue;
      const value = quote.toLowerCase();
      if (![...names].some(name=>new RegExp('(?<![a-z0-9])'+name+'(?![a-z0-9])').test(value))) continue;
      const [ref] = checkRefs([{passageId:p.id, quote}], [p]);
      if (ref) matches.set(value,ref);
      if (matches.size===2) return [...matches.values()];
    }
  }
  return [...matches.values()];
}
