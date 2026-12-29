import type { WebGrant, WebHit } from '../../agent-runtime/src/research/contracts.js';
import { validGrant } from '../../agent-runtime/src/research/web-tools.js';
export type Observation = { id: string; question: string; createdAt: string; version: number };
export type TextNote = { title: string; text: string };
export type ExploreInput = {
  observationId: string;
  expectedVersion: number;
  mode: 'frame' | 'verify';
  strategy?: 'single' | 'roles';
  baseline?: Ref;
  notes: TextNote[];
  web?: WebGrant;
  priorJobId?: string;
};
export type Signal = {
  subject: string;
  basis: string;
  period: string;
  supports: string;
  weakens: string;
  ifMissing: string;
};
export type Passage = {
  id: string;
  sourceId: string;
  kind: 'note' | 'web' | 'filing';
  title: string;
  text: string;
  hash: string;
  start: number;
  fetchedAt: string;
  publishedAt?: string;
  url?: string;
  symbol?: string;
  chunkId?: string;
};
export type Ref = { passageId: string; quote: string };
// Monetary values travel as exact decimal strings. The corresponding Ref
// fields identify their originals; a blocked comparison has no amount pair.
type PeriodAmount = { period: string; amount: string };
export type Comparison = {
  direction: 'supports' | 'weakens' | 'flat' | 'not-comparable' | 'insufficient';
  reason: string;
  previous?: Ref;
  current?: Ref;
  conflict?: Ref;
  conflictPeriod?: 'previous' | 'current';
  amounts?: {
    unit: string;
    previous: PeriodAmount;
    current: PeriodAmount;
    delta: string;
    percent: string | null;
  };
};
export type ObservationCheck = {
  version: number;
  nextCheck: string;
  checkedAt: string;
  resolvedGaps: string[];
};
export type Finding = {
  id: string;
  attribution: 'issuer' | 'customer' | 'other' | 'unknown';
  inference: string;
  refs: Ref[];
};
export type Role = 'industry' | 'business' | 'challenge';
export type RoleResult = { role: Role; findings: Finding[]; hypothesis: string; gaps: string[] };
export type Brief = {
  decision: 'hypothesis' | 'investigate' | 'defer';
  claim?: string;
  reviewNote?: string;
  signalWarning?: string;
  calculation?: {
    label: string;
    expression: string;
    refs: Ref[];
    breakdown?: {
      period: string;
      unit: string;
      received: string;
      expenses: { name: string; amount: string }[];
      balance: string;
    };
  };
  focus: string;
  alternative: string;
  rationale: string;
  pro: string[];
  contra: string[];
  signal: Signal;
  gaps: string[];
  suggestedQueries?: { buyer: string; seller: string };
};
export type ExploreState = {
  stage: 'frame' | 'collect' | 'single' | Role | 'synthesis' | 'done';
  comparison?: Comparison;
  // Read-only check of the user's own receipts when no model draft was kept.
  localCheck?: string;
  context?: Ref[];
  passages: Passage[];
  roles: Partial<Record<Role, RoleResult>>;
  brief?: Brief;
  collection?: {
    hits?: WebHit[];
    pages: { index: number; text: string; fetchedAt: string; truncated: boolean }[];
    failed: number[];
    attempts?: number[];
    frozen: boolean;
  };
  change?: 'new' | 'restated' | 'not-comparable' | 'missing' | 'unchanged';
  materialKey?: string;
  outcome?: 'unchanged' | 'insufficient' | 'draft';
};
export type ObservationVersion = {
  observationId: string;
  version: number;
  jobId: string;
  confirmedAt: string;
  view: string;
  signal: Signal;
  nextCheck: string;
  horizonMonths: 12 | 24;
  gaps: string[];
};
export type DecisionInput = { jobId: string; expectedVersion: number } & (
  | { decision: 'reject' }
  | { decision: 'accept'; edit: Pick<ObservationVersion, 'view' | 'signal' | 'nextCheck' | 'horizonMonths'> }
);

export function fields(value: unknown, keys: string[]): Record<string, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((k) => !keys.includes(k))
  )
    throw Error('Invalid observation fields');
  return value as Record<string, unknown>;
}
export function requiredText(value: unknown, limit = 4000): string {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > limit ||
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)
  )
    throw Error('Invalid observation text');
  return value.trim();
}
export function parseNotes(value: unknown): TextNote[] {
  if (!Array.isArray(value) || value.length > 2) throw Error('Invalid observation notes');
  let bytes = 0;
  return value.map((raw) => {
    const note = fields(raw, ['title', 'text']);
    const title = requiredText(note.title, 100);
    // Excerpt locations refer to the submitted string, including CRLF and leading space.
    const normalized = requiredText(note.text, 16000).replace(/\r\n?/g, '\n');
    const text = note.text as string;
    bytes += Buffer.byteLength(text, 'utf8');
    if (bytes > 16000 || normalized.split(/\n[\t ]*\n+/).length > 64)
      throw Error('Invalid observation note length');
    return { title, text };
  });
}
export function parseSignal(raw: unknown): Signal {
  const keys = ['subject', 'basis', 'period', 'supports', 'weakens', 'ifMissing'];
  const data = fields(raw, keys);
  return Object.fromEntries(keys.map((k) => [k, requiredText(data[k], 500)])) as Signal;
}
export function parseExplore(value: unknown): ExploreInput {
  const data = fields(value, [
    'observationId',
    'expectedVersion',
    'mode',
    'notes',
    'web',
    'priorJobId',
    'strategy',
    'baseline',
  ]);
  const { observationId, expectedVersion, mode, web, priorJobId, strategy } = data;
  if (
    typeof observationId !== 'string' ||
    !/^obs_[a-zA-Z0-9_-]{1,80}$/.test(observationId) ||
    typeof expectedVersion !== 'number' ||
    !Number.isSafeInteger(expectedVersion) ||
    expectedVersion < 0 ||
    !['frame', 'verify'].includes(String(mode)) ||
    typeof mode !== 'string' ||
    (strategy !== undefined && strategy !== 'single' && strategy !== 'roles') ||
    (priorJobId !== undefined &&
      (typeof priorJobId !== 'string' || !/^j_[a-zA-Z0-9_-]{1,90}$/.test(priorJobId))) ||
    (web !== undefined && !validGrant(web))
  )
    throw Error('Invalid observation input');
  const notes = parseNotes(data.notes);
  if (mode === 'frame' && (notes.length || web || expectedVersion || priorJobId || strategy))
    throw Error('Invalid frame inputs');
  let baseline: Ref | undefined;
  if (data.baseline !== undefined) {
    if (mode !== 'verify' || !priorJobId || !expectedVersion) throw Error('Invalid observation baseline');
    const ref = fields(data.baseline, ['passageId', 'quote']);
    baseline = { passageId: requiredText(ref.passageId, 200), quote: requiredText(ref.quote, 1000) };
  }
  return {
    observationId,
    expectedVersion,
    mode: mode as ExploreInput['mode'],
    notes,
    ...(web ? { web } : {}),
    ...(priorJobId ? { priorJobId } : {}),
    ...(strategy ? { strategy } : {}),
    ...(baseline ? { baseline } : {}),
  };
}
