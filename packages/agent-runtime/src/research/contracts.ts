import { isDepth } from './planning.js';
import type { Sheet } from './amount.js';
import type { RunStatus, ChatMessage } from '../types.js';
import type { RunResult } from '../runtime.js';
import type { BudgetLimits } from '../limits.js';
import type { ConversationSummary } from '../conversation.js';
export type { BudgetLimits } from '../limits.js';
export type TaskKind = 'research' | 'ethereum';
export const fileKinds = ['txt', 'markdown', 'pdf', 'docx', 'csv', 'xlsx'] as const;
export type FileInfo = { kind: (typeof fileKinds)[number]; fileHash: string; warnings: string[]; sheets?: Sheet[] };
export type WebOrigin = { url: string; provider: 'wiki' | 'brave'; retrievedAt: string };
export type TextInput = { title: string; text: string; web?: WebOrigin; file?: FileInfo & { pages?: string[] } };
export type Source = {
  version: 1;
  id: string;
  sessionId: string;
  kind: 'user_text' | FileInfo['kind'];
  title: string;
  fileHash?: string;
  sheets?: Sheet[];
  pageSnapshot?: true;
  web?: WebOrigin;
  warnings?: string[];
  fetchedAt: string;
  hash: string;
  revision: number;
};
export type Evidence = {
  version: 1;
  id: string;
  sourceId: string;
  sourceHash: string;
  calculation?: {name:string; args:Record<string,unknown>; inputs?:{id:string;hash:string}[]};
  locator: {
    kind: 'paragraph';
    page?: number;
    start: number;
    end: number;
    charStart: number;
    charEnd: number;
  };
  text: string;
};
export type Analysis = {
  version: 1;
  id: string;
  inputEvidenceIds: string[];
  operation: string;
  parameters: Record<string, unknown>;
  result: unknown;
};
export type Artifact = {
  version: 1;
  id: string;
  taskId: string;
  revision: number;
  hash: string;
  mediaType: string;
  evidenceIds: string[];
};
export type BudgetState = {
  models: number;
  tools: number;
  http: number;
  elapsedMs: number;
  reservedMs: number;
};
export type WebGrant = {provider:'wiki'|'brave';query:string};
export type WebHit = {title:string;url:string;excerpt:string};
export type Task = {
  depth?: import('./planning.js').Depth;
  assessment?: {resolved:boolean;sufficient:boolean;scope:'targeted'|'full';checks:string[];gaps:string[]};
  progress?: { read: number; total: number; computed: number; covered: number; compactions: number };
  web?: WebGrant;
  version: 1;
  id: string;
  sessionId: string;
  goal: string;
  sourceIds: string[];
  allowedCapabilities: string[];
  resourceIds: string[];
  expectedOutputs: string[];
  steps: { name: string; status: 'pending' | 'running' | 'completed' | 'skipped' }[];
  status: 'running' | RunStatus;
  limits: BudgetLimits;
  budget: BudgetState;
};
export type ResearchClaim = { text: string; evidenceIds: string[] };
export type ResearchDraft =
  | { claims: ResearchClaim[]; gaps: string[] }
  | { answer: string; evidenceIds: string[]; gaps: string[] };
export const recentTurnLimit = 3;
export type ResearchSummary = ConversationSummary & { version: 1; scope: string };
export type ResearchResult = {
  version: 1;
  kind: 'research';
  sessionId: string;
  runId: string;
  task: Task;
  answer: string;
  claims?: ResearchClaim[];
  recentResearch?: string[];
  conversationSummary?: ResearchSummary;
  citedEvidenceIds: string[];
  sources: Source[];
  evidence: Evidence[];
  analyses: Analysis[];
  artifacts: Artifact[];
  warnings: string[];
  tokenUsage: RunResult['tokenUsage'];
  resumeOf?: string;
  resumable: boolean;
};
export type ResearchCheckpoint = {
  version: 1;
  kind: 'research';
  runId: string;
  lineage: string[];
  recentResearch?: string[];
  conversationSummary?: ResearchSummary;
  task: Task;
  sources: Source[];
  evidence: Evidence[];
  messages: ChatMessage[];
  capabilityVersions: Record<string, number>;
  webHits?: WebHit[];
  cache: [string, unknown][];
  noProgress: [string, number][];
  completedCalls: [string, unknown][];
  pending?: { kind: 'models' | 'tools'; callId?: string };
  tokenUsage: RunResult['tokenUsage'];
  closed: boolean;
  resumedBy?: string;
  terminalResult?: ResearchResult;
};
export const object = (v: unknown): v is Record<string, any> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
export function validWebOrigin(value: unknown): value is WebOrigin {
  if (!object(value) || Object.keys(value).length !== 3 ||
      (value.provider !== 'wiki' && value.provider !== 'brave') ||
      typeof value.retrievedAt !== 'string' || !Number.isFinite(Date.parse(value.retrievedAt)) ||
      new Date(value.retrievedAt).toISOString() !== value.retrievedAt ||
      typeof value.url !== 'string' || value.url.length > 600 || !URL.canParse(value.url)) return false;
  const url = new URL(value.url);
  return url.protocol === 'https:' && !url.username && !url.password && url.href === value.url &&
    (value.provider !== 'wiki' || /^https:\/\/zh\.wikipedia\.org\/\?curid=\d+$/.test(value.url));
}
export const validResearchId = (v: unknown, prefix: string): v is string =>
  typeof v === 'string' && new RegExp(`^${prefix}_[a-zA-Z0-9_-]{1,78}$`).test(v);
export const integer = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) >= 0;
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
export function validateTask(value: unknown): Task {
  if (
    !object(value) ||
    value.version !== 1 ||
    !validResearchId(value.id, 't') ||
    !validResearchId(value.sessionId, 's') ||
    typeof value.goal !== 'string' ||
    (value.assessment!==undefined&&(!object(value.assessment)||typeof value.assessment.resolved!=='boolean'||typeof value.assessment.sufficient!=='boolean'||!['targeted','full'].includes(value.assessment.scope)||!strings(value.assessment.gaps)||!strings(value.assessment.checks)))||
    (value.depth !== undefined && !isDepth(value.depth)) ||
    (value.progress !== undefined &&
      (!object(value.progress) ||
        !['read', 'total', 'computed', 'covered', 'compactions'].every((key) => integer(value.progress[key])) ||
        value.progress.read > value.progress.total)) ||
    !strings(value.sourceIds) ||
    (value.progress && value.progress.covered > value.sourceIds.length) ||
    !strings(value.allowedCapabilities) ||
    !strings(value.resourceIds) ||
    !strings(value.expectedOutputs) ||
    !Array.isArray(value.steps) ||
    !value.steps.every(
      (s: unknown) =>
        object(s) &&
        typeof s.name === 'string' &&
        ['pending', 'running', 'completed', 'skipped'].includes(s.status),
    ) ||
    !['running', 'completed', 'partial', 'awaiting_user', 'failed', 'cancelled', 'exhausted'].includes(
      value.status,
    ) ||
    !object(value.limits) ||
    !object(value.budget) ||
    !['models', 'tools', 'http', 'elapsedMs', 'reservedMs'].every((k) => integer(value.budget[k]))
  )
    throw Error('Invalid research task version or resources');
  return value as Task;
}
