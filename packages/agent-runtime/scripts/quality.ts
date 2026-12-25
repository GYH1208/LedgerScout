/** Explicit paid evaluation only. Keep credentials, raw traces and source text out of the portable report. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fixtures, type Fixture } from './quality-cases.js';
import { assess, type Sample } from './quality-score.js';
import { loadModelConfig, workspaceRoot, createDeepSeekRequest } from '../src/model.js';
import { runResearch } from '../src/research/runtime.js';
import type { ChatMessage } from '../src/types.js';

const revision = '3cc1855bfa2317800ff3b344bdcfd751e47a68b1';
const mode = process.argv[2];
if (!['--baseline', '--candidate', '--check'].includes(mode ?? ''))
  throw Error('Choose --baseline or --candidate (uses DeepSeek credits), or --check (offline)');
const root = join(workspaceRoot, 'runtime-results', 'quality', 'research-v03');
await mkdir(root, { recursive: true });
const cases = await fixtures();
const cohort = createHash('sha256').update(JSON.stringify(cases)).digest('hex');
const baseline = mode === '--baseline';
type Report = { cohort: string; model: string; revision: string; rows: Sample[] };
async function readReport(file: string): Promise<Report> {
  const report: Report = JSON.parse(await readFile(join(root, file), 'utf8'));
  if (
    report.cohort !== cohort ||
    !report.model ||
    report.rows.length !== cases.length ||
    cases.some(
      (c, i) =>
        report.rows[i]?.id !== c.id ||
        report.rows[i]?.calc !== !!c.calc ||
        report.rows[i]?.targets !== c.targets.length,
    )
  )
    throw Error('Report does not match the fixed evaluation cohort');
  return report;
}
const prior = baseline ? undefined : await readReport('baseline.json');
if (prior && prior.revision !== revision) throw Error('Unexpected baseline revision');
if (mode === '--check' && prior) {
  const saved = await readReport('candidate.json');
  if (saved.model !== prior.model) throw Error('Reports use different models');
  const score = assess(saved.rows, prior.rows);
  console.log(JSON.stringify({ savedReportsOnly: true, model: saved.model, cohort, score }));
  process.exit(score.pass ? 0 : 1);
}
const config = loadModelConfig();
if (prior && prior.model !== config.model) throw Error('Configured model does not match the baseline');
const scratch = await mkdtemp(join(root, 'run-'));
const readGit = (...args: string[]) => execFileSync('git', args, { cwd: workspaceRoot, encoding: 'utf8' });
async function loadRevision() {
  // Only load tracked TS under the pinned runtime. Resolve workspace dependencies from the root.
  const path = 'packages/agent-runtime/src/';
  const files = readGit('ls-tree', '-r', '--name-only', revision, '--', path).trim().split(/\r?\n/);
  for (const file of files) {
    if (!file.startsWith(path) || !file.endsWith('.ts')) continue;
    const dest = join(scratch, file);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, readGit('show', revision + ':' + file));
  }
  const load = (file: string) => import(pathToFileURL(join(scratch, path, file)).href);
  return {
    run: (await load('research/runtime.ts')).runResearch as typeof runResearch,
    request: (await load('model.ts')).createDeepSeekRequest(config) as ReturnType<typeof createDeepSeekRequest>,
  };
}
function contains(text: string, key: string) {
  return /^\d/.test(key)
    ? (text.replace(/(?<=\d),(?=\d{3}\b)/g, '').match(/-?\d+(?:\.\d+)?/g) ?? []).some(
        (n) => Number(n) === Number(key),
      )
    : text.includes(key);
}
const { run, request } = baseline
  ? await loadRevision()
  : { run: runResearch, request: createDeepSeekRequest(config) };
let stop = false,
  invocations = 0;
async function runCase(c: Fixture) {
  const outputDirectory = join(scratch, c.id);
  const result = await run({
    input: c.input,
    texts: c.texts,
    outputDirectory,
    web: c.web,
    webReader: {
      search: async () => [
        { title: '授权材料', excerpt: '以正文为准', url: 'https://zh.wikipedia.org/?curid=123' },
      ],
      read: async () => ({ text: c.page!, fetchedAt: '2026-01-01T00:00:00.000Z', truncated: false }),
    },
    limits: { maxModelRequests: 6, maxToolCalls: 5 },
    request: async (r) => {
      if (stop || ++invocations > 100) {
        stop = true;
        throw Error('Evaluation request ceiling');
      }
      try {
        return await request(r);
      } catch (e) {
        stop = true;
        throw e;
      }
    },
  });
  const cp = JSON.parse(
    await readFile(
      join(outputDirectory, 'research', result.sessionId, result.runId, 'checkpoint.json'),
      'utf8',
    ),
  );
  const messages = cp.messages as ChatMessage[];
  const calls = messages.flatMap((m) => m.toolCalls ?? []);
  const names = calls.map((c) => c.name);
  const outputs = messages.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content));
  const ids = new Set(outputs.flatMap((v) => (v.records ?? []).map((e: { id: string }) => e.id)));
  const reads = result.evidence.filter((e) => ids.has(e.id));
  const support = (id: string, key: string) => {
    const e = reads.find((e) => e.id === id);
    if (!e) return false;
    if (!c.calc) return contains(e.text, key);
    return (
      e.calculation?.name === 'query_table' &&
      JSON.parse(e.text).rows.some(
        (row: { value: string | null }) => row.value !== null && Number(row.value) === Number(key),
      )
    );
  };
  const claims = result.claims ?? [];
  const valid = claims.filter(
    (cl) =>
      cl.evidenceIds.length &&
      cl.evidenceIds.every((id) => ids.has(id)) &&
      c.facts.filter((f) => contains(cl.text, f)).every((f) => cl.evidenceIds.some((id) => support(id, f))),
  ).length;
  const factsOK =
    c.facts.every(
      (f) =>
        contains(result.answer, f) &&
        claims.some((cl) => contains(cl.text, f) && cl.evidenceIds.some((id) => support(id, f))),
    ) && ['completed', 'partial'].includes(result.task.status);
  const numbers = result.answer.match(/-?\d+(?:\.\d+)?/g) ?? [];
  const correct = factsOK && numbers.length > 0 && numbers.every((n) => Number(n) === Number(c.facts[0]));
  const signatures = calls.map((call) => call.name + JSON.stringify(Object.entries(call.arguments).sort()));
  const repeats = signatures.length - new Set(signatures).size;
  const row = {
    id: c.id,
    toolOK:
      calls.length > 0 &&
      names.every((n) => c.allowed.includes(n)) &&
      c.required.every((n) => names.includes(n)) &&
      outputs.length === calls.length &&
      outputs.every((v) => !v.error),
    factsOK,
    calc: !!c.calc,
    correct,
    claims: claims.length,
    valid,
    targets: c.targets.length,
    hits: c.targets.filter((t) => reads.some((e) => support(e.id, t))).length,
    calls: calls.length,
    repeats,
    tokens: result.tokenUsage.totalTokens,
    unknown: result.tokenUsage.unknownRequests,
    status: result.task.status,
    tools: names,
    models: result.task.budget.models,
    answer: result.answer.slice(0, 300),
  };
  console.log(c.id, row.status, row.tokens, names.join(','), row.factsOK ? 'ok' : row.answer);
  return row;
}
try {
  const rows: Sample[] = [];
  for (let i = 0; i < cases.length; i += 2) {
    rows.push(...(await Promise.all(cases.slice(i, i + 2).map(runCase))));
    if (stop) throw Error('Provider unavailable or quota exceeded. No passing evaluation produced.');
  }
  const score = assess(rows, prior?.rows ?? []);
  const report = {
    revision: baseline ? revision : readGit('rev-parse', 'HEAD').trim() + '+working-tree',
    model: config.model,
    cohort,
    at: new Date().toISOString(),
    rows,
    score: baseline ? undefined : score,
  };
  await writeFile(
    join(root, baseline ? 'baseline.json' : 'candidate.json'),
    JSON.stringify(report, null, 2) + '\n',
  );
  console.log(JSON.stringify(baseline ? { baseline: score.after, count: rows.length } : score));
  if (!baseline && !score.pass) process.exitCode = 1;
} finally {
  await rm(scratch, { recursive: true, force: true });
}
