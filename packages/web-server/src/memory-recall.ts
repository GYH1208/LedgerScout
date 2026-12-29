import { concepts } from './memory-language.js';
import type { MemoryHit, MemoryItem, RecallOptions } from './memory-store.js';

const normalize = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim().replace(/[。.!?]+$/, '');
const stop = new Set('the is to for and of in what how about this that are 分析 如何 哪些 什么 是否 我们 研究 问题 这个 目前 认为 公司 关注 需要 季度'.split(' '));

// A local sparse representation: English words and Chinese bigrams preserve
// previously unseen terms. Company and finance concepts bridge languages.
function features(text: string, tags: string[]) {
  const body = normalize([text, ...tags].join(' '));
  const terms = new Set<string>();
  for (const token of body.match(/[a-z][a-z0-9]+|\p{Script=Han}+/gu) ?? []) {
    if (/^[a-z]/.test(token)) terms.add(token);
    else for (let i = 1; i < token.length; i++) terms.add(token.slice(i - 1, i + 1));
  }
  for (const word of stop) terms.delete(word);
  return { ...concepts(text, tags), body, phrase: normalize(text), terms, tags: tags.map(normalize).filter(Boolean) };
}

export function lookupKeys(text: string, tags: string[], global: boolean) {
  const { terms, companies, topics } = features(text, tags);
  return [
    ...terms, ...companies.map(id => 'company:' + id), ...topics.map(topic => 'topic:' + topic),
    ...(global ? ['*'] : []),
  ];
}
type Features = ReturnType<typeof features>;
const common = (a: string[], b: string[]) => a.filter(word => b.includes(word));
const contains = (doc: Features, phrase: string) => phrase.length >= 2 &&
  (/^[a-z][a-z0-9]+$/.test(phrase) ? doc.terms.has(phrase) : doc.body.includes(phrase));
function similarity(a: Set<string>, b: Set<string>) {
  let matches = 0, word = false;
  for (const term of a) if (b.has(term)) {
    matches++;
    if (/^[a-z]/.test(term)) word = true;
  }
  return { cosine: matches / (Math.sqrt(a.size * b.size) || 1), related: word || matches >= 2 };
}

type Candidate = MemoryHit & { terms: Set<string>; key: string; penalty: number };
function match(query: Features, item: MemoryItem, options: RecallOptions, now: number): Candidate | undefined {
  const doc = features(item.text, item.tags);
  const companies = common(query.companies, doc.companies);
  const topics = common(query.topics, doc.topics);
  const tag = doc.tags.some(t => contains(query, t)) || query.tags.some(t => contains(doc, t));
  const phrase = contains(doc, query.phrase);
  const { cosine, related } = similarity(doc.terms, query.terms);
  const preference = item.kind === 'preference';
  if (query.companies.length && doc.companies.length && !companies.length) return;
  if (!item.pinned && !preference && !companies.length && !topics.length && !tag && !phrase && !related) return;
  const reasons: string[] = [];
  let score = 5 * cosine;
  if (companies.length) { reasons.push('同一公司 ' + companies.join('、')); score += 4; }
  if (topics.length) { reasons.push('相关主题 ' + topics.join('、')); score += Math.min(3, 1.5 * topics.length); }
  if (tag) { reasons.push('标签匹配'); score += 2; }
  if (phrase) { reasons.push('短语匹配'); score += 4; }
  if (!reasons.length && related) reasons.push('相近表述');
  if (item.pinned) { reasons.push('已置顶'); score += 2; }
  if (preference) { reasons.push('用户偏好'); score += 1; }
  if (item.source && item.source.domain === options.domain) {
    score += 0.25;
    if (item.source.id === options.id) { reasons.push('同一来源'); score += 1; }
  }
  const last = item.reviews.at(-1)?.outcome;
  if (last === 'supported') { reasons.push('最近复盘支持'); score += 0.75; }
  if (last === 'weakened') score *= 0.7;
  const ageDays = Math.max(0, now - Date.parse(item.updatedAt)) / 86_400_000;
  score += 0.4 / (1 + ageDays / 90);
  return { item, reasons, score, terms: doc.terms, key: normalize(item.text), penalty: 0 };
}

export function rankMemories(text: string, items: MemoryItem[], options: RecallOptions, limit: number): MemoryHit[] {
  const query = features(text, options.tags ?? []);
  const now = Date.now();
  let pool = items.map(item => match(query, item, options, now)).filter(item => item !== undefined);
  const selected: MemoryHit[] = [];
  // Greedy diversity adjustment: a paraphrase from the same source should not
  // crowd out an equally relevant follow-up or another perspective.
  const adjusted = (entry: Candidate) => entry.score * (1 - entry.penalty);
  while (pool.length && selected.length < limit) {
    const best = pool.reduce((a, b) => adjusted(a) >= adjusted(b) ? a : b);
    selected.push({ item: best.item, reasons: best.reasons, score: Number(adjusted(best).toFixed(3)) });
    pool = pool.filter(other => other.key !== best.key);
    for (const other of pool) {
      const overlap = similarity(other.terms, best.terms).cosine;
      const sameKind = best.item.kind === other.item.kind;
      const source = best.item.source;
      const sameSource = source && source.id === other.item.source?.id && source.domain === other.item.source.domain;
      other.penalty = Math.max(other.penalty, 0.3 * overlap + (sameKind ? 0.1 : 0) + (sameSource ? 0.1 : 0));
    }
  }
  return selected;
}
