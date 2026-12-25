import type { ChatMessage } from '../types.js';
import { object, recentTurnLimit, type Evidence, type ResearchResult } from './contracts.js';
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

function turnContext(run: ResearchResult, latest: boolean) {
  const cited = new Set(run.citedEvidenceIds);
  const fragments = run.sources.flatMap(({ id }) =>
    run.evidence.filter((e) => e.sourceId === id && !e.calculation)
      .flatMap((e, i) => cited.has(e.id) ? [{ sourceId: id, fragment: i + 1 }] : []),
  );
  return {
    goal: excerpt(run.task.goal, latest ? 400 : 150),
    answer: excerpt(run.answer, latest ? 1400 : 350),
    status: run.task.status,
    fragments: fragments.slice(0, latest ? 6 : 2),
  };
}

export async function recentContext(store: ResearchStore, previous: ResearchResult) {
  const ids = [previous.runId];
  const earlierTurns = [];
  for (const id of (previous.recentResearch ?? []).slice(0, recentTurnLimit - 1)) {
    // Older summaries are optional hints, never sources. Reopen within this
    // session and require identical grants and immutable material identities.
    const run = await store.loadSummary(id).catch(() => undefined);
    if (!run || JSON.stringify(run.sources) !== JSON.stringify(previous.sources)) continue;
    ids.push(id);
    earlierTurns.push(turnContext(run, false));
  }
  return { ids, context: { ...turnContext(previous, true), earlierTurns } };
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
    messages.map((m) => m === user ? { ...user, content: JSON.stringify({ ...input, previousResearch }) } : m);
  return { context, reduced: replace(context), omitted: replace(undefined) };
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
      text: excerpt(e.text, cap, term),
    };
  });
}
