import { mkdir, lstat, open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { resolve, join } from 'node:path';
import { atomicText } from '../atomic-file.js';
import { inputBudget, validModelBudget } from '../limits.js';
import { ceilings, modes } from './planning.js';
import {
  fileKinds,
  object,
  integer,
  recentTurnLimit,
  validResearchId,
  validWebOrigin,
  validateTask,
  type Source,
  type Evidence,
  type ResearchCheckpoint,
  type ResearchResult,
} from './contracts.js';
import { contentHash, maxMaterialBytes, maxChunks } from './evidence.js';
import { validGrant, validHits } from './web-tools.js';
import { calculateTable, validSheets } from './table-tools.js';
import { replayAnalysis, operation } from './analysis.js';
import { reportFields } from './report.js';
import { summaryView, validHistory } from './context.js';
const unavailable = () => Error('Invalid or unavailable research snapshot');
export function validateMaterials(sources: Source[], evidence: Evidence[], sessionId: string): void {
  if (
    !Array.isArray(sources) ||
    sources.filter(s=>!s.pageSnapshot).length > 4 || sources.filter(s=>s.pageSnapshot).length > 3 ||
    !Array.isArray(evidence) ||
    evidence.length > maxChunks+48+modes.deep.maxToolCalls ||
    evidence.filter(e=>e.calculation).length>modes.deep.maxToolCalls ||
    evidence.filter(e=>!e.calculation&&!sources.find(s=>s.id===e.sourceId)?.pageSnapshot).length>maxChunks ||
    new Set(sources.map((s) => s.id)).size !== sources.length ||
    new Set(evidence.map((e) => e.id)).size !== evidence.length
  )
    throw unavailable();
  let bytes = 0,
    pasted = 0;
  for (const s of sources) {
    if (
      !object(s) ||
      s.version !== 1 ||
      !validResearchId(s.id, 'src') ||
      s.sessionId !== sessionId ||
      (s.kind !== 'user_text' && !fileKinds.includes(s.kind)) ||
      (s.web !== undefined && (s.kind !== 'user_text' || !validWebOrigin(s.web))) ||
      (s.sheets!==undefined&&(!['xlsx','csv'].includes(s.kind)||!validSheets(s.sheets))) ||
      (s.pageSnapshot!==undefined&&(s.pageSnapshot!==true||!s.web)) ||
      s.revision !== 1 ||
      typeof s.title !== 'string' ||
      s.title.length > 100 ||
      !Number.isFinite(Date.parse(s.fetchedAt)) ||
      !/^[a-f0-9]{64}$/.test(s.hash)
    )
      throw unavailable();
    if (
      s.kind !== 'user_text' &&
      (!/^[a-f0-9]{64}$/.test(s.fileHash ?? '') ||
        !Array.isArray(s.warnings) ||
        !s.warnings.every((w) => typeof w === 'string'))
    )
      throw unavailable();
    const pages: number[] = [];
    const rows = evidence.filter((e) => e.sourceId === s.id&&!e.calculation);
    for(const e of evidence.filter(e=>e.sourceId===s.id&&e.calculation)){
      const calc=e.calculation!;
      const derived=operation(calc.name);
      if(derived?calc.inputs?.[0]?.id!==s.id:(!s.sheets||calc.inputs!==undefined))throw unavailable();
      if(!validResearchId(e.id,'e')||e.sourceHash!==s.hash||e.version!==1||
        e.text!==(derived?replayAnalysis(sources,evidence,calc):calculateTable(s,calc.name,calc.args)))throw unavailable();
    }
    if (!rows.length) throw unavailable();
    let paragraph = 1,
      offset = 0,
      text = '',
      parts: string[] = [];
    for (const e of rows) {
      const l = e.locator;
      if (
        !object(e) ||
        e.version !== 1 ||
        !validResearchId(e.id, 'e') ||
        e.sourceHash !== s.hash ||
        !object(l) ||
        l.kind !== 'paragraph' ||
        !integer(l.start) ||
        l.start < 1 ||
        l.end !== l.start ||
        !integer(l.charStart) ||
        !integer(l.charEnd) ||
        typeof e.text !== 'string' ||
        !e.text ||
        Buffer.byteLength(e.text) > 1500
      )
        throw unavailable();
      if (l.start === paragraph + 1) {
        parts.push(text);
        text = '';
        paragraph++;
        offset = 0;
      }
      if (s.kind === 'pdf') {
        if (!integer(l.page) || l.page! < 1 || l.page! > 100) throw unavailable();
        if (offset === 0) {
          if (l.page! <= (pages.at(-1) ?? 0)) throw unavailable();
          pages.push(l.page!);
        } else if (l.page !== pages.at(-1)) throw unavailable();
      } else if (l.page !== undefined) throw unavailable();
      if (l.start !== paragraph || l.charStart !== offset || l.charEnd !== offset + Array.from(e.text).length)
        throw unavailable();
      text += e.text;
      offset = l.charEnd;
    }
    parts.push(text);
    const size = Buffer.byteLength(parts.join('\n\n'));
    if(s.pageSnapshot&&(size>16000||parts.length!==1))throw unavailable();
    if (!s.pageSnapshot&&s.kind === 'user_text' && (parts.length > 64 || (pasted += size) > 16000)) throw unavailable();
    if(!s.pageSnapshot)bytes += size;
    if (contentHash(s, parts, pages) !== s.hash) throw unavailable();
  }
  if (bytes > maxMaterialBytes || evidence.some((e) => !sources.some((s) => s.id === e.sourceId)))
    throw unavailable();
}
function validateUsage(v: unknown, models?: number) {
  if (
    !object(v) ||
    v.source !== 'provider' ||
    !['inputTokens', 'outputTokens', 'totalTokens', 'reportedRequests', 'unknownRequests'].every((k) =>
      integer(v[k]),
    ) ||
    (models !== undefined && v.reportedRequests + v.unknownRequests !== models)
  )
    throw unavailable();
}
function validRecentResearch(ids: unknown, runId: string): boolean {
  return ids === undefined || (
    Array.isArray(ids) && ids.length <= recentTurnLimit && new Set(ids).size === ids.length &&
    ids.every((id) => id !== runId && validResearchId(id, 'r'))
  );
}
export function validateResearchResult(value: unknown): ResearchResult {
  if (
    !object(value) ||
    value.version !== 1 ||
    value.kind !== 'research' ||
    !validResearchId(value.sessionId, 's') ||
    !validResearchId(value.runId, 'r') ||
    !validRecentResearch(value.recentResearch, value.runId) ||
    typeof value.answer !== 'string' ||
    value.answer.length > 100000 ||
    !Array.isArray(value.warnings) ||
    !value.warnings.every((w: unknown) => typeof w === 'string') ||
    !Array.isArray(value.analyses) ||
    value.analyses.length ||
    !Array.isArray(value.artifacts) ||
    value.artifacts.length ||
    typeof value.resumable !== 'boolean' ||
    !Array.isArray(value.citedEvidenceIds) ||
    !value.citedEvidenceIds.every(
      (id: unknown) => typeof id === 'string' && value.evidence?.some((e: Evidence) => e.id === id),
    )
  )
    throw unavailable();
  const task = validateTask(value.task);
  if (task.sessionId !== value.sessionId || task.status === 'running') throw unavailable();
  if (value.claims !== undefined) {
    if (!Array.isArray(value.claims) || !value.claims.length) throw unavailable();
    for (const claim of value.claims) {
      if (
        !object(claim) || typeof claim.text !== 'string' || !claim.text.trim() ||
        !Array.isArray(claim.evidenceIds) || new Set(claim.evidenceIds).size !== claim.evidenceIds.length ||
        (task.status === 'completed' && !claim.evidenceIds.length)
      ) throw unavailable();
    }
    const fields = reportFields(value.claims);
    if (
      value.answer !== fields.answer ||
      JSON.stringify(value.citedEvidenceIds) !== JSON.stringify(fields.citedEvidenceIds)
    ) throw unavailable();
  }
  validateLimits(task);
  validateMaterials(value.sources, value.evidence, value.sessionId);
  validateGrants(task, value.sources);
  if (!validHistory(value.conversationSummary, value.sessionId, value.sources)) throw unavailable();
  validateUsage(value.tokenUsage, task.budget.models);
  return value as ResearchResult;
}
function validateGrants(task: ResearchCheckpoint['task'], sources: Source[]) {
  const ids = sources.map((s) => s.id).sort();
  if (
    JSON.stringify([...task.sourceIds].sort()) !== JSON.stringify(ids) ||
    JSON.stringify([...task.resourceIds].sort()) !== JSON.stringify(ids) ||
    task.allowedCapabilities[0] !== 'text' ||
    new Set(task.allowedCapabilities).size!==task.allowedCapabilities.length ||
    task.allowedCapabilities.some(id=>!['text','documents','tables','web','analysis'].includes(id)) ||
    task.allowedCapabilities.includes('tables')!==sources.some(s=>!!s.sheets) ||
    task.allowedCapabilities.includes('web')!==(task.web!==undefined) ||
    (task.web!==undefined&&!validGrant(task.web))
  )
    throw unavailable();
}
function validateLimits(task: ResearchCheckpoint['task']) {
  for (const [key, ceiling] of Object.entries(ceilings(task.depth))) {
    const n = task.limits[key as keyof typeof task.limits];
    if (!integer(n) || n < 1 || n > ceiling) throw unavailable();
  }
  if (
    !validModelBudget(task.limits) ||
    task.budget.models > task.limits.maxModelRequests ||
    task.budget.tools > task.limits.maxToolCalls ||
    task.budget.http > task.limits.maxHttpRequests
  )
    throw unavailable();
}
async function directory(base: string, parts: string[], create: boolean) {
  let path = resolve(base);
  if (create) await mkdir(path, { recursive: true, mode: 0o700 });
  if (!(await lstat(path)).isDirectory() || (await lstat(path)).isSymbolicLink()) throw unavailable();
  for (const part of parts) {
    if (!/^[a-zA-Z0-9_.-]+$/.test(part) || part === '.' || part === '..') throw unavailable();
    path = join(path, part);
    if (create)
      await mkdir(path, { mode: 0o700 }).catch((e) => {
        if (e.code !== 'EEXIST') throw e;
      });
    const stat = await lstat(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw unavailable();
  }
  return path;
}
export async function readResearchJson(base: string, parts: string[], max = 14_000_000): Promise<unknown> {
  const filename = parts.at(-1)!;
  if (!/^[a-zA-Z0-9_-]+\.json$/.test(filename)) throw unavailable();
  const dir = await directory(base, parts.slice(0, -1), false);
  const path = join(dir, filename);
  // Windows lacks O_NOFOLLOW. Check the leaf and verify the opened file still matches.
  const entry = constants.O_NOFOLLOW ? undefined : await lstat(path);
  if (entry && !entry.isFile()) throw unavailable();
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await file.stat();
    if (entry && (entry.dev !== stat.dev || entry.ino !== stat.ino)) throw unavailable();
    if (!stat.isFile() || stat.size > max) throw unavailable();
    const bytes = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== stat.size) throw unavailable();
    return JSON.parse(bytes.subarray(0, bytesRead).toString('utf8'));
  } finally {
    await file.close();
  }
}
export class ResearchStore {
  constructor(
    readonly base: string,
    readonly sessionId: string,
  ) {
    if (!validResearchId(sessionId, 's')) throw unavailable();
  }
  private async write(runId: string, name: string, value: unknown) {
    if (!validResearchId(runId, 'r')) throw unavailable();
    const dir = await directory(
      this.base,
      ['research', this.sessionId, ...(runId === 'r_session_index' ? [] : [runId])],
      true,
    );
    await atomicText(join(dir, `${name}.json`), JSON.stringify(value), { sync: true, mode: 0o600 });
  }
  async saveCheckpoint(state: ResearchCheckpoint): Promise<void> {
    if (state.task.sessionId !== this.sessionId) throw unavailable();
    await this.write(state.runId, 'checkpoint', state);
  }
  async loadCheckpoint(runId: string): Promise<ResearchCheckpoint> {
    if (!validResearchId(runId, 'r')) throw unavailable();
    const cp = await readResearchJson(this.base, ['research', this.sessionId, runId, 'checkpoint.json']);
    if (
      !object(cp) ||
      cp.version !== 1 ||
      cp.kind !== 'research' ||
      cp.runId !== runId ||
      !validRecentResearch(cp.recentResearch, runId) ||
      cp.closed !== false ||
      cp.resumedBy ||
      !Array.isArray(cp.lineage) ||
      cp.lineage.length > 32 ||
      new Set(cp.lineage).size !== cp.lineage.length ||
      !cp.lineage.every((id: unknown) => validResearchId(id, 'r')) ||
      cp.lineage.at(-1) !== runId
    )
      throw unavailable();
    const task = validateTask(cp.task);
    if (task.sessionId !== this.sessionId) throw unavailable();
    validateLimits(task);
    validateGrants(task, cp.sources);
    validateMaterials(cp.sources, cp.evidence, this.sessionId);
    validateUsage(cp.tokenUsage, task.budget.models);
    if (
      task.budget.models >= task.limits.maxModelRequests ||
      task.budget.elapsedMs + task.budget.reservedMs >= task.limits.runTimeoutMs ||
      JSON.stringify(cp.capabilityVersions)!==JSON.stringify(Object.fromEntries(task.allowedCapabilities.map(id=>[id,1]))) ||
      (cp.webHits!==undefined&&(!task.web||!validHits(task.web,cp.webHits))) ||
      !Array.isArray(cp.messages) ||
      !cp.messages.every(
        (m: unknown) =>
          object(m) &&
          ['system', 'user', 'assistant', 'tool'].includes(m.role) &&
          typeof m.content === 'string',
      ) ||
      !Array.isArray(cp.cache) ||
      !Array.isArray(cp.noProgress) ||
      !Array.isArray(cp.completedCalls) ||
      (cp.pending && (!object(cp.pending) || !['models', 'tools'].includes(cp.pending.kind)))
    )
      throw unavailable();
    const validRead = (value: unknown) => {
      if (!object(value)) throw unavailable();
      if (value.error !== undefined) {
        if (typeof value.error !== 'string' || Object.keys(value).length !== 1) throw unavailable();
        return;
      }
      if (
        !Array.isArray(value.records) ||
        value.records.length > 2 ||
        typeof value.hasMore !== 'boolean' ||
        !(value.nextCursor === null || typeof value.nextCursor === 'string')
      )
        throw unavailable();
      for (const record of value.records)
        if (!cp.evidence.some((e: Evidence) => JSON.stringify(e) === JSON.stringify(record)))
          throw unavailable();
    };
    for (const entry of cp.cache) {
      if (
        !Array.isArray(entry) ||
        entry.length !== 2 ||
        typeof entry[0] !== 'string' ||
        !/^[a-f0-9]{64}$/.test(entry[0])
      )
        throw unavailable();
      validRead(entry[1]);
    }
    for (const entry of cp.completedCalls) {
      if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string') throw unavailable();
      validRead(entry[1]);
    }
    for (const m of cp.messages) if (m.role === 'tool') validRead(JSON.parse(m.content));
    for (const entry of cp.noProgress)
      if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || !integer(entry[1]))
        throw unavailable();
    if (cp.terminalResult && !validateResearchResult(cp.terminalResult).resumable) throw unavailable();
    await this.verifyLineage(cp as ResearchCheckpoint);
    return cp as ResearchCheckpoint;
  }
  async verifyLineage(cp: ResearchCheckpoint): Promise<void> {
    if (
      cp.version !== 1 ||
      cp.kind !== 'research' ||
      !Array.isArray(cp.lineage) ||
      !cp.lineage.length ||
      cp.lineage.at(-1) !== cp.runId
    )
      throw unavailable();
    validateTask(cp.task);
    validateLimits(cp.task);
    validateMaterials(cp.sources, cp.evidence, this.sessionId);
    validateGrants(cp.task, cp.sources);
    if (!validHistory(cp.conversationSummary, this.sessionId, cp.sources)) throw unavailable();
    if (cp.conversationSummary) {
      const user = cp.messages.find(m => m.role === 'user');
      if (!user || JSON.stringify(JSON.parse(user.content).conversationSummary) !== JSON.stringify(summaryView(cp.conversationSummary)))
        throw unavailable();
    }
    if (cp.terminalResult && JSON.stringify(cp.terminalResult.conversationSummary) !== JSON.stringify(cp.conversationSummary))
      throw unavailable();
    validateUsage(cp.tokenUsage, cp.task.budget.models);
    let child = cp;
    for (let i = cp.lineage.length - 2; i >= 0; i--) {
      const id = cp.lineage[i]!;
      if (!validResearchId(id, 'r')) throw unavailable();
      const parent = (await readResearchJson(this.base, [
        'research',
        this.sessionId,
        id,
        'checkpoint.json',
      ])) as ResearchCheckpoint;
      if (
        !object(parent) ||
        parent.version !== 1 ||
        parent.kind !== 'research' ||
        parent.runId !== id ||
        parent.resumedBy !== child.runId ||
        parent.task.id !== cp.task.id ||
        parent.task.depth !== cp.task.depth ||
        parent.task.sessionId !== this.sessionId ||
        JSON.stringify(parent.lineage) !== JSON.stringify(cp.lineage.slice(0, i + 1))
      )
        throw unavailable();
      validateTask(parent.task);
      validateLimits(parent.task);
      validateMaterials(parent.sources, parent.evidence, this.sessionId);
      validateGrants(parent.task, parent.sources);
      validateUsage(parent.tokenUsage, parent.task.budget.models);
      if (
        JSON.stringify(parent.sources)!==JSON.stringify(child.sources.slice(0,parent.sources.length)) ||
        JSON.stringify(parent.evidence)!==JSON.stringify(child.evidence.slice(0,parent.evidence.length)) ||
        child.sources.slice(parent.sources.length).some(s=>!parent.task.web||!s.pageSnapshot) ||
        child.evidence.slice(parent.evidence.length).some(e=>!e.calculation&&parent.task.sourceIds.includes(e.sourceId)) ||
        JSON.stringify(parent.task.web)!==JSON.stringify(child.task.web) ||
        (parent.webHits!==undefined&&JSON.stringify(parent.webHits)!==JSON.stringify(child.webHits)) ||
        JSON.stringify(parent.recentResearch) !== JSON.stringify(cp.recentResearch) ||
        JSON.stringify(parent.conversationSummary) !== JSON.stringify(cp.conversationSummary) ||
        JSON.stringify(parent.capabilityVersions) !== JSON.stringify(cp.capabilityVersions) ||
        parent.task.goal !== cp.task.goal
      )
        throw unavailable();
      for (const k of ['models', 'tools', 'http'] as const)
        if (child.task.budget[k] < parent.task.budget[k]) throw unavailable();
      if (child.task.budget.elapsedMs < parent.task.budget.elapsedMs + parent.task.budget.reservedMs)
        throw unavailable();
      for (const k of Object.keys(ceilings(parent.task.depth)) as (keyof typeof parent.task.limits)[])
        if (child.task.limits[k] > parent.task.limits[k]) throw unavailable();
      if (inputBudget(child.task.limits).maxInputTokens > inputBudget(parent.task.limits).maxInputTokens)
        throw unavailable();
      for (const k of [
        'inputTokens',
        'outputTokens',
        'totalTokens',
        'reportedRequests',
        'unknownRequests',
      ] as const)
        if (child.tokenUsage[k] < parent.tokenUsage[k]) throw unavailable();
      child = parent;
    }
  }
  /** Complete durable terminal intent and session index; never invokes a model. */
  async reconcile(runId: string): Promise<ResearchResult> {
    let result: ResearchResult;
    try {
      result = await this.loadSummary(runId);
    } catch {
      const cp = (await readResearchJson(this.base, [
        'research',
        this.sessionId,
        runId,
        'checkpoint.json',
      ])) as ResearchCheckpoint;
      if (!object(cp) || cp.runId !== runId || !cp.terminalResult) throw unavailable();
      await this.verifyLineage(cp);
      result = validateResearchResult(cp.terminalResult);
      if (
        result.runId !== runId ||
        result.sessionId !== this.sessionId ||
        JSON.stringify(result.sources) !== JSON.stringify(cp.sources) ||
        JSON.stringify(result.evidence) !== JSON.stringify(cp.evidence)
      )
        throw unavailable();
    }
    await this.finish(result);
    return result;
  }
  async finish(result: ResearchResult): Promise<void> {
    validateResearchResult(result);
    if (result.sessionId !== this.sessionId) throw unavailable();
    await this.write(result.runId, 'run-summary', result);
    await this.write('r_session_index', 'session', { version: 1, latestRunId: result.runId });
  }
  async loadLatest(): Promise<ResearchResult | undefined> {
    let index;
    try {
      index = await readResearchJson(this.base, ['research', this.sessionId, 'session.json']);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw e;
    }
    if (!object(index) || index.version !== 1 || !validResearchId(index.latestRunId, 'r'))
      throw unavailable();
    return this.loadSummary(index.latestRunId);
  }
  async loadSummary(runId: string): Promise<ResearchResult> {
    if (!validResearchId(runId, 'r')) throw unavailable();
    const result = validateResearchResult(
      await readResearchJson(this.base, ['research', this.sessionId, runId, 'run-summary.json']),
    );
    if (result.runId !== runId || result.sessionId !== this.sessionId) throw unavailable();
    return result;
  }
}
