import type { ChatMessage } from '../../agent-runtime/src/types.js';
import type { DiscoveryDocument } from '../../equity-data/src/discovery-types.js';
import { retrieveChunks } from '../../equity-data/src/documents.js';
import type { Filing } from '../../equity-data/src/types.js';
import type { EquityJob } from './equity-store.js';
import { financialExcerpts } from './equity-excerpts.js';
import { unsupportedClaim } from './equity-grounding.js';

export type Disclosure = { queryId: string; text: string; quotes?: string[]; document?: DiscoveryDocument };
export type Passage = {
  queryId: string;
  text: string;
  start?: number;
  section?: string;
  hash?: string;
  comparison?: string;
};
export function filingPassage(proof: Disclosure, filing: Filing, args: Record<string, unknown>) {
  const doc = proof.document;
  const offset = Number(args.offset ?? 0);
  const query = typeof args.query === 'string' ? args.query.trim() : '';
  if (!doc || !Number.isSafeInteger(offset) || offset < 0 || (!args.section && !query))
    throw Error('FULL_DISCLOSURE_REQUIRED');
  let rows, total;
  if (args.section) {
    rows = doc.chunks.filter((c) => c.kind === args.section);
    total = rows.length;
  } else {
    const found = retrieveChunks(doc, query, { offset, limit: 1, strict: true });
    rows = found.chunks;
    total = found.total;
  }
  const row = rows[args.section ? offset : 0];
  const meta = {
    accession: filing.accession,
    form: filing.form,
    filed: filing.filed,
    total,
    nextOffset: offset + 1 < total ? offset + 1 : null,
    truncated: !!doc.warnings.length,
  };
  if (!args.section && offset === 0) {
    const [first,...related] = financialExcerpts(doc,query);
    if (first) return { ...meta, queryId:proof.queryId, ...first, related };
  }
  if (!row) return { ...meta, error: 'NO_MATCH' };
  return {
    ...meta,
    queryId: proof.queryId,
    start: row.start,
    section: row.kind,
    text: row.text,
    hash: row.hash,
  };
}

const readers = new Set([
  'read_sec_disclosure',
  'read_saved_disclosure',
  'search_filing',
  'read_filing_section',
  'compare_filings',
]);
/** Inspect exactly what reached the model, including compacted or restored turns. */
export function readPassages(messages: ChatMessage[], job: EquityJob): Passage[] {
  const calls = new Map<string, string>(),
    result: Passage[] = [];
  const disclosures = new Set(
    job.queries
      .filter((q) => q.symbol === job.symbol && ['SEC disclosure', 'Issuer disclosure'].includes(q.source))
      .map((q) => q.queryId),
  );
  for (const m of messages) {
    if (m.role === 'assistant') for (const call of m.toolCalls ?? []) calls.set(call.id, call.name);
    if (m.role !== 'tool' || !m.name || !m.callId || !readers.has(m.name) || calls.get(m.callId) !== m.name)
      continue;
    try {
      const data = JSON.parse(m.content);
      for (const p of m.name === 'compare_filings' ? (data.filings ?? []) : [data]) {
        if (p.error || !disclosures.has(p.queryId) || typeof p.text !== 'string' || !p.text.trim()) continue;
        const comparison = m.name === 'compare_filings' ? m.callId : undefined;
        for (const part of [p,...(Array.isArray(p.related) ? p.related : [])]) {
          if (!part || typeof part.text !== 'string' || !part.text.trim()) continue;
          const same = result.find(row => row.queryId === p.queryId && row.text === part.text &&
            (!comparison || !row.comparison || row.comparison === comparison));
          if (same) { same.comparison ??= comparison; continue; }
          result.push({
            queryId: p.queryId, text: part.text, start: part.start,
            section: part.section, hash: part.hash, comparison,
          });
        }
      }
    } catch {
      /* no readable proof */
    }
  }
  return result;
}

export type CitedClaim = { text: string; sourceRefs: string[] };

// A single 10-Q can show its own prior-year column. An adjacent-quarter
// comparison must cite the actual pair, even if other claims cite both.
function comparesFilings(text: string) {
  const positive = text.replace(
    /(?:并?非|不是|不(?:构成|能|代表)|未(?:能|作|披露)|无法|缺少)[^。；，]{0,20}环比(?:变化|变动)?的?(?:原因|解释|归因)/g,
    '',
  );
  return /环比|[两双]期|两份|两季(?:度)?(?:均|都|分别|对照)|相邻[两二]?个?单?季|(?:较|比)上[一个]?季|跨期|quarter[- ]over[- ]quarter|\bqoq\b/i.test(positive);
}

export function checkedAnalysis(raw: unknown, job: EquityJob, passages: Passage[], gaps: Set<string>) {
  const handoff = job.queries.some(q => q.source === 'AI application theme context');
  const allowed = new Set(job.queries
    .filter(q => !handoff || (q.symbol === job.symbol && q.source !== 'AI application theme context'))
    .map(q => q.queryId));
  const read = new Set(passages.map((p) => p.queryId));
  const known = new Set(
    job.queries.filter((q) => ['SEC disclosure', 'Issuer disclosure'].includes(q.source)).map((q) => q.queryId),
  );
  const draft = raw as { claims?: unknown; analysis?: unknown; sourceRefs?: unknown } | null;
  const claims = Array.isArray(draft?.claims)
    ? draft.claims
    : [{ text: draft?.analysis, sourceRefs: draft?.sourceRefs }];
  const refs = new Set<string>(),
    lines: string[] = [];
  const retained: CitedClaim[] = [];
  const pairs = new Map<string, Set<string>>();
  for (const passage of passages) {
    if (!passage.comparison) continue;
    if (!pairs.has(passage.comparison)) pairs.set(passage.comparison, new Set());
    pairs.get(passage.comparison)!.add(passage.queryId);
  }
  const missingPair = '两期对照缺少双方已读原文引用，未采用本次对照分析。';
  for (const claim of claims) {
    const ids: unknown[] = Array.isArray(claim?.sourceRefs) ? claim.sourceRefs : [];
    // A segment-table introduction is not a locator for a consolidated
    // figure. Audit the remaining explicit claim and its original references.
    const text = typeof claim?.text === 'string' ? claim.text.trim().replace(
      /^(?:同一|这|该)[张份]?分部(?:经营|营业|运营)?(?:利润|损益)?表(?:中|内|显示|列示)?[，,]\s*(?=(?:公司|集团)?合并)/, '',
    ) : '';
    const inline = text.match(/q_[A-Za-z0-9_-]+/g) ?? [];
    if (
      ids.some((id) => typeof id !== 'string' || !allowed.has(id) || (known.has(id) && !read.has(id))) ||
      inline.some((id: string) => !ids.includes(id))
    ) {
      gaps.add('模型引用了未经授权或未读取的证据，相关解释未采用。');
      continue;
    }
    if (!text || !ids.some((id) => read.has(String(id)))) {
      gaps.add('部分论点缺少已读取的披露依据。');
      continue;
    }
    if (pairs.size && comparesFilings(text) &&
        ![...pairs.values()].some(pair => pair.size === 2 && [...pair].every(id => ids.includes(id)))) {
      gaps.add(missingPair);
      continue;
    }
    const conflict = unsupportedClaim(text,ids as string[],job,passages);
    if (conflict) { gaps.add(conflict); continue; }
    const missing = ids.filter((id) => !inline.includes(id));
    const line = text + missing.map((id) => ' [' + id + ']').join('');
    if (lines.join('\n').length + line.length > 8000) {
      gaps.add('部分解释超过长度限制。');
      break;
    }
    lines.push(line);
    retained.push({ text, sourceRefs: ids as string[] });
    for (const id of ids) refs.add(String(id));
  }
  for (const pair of pairs.values()) {
    if (pair.size !== 2 || ![...pair].every((id) => refs.has(id))) {
      gaps.add(missingPair);
    }
  }
  return { analysis: lines.join('\n\n'), refs: [...refs], claims: retained };
}
