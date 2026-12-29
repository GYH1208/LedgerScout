import type { ChatMessage } from '../types.js';
import { historyText, summarizeConversation, validConversationSummary } from '../conversation.js';
import { object, recentTurnLimit, type Evidence, type ResearchResult, type ResearchSummary, type Source } from './contracts.js';
import { hashText } from './evidence.js';
import type { ResearchStore } from './store.js';

function take(points: string[], bytes: number) {
  let count = 0;
  for (const point of points) {
    bytes -= Buffer.byteLength(point);
    if (bytes < 0) break;
    count++;
  }
  return points.slice(0, count).join('');
}

// Preserve both ends when there is no complete match (including keywords
// crossing a chunk boundary). For search hits keep the surrounding sentence.
function excerpt(text: string, cap: number, query?: string) {
  if (Buffer.byteLength(text) <= cap) return text;
  const half = Math.floor(cap / 2);
  // Use the original string's offsets even when Unicode case folding changes length.
  const pattern = query && new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
  const index = pattern ? Array.from(text.matchAll(pattern)).at(-1)?.index ?? -1 : -1;
  if (index === -1) {
    const points = Array.from(text);
    const head = take(points, half);
    const tail = take(points.reverse(), half);
    return head + '[…]' + Array.from(tail).reverse().join('');
  }
  const prefix = text.slice(0, index);
  const start = Array.from(prefix).reverse();
  const end = Array.from(text.slice(index));
  const matchBytes = Math.min(cap, Buffer.byteLength(query ?? ''));
  const after = take(end, Math.max(half, matchBytes, cap - Buffer.byteLength(prefix)));
  const before = take(start, cap - Buffer.byteLength(after));
  return (before.length < index ? '[…]' : '') + Array.from(before).reverse().join('') +
    after + (index + after.length < text.length ? '[…]' : '');
}

function turnContext(run: ResearchResult, latest: boolean, secrets: string[]) {
  const cited = new Set(run.citedEvidenceIds);
  const fragments = run.sources.flatMap(({ id }) =>
    run.evidence.filter((e) => e.sourceId === id && !e.calculation)
      .flatMap((e, i) => cited.has(e.id) ? [{ sourceId: id, fragment: i + 1 }] : []),
  );
  return {
    goal: excerpt(historyText(run.task.goal, secrets), latest ? 400 : 150),
    answer: excerpt(historyText(run.answer, secrets), latest ? 1400 : 350),
    status: run.task.status,
    fragments: fragments.slice(0, latest ? 6 : 2),
  };
}

const scope = (sessionId: string, sources: Source[]) => hashText(JSON.stringify([sessionId, sources]));

export function validHistory(summary: ResearchSummary | undefined, sessionId: string, sources: Source[]) {
  return summary === undefined || (object(summary) && summary.version === 1 && Object.keys(summary).length === 4 &&
    sources.length > 0 && summary.scope === scope(sessionId, sources) && validConversationSummary(summary));
}

export function summaryView(summary?: ResearchSummary) {
  return summary && { goals: summary.goals, openItems: summary.openItems };
}

export async function recentContext(store: ResearchStore, previous: ResearchResult, secrets: string[]) {
  const ids = [previous.runId];
  const earlierTurns = [];
  const older = [];
  for (const id of previous.recentResearch ?? []) {
    // Older summaries are optional hints, never sources. Reopen within this
    // session and require identical grants and immutable material identities.
    const run = await store.loadSummary(id).catch(() => undefined);
    if (!run || JSON.stringify(run.sources) !== JSON.stringify(previous.sources)) continue;
    if (ids.length < recentTurnLimit) {
      ids.push(id);
      earlierTurns.push(turnContext(run, false, secrets));
    } else {
      older.push({
        goal: run.task.goal,
        completed: run.task.status === 'completed',
        gaps: (run.task.assessment?.gaps ?? run.warnings).map(g => g.replace(/^未完成：/, '')),
      });
    }
  }
  const summary = summarizeConversation(older, secrets, previous.conversationSummary);
  const conversationSummary = summary &&
    { version: 1 as const, scope: scope(previous.sessionId, previous.sources), ...summary };
  return { ids, conversationSummary, context: { ...turnContext(previous, true, secrets), earlierTurns } };
}

// Optional hints yield space to the current goal and actual evidence first.
// Read the same snapshot from the user message on fresh and resumed runs.
export function shorterHistory(messages: ChatMessage[]) {
  const user = messages.find((m) => m.role === 'user');
  if (!user) return;
  let input: unknown;
  try {
    input = JSON.parse(user.content);
  } catch {
    return;
  }
  if (!object(input) || !object(input.previousResearch)) return;
  const previous = input.previousResearch;
  const shortened = (turn: Record<string, unknown>) => ({
    goal: typeof turn.goal === 'string' ? excerpt(turn.goal, 80) : '',
    answer: typeof turn.answer === 'string' ? excerpt(turn.answer, 180) : '',
  });
  const context = {
    ...shortened(previous),
    earlierTurns: Array.isArray(previous.earlierTurns)
      ? previous.earlierTurns.slice(0, recentTurnLimit - 1).filter(object).map(shortened) : [],
  };
  const replace = (previousResearch: unknown) =>
    messages.map((m) => m === user ? { ...user, content: JSON.stringify({ ...input, conversationSummary: undefined, previousResearch }) } : m);
  return { context, recentOnly: input.conversationSummary ? replace(previous) : undefined,
    reduced: replace(context), omitted: replace(undefined) };
}

function visibleText(e: Evidence) {
  if (!e.calculation) return e.text;
  // Nested fragment ids locate inputs on disk but are not callable or individually citable.
  return JSON.stringify(JSON.parse(e.text), (key, value) =>
    key === 'id' || key === 'sourceId' || key === 'sourceIds' || key === 'otherSourceId' ? undefined : value,
  );
}

/** Provider view only. Stored replies retain hashes, exact locations and replay information. */
export function modelView(messages: ChatMessage[]): ChatMessage[] {
  return messages.map((m) => {
    if (m.role !== 'tool') return m;
    const result = JSON.parse(m.content);
    if (!Array.isArray(result.records)) return m;
    const records = result.records.map((e: Evidence) => ({
      id: e.id,
      sourceId: e.sourceId,
      paragraph: e.locator.start,
      page: e.locator.page,
      text: visibleText(e),
    }));
    return { ...m, content: JSON.stringify({ ...result, records }) };
  });
}

// Only expose aliases for evidence records present in this provider request.
// Include the evidence index so matching UUID prefixes never alias one another.
export function analysisReferences(
  input: ChatMessage[],
  evidence: { id: string; calculation?: unknown }[],
  read: Set<string>,
) {
  const codes = new Map<string, string>();
  const aliases = new Map<string, string>();
  evidence.forEach((e, i) => {
    if (read.has(e.id)) codes.set(e.id, 'e_r' + e.id.slice(2, 10) + '_' + (i + 1));
  });
  if (!codes.size) return { messages: input, aliases };
  const messages = input.map((m) => {
    if (m.role !== 'tool') return m;
    const result = JSON.parse(m.content);
    if (!Array.isArray(result.records)) return m;
    for (const row of result.records) {
      const code = codes.get(row.id);
      if (!code) continue;
      aliases.set(code, row.id);
      row.id = code;
    }
    return { ...m, content: JSON.stringify(result) };
  });
  return { messages, aliases };
}

/** Replace only complete, older batches in the provider view. Keep the last
 * assistant/tool group intact, so the next cursor and pending question survive. */
export function rollingView(messages: ChatMessage[], rows: Evidence[], cap: number) {
  let boundary = messages.length - 1;
  while (boundary >= 0 && !(messages[boundary]!.role === 'assistant' && messages[boundary]!.toolCalls?.length))
    boundary--;
  if (boundary < 0) return;
  const prefix = messages.slice(0, boundary);
  if (!prefix.some((m) => m.role === 'tool')) return;
  const user = prefix.find((m) => m.role === 'user'),
    system = prefix.find((m) => m.role === 'system');
  if (!user || !system) return;
  const latest = messages.slice(boundary);
  const keep = new Set(
    latest.flatMap((m) =>
      m.role === 'tool' ? (JSON.parse(m.content).records ?? []).map((e: Evidence) => e.id) : [],
    ),
  );
  const earlier = rows.filter((e) => !keep.has(e.id));
  if (!earlier.length) return;
  // Preserve the link to the exact stored evidence even when the text is shortened.
  const info = JSON.parse(user.content);
  const sources = Array.from(new Set(rows.map((e) => e.sourceId)));
  const notes = readExcerpts(messages, earlier, cap).map((e) => [
    e.id,
    sources.indexOf(e.sourceId),
    e.page ?? e.paragraph,
    e.text,
  ]);
  const matches = prefix
    .filter((m) => m.role === 'tool' && m.name === 'web_search')
    .flatMap((m) => JSON.parse(m.content).matches ?? []);
  const input = {
    ...info,
    previousResearch: undefined,
    conversationSummary: undefined,
    sourceIndex: sources,
    readNotes: notes,
    ...(matches.length
      ? {
          webResults: matches.map(({ index, title }: { index: number; title: string }) => [
            index,
            title.slice(0, 20),
          ]),
        }
      : {}),
  };
  return [
    {
      ...system,
      content: system.content + ' readNotes为已读节选数组[id,来源下标,页或段,原文]，仅据可见内容判断。',
    },
    { ...user, content: JSON.stringify(input) },
    ...latest,
  ];
}

export function readExcerpts(messages: ChatMessage[], rows: Evidence[], cap: number) {
  const queries = new Map<string, string[]>();
  for (const message of messages) {
    for (const call of message.toolCalls ?? []) {
      const { sourceId, query } = call.arguments;
      if (typeof sourceId === 'string' && typeof query === 'string' && query.trim() && query.length <= 100) {
        const terms = queries.get(sourceId) ?? [];
        terms.unshift(query.trim());
        queries.set(sourceId, terms);
      }
    }
  }
  return rows.map((e) => {
    const text = e.text.toLowerCase();
    const term = queries.get(e.sourceId)?.find((q) => text.includes(q.toLowerCase()));
    return {
      id: e.id,
      sourceId: e.sourceId,
      page: e.locator.page,
      paragraph: e.locator.start,
      text: excerpt(visibleText(e), cap, term),
    };
  });
}
