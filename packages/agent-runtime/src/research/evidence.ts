import { createLookup } from './retrieval.js';
import { createHash, randomUUID } from 'node:crypto';
import { compile } from '@earendil-works/pi-schema';
import type { RuntimeTool } from '../types.js';
import { validResearchId, validWebOrigin, type Source, type Evidence, type Task, type TextInput } from './contracts.js';
export const hashText = (value: string) => createHash('sha256').update(value).digest('hex');
export const evidenceInputSchema = {
  type: 'object',
  properties: {
    sourceId: { type: 'string' },
    query: { type: 'string', minLength: 1, maxLength: 100 },
    page: { type: 'integer', minimum: 1, maximum: 100 },
    fragment: { type: 'integer', minimum: 1, maximum: 1200 },
    cursor: { type: 'string', maxLength: 100 },
    limit: { type: 'integer', minimum: 1, maximum: 2 },
  },
  required: ['sourceId'],
  additionalProperties: false,
};
export const evidenceResultSchema = {
  type: 'object',
  properties: {
    records: { type: 'array', maxItems: 2, items: { type: 'object' } },
    nextCursor: { type: ['string', 'null'] },
    hasMore: { type: 'boolean' },
  },
  required: ['records', 'nextCursor', 'hasMore'],
  additionalProperties: false,
};
export const maxMaterialBytes = 512 * 1024;
export const maxChunks = 1200;
export function contentHash(
  source: Pick<Source, 'kind' | 'fileHash' | 'web' | 'sheets' | 'pageSnapshot'>,
  paragraphs: string[],
  pages: number[],
) {
  if (source.web) {
    const { provider, url, retrievedAt } = source.web;
    return hashText(JSON.stringify([source.pageSnapshot?'page':'web', provider, url, retrievedAt, paragraphs]));
  }
  if(source.sheets) return hashText(JSON.stringify([source.kind,source.fileHash,paragraphs,pages,source.sheets]));
  return source.kind === 'user_text'
    ? hashText(paragraphs.join('\n\n'))
    : hashText(JSON.stringify([source.kind, source.fileHash, paragraphs, pages]));
}

export function createTextEvidence(
  sessionId: string,
  inputs: TextInput[],
  now: Date,
): { sources: Source[]; evidence: Evidence[] } {
  if (!validResearchId(sessionId, 's') || !Array.isArray(inputs) || inputs.length > 4)
    throw Error('Invalid research materials');
  let pasted = 0,
    total = 0;
  const sources: Source[] = [],
    evidence: Evidence[] = [];
  for (const input of inputs) {
    if (
      !input ||
      typeof input.title !== 'string' ||
      !input.title.trim() ||
      input.title.length > 100 ||
      typeof input.text !== 'string'
    )
      throw Error('Empty or invalid text material');
    const file = input.file;
    if (input.web !== undefined && (file || !validWebOrigin(input.web))) throw Error('Invalid web source');
    if (!file && (pasted += Buffer.byteLength(input.text)) > 16000)
      throw Error('Text materials exceed 16000 bytes');
    const paragraphs: string[] = [],
      pages: number[] = [];
    const units = file?.kind === 'pdf' ? (file.pages ?? []) : [input.text];
    units.forEach((unit, i) => {
      const normalized = unit.replace(/\r\n?/g, '\n').trim();
      if (!normalized) return;
      // PDF text is kept in page order, including jumps over unextractable pages.
      for (const paragraph of file?.kind === 'pdf' ? [normalized] : normalized.split(/\n[\t ]*\n+/)) {
        if (paragraphs.length >= maxChunks) throw Error('Too many paragraphs');
        paragraphs.push(paragraph);
        if (file?.kind === 'pdf') pages.push(i + 1);
      }
    });
    if (!paragraphs.length) throw Error('Empty material');
    if (!file && paragraphs.length > 64) throw Error('Text material exceeds 64 paragraphs');
    if ((total += Buffer.byteLength(paragraphs.join('\n\n'))) > maxMaterialBytes)
      throw Error('Material byte limit');
    const source: Source = {
      version: 1,
      id: `src_${randomUUID()}`,
      sessionId,
      kind: file?.kind ?? 'user_text',
      title: input.title.trim(),
      fetchedAt: now.toISOString(),
      hash: '',
      revision: 1,
      ...(input.web ? { web: { ...input.web } } : {}),
      ...(file?.sheets ? {sheets:file.sheets} : {}),
      ...(file ? { fileHash: file.fileHash, warnings: file.warnings } : {}),
    };
    source.hash = contentHash(source, paragraphs, pages);
    sources.push(source);
    paragraphs.forEach((paragraph, index) => {
      let chunk = '',
        start = 0,
        position = 0,
        size = 0;
      const emit = () => {
        if (!chunk) return;
        if (evidence.length >= maxChunks) throw Error('Too many chunks');
        evidence.push({
          version: 1,
          id: `e_${randomUUID()}`,
          sourceId: source.id,
          sourceHash: source.hash,
          locator: {
            kind: 'paragraph',
            ...(pages[index] ? { page: pages[index] } : {}),
            start: index + 1,
            end: index + 1,
            charStart: start,
            charEnd: position,
          },
          text: chunk,
        });
        chunk = '';
        start = position;
        size = 0;
      };
      for (const point of paragraph) {
        const bytes = Buffer.byteLength(point);
        if (size + bytes > 1500) emit();
        chunk += point;
        size += bytes;
        position++;
      }
      emit();
    });
  }
  return { sources, evidence };
}

export function matchingFragments(rows: Evidence[], query: string): Evidence[] {
  if (!query) return rows;
  const hits = new Set<Evidence>();
  // A keyword is shorter than a full chunk. Only a suffix and prefix can
  // participate in a split match. Keep the original IDs and offsets for citations.
  const overlap = query.length - 1;
  let suffix = '';
  for (const [index, row] of rows.entries()) {
    const text = row.text.toLowerCase();
    const previous = rows[index - 1];
    if (
      overlap && previous &&
      previous.locator.start === row.locator.start &&
      previous.locator.page === row.locator.page &&
      previous.locator.charEnd === row.locator.charStart &&
      (suffix + text.slice(0, overlap)).includes(query)
    ) {
      hits.add(previous);
      hits.add(row);
    }
    if (text.includes(query)) hits.add(row);
    suffix = overlap ? text.slice(-overlap) : '';
  }
  return [...hits];
}

export function searchDocuments(task:Task,evidence:Evidence[]): RuntimeTool {
  const lookup=createLookup(evidence);
  return {
    name:'search_documents',description:'跨授权材料按原文关键词检索，交错返回各来源命中片段，用nextCursor继续。仅引用返回的id。',
    parameters:{type:'object',properties:{query:evidenceInputSchema.properties.query,cursor:evidenceInputSchema.properties.cursor},
      required:['query'],additionalProperties:false},
    execute:async args=>{
      const term=String(args.query).trim().toLowerCase();
      if(!term)throw Error('Empty term');
      const lists=task.sourceIds.filter(id=>task.resourceIds.includes(id)).map(id=>{
        const raw=evidence.filter(e=>!e.calculation&&e.sourceId===id);
        const hits=matchingFragments(raw,term);
        return hits.length?hits:lookup(raw,term);
      });
      const rows:Evidence[]=[];
      for(let i=0;lists.some(list=>list.length>i);i++)for(const list of lists)if(list[i])rows.push(list[i]!);
      const cursor=(n:number)=>n+'.'+hashText(JSON.stringify([task.sessionId,term,rows.map(e=>e.id),n])).slice(0,24);
      const offset=args.cursor===undefined?0:Number(String(args.cursor).split('.')[0]);
      if(args.cursor!==undefined&&(!Number.isSafeInteger(offset)||offset<=0||offset>=rows.length||cursor(offset)!==args.cursor))
        throw Error('Invalid cursor');
      const records:Evidence[]=[];
      for(const row of rows.slice(offset,offset+2)){
        if(Buffer.byteLength(JSON.stringify([...records,row]))>3880)break;
        records.push(row);
      }
      if(!records.length&&rows.length)throw Error('Oversize evidence');
      const next=offset+records.length,hasMore=next<rows.length;
      return {records,hasMore,nextCursor:hasMore?cursor(next):null};
    }
  };
}

export function createEvidenceTools(task: Task, evidence: Evidence[]): RuntimeTool[] {
  const lookup=createLookup(evidence);
  const validate = compile(evidenceInputSchema);
  return [
    {
      name: 'research_read_evidence',
      description:
        '按来源读两段，query匹配原词，page限PDF，cursor续读。fragment单独定位片段，起始为1。',
      parameters: evidenceInputSchema,
      execute: async (args, _callId, signal) => {
        signal?.throwIfAborted();
        if (!validate.check(args)) throw Error('Invalid evidence arguments');
        const sourceId = String(args.sourceId);
        if (!task.sourceIds.includes(sourceId) || !task.resourceIds.includes(sourceId))
          throw Error('Source not authorized');
        const query = String(args.query ?? '')
          .trim()
          .toLowerCase();
        if (args.fragment && (args.query !== undefined || args.page || args.cursor !== undefined))
          throw Error('Invalid fragment selector');
        const scoped = evidence.filter((e) => !e.calculation && e.sourceId === sourceId && (!args.page || e.locator.page === args.page));
        let rows = args.fragment
          ? scoped.slice(Number(args.fragment) - 1, Number(args.fragment))
          : matchingFragments(scoped, query);
        if (!rows.length && query) rows=lookup(scoped,query);
        if (!rows.length) {
          if (args.cursor) throw Error('Invalid cursor');
          return { records: [], hasMore: false, nextCursor: null };
        }
        const cursor = (offset: number) =>
          `${offset}.${hashText(`${task.sessionId}:${sourceId}:${rows[0]!.sourceHash}:${offset}${args.page || query ? JSON.stringify([args.page, query]) : ''}`).slice(0, 32)}`;
        let offset = 0;
        if (args.cursor !== undefined) {
          const match = /^(0|[1-9][0-9]{0,5})\.[a-f0-9]{32}$/.exec(String(args.cursor));
          if (!match) throw Error('Invalid cursor');
          offset = Number(match[1]);
          if (cursor(offset) !== args.cursor || offset >= rows.length) throw Error('Invalid cursor');
        }
        const limit = Number(args.limit ?? 2);
        let records: Evidence[] = [];
        for (const row of rows.slice(offset, offset + limit)) {
          const candidate = [...records, row],
            next = offset + candidate.length;
          if (
            Buffer.byteLength(
              JSON.stringify({
                records: candidate,
                nextCursor: next < rows.length ? cursor(next) : null,
                hasMore: next < rows.length,
              }),
            ) > 4000
          )
            break;
          records = candidate;
        }
        if (!records.length) throw Error('Evidence result too large');
        const next = offset + records.length;
        return { records, nextCursor: next < rows.length ? cursor(next) : null, hasMore: next < rows.length };
      },
    },
  ];
}
