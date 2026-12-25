/** Explicitly paid runs. Never send evaluation labels, private sessions or an actual search request. */
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { contains, supports } from './v04-support.js';
import { cohort, type Case } from './v04-cases.js';
import { scoreV4, frozenCohort, type Observation } from './v04-score.js';
import { runResearch } from '../src/research/runtime.js';
import { loadModelConfig, createDeepSeekRequest, workspaceRoot } from '../src/model.js';
import { numericTokens } from '../src/research/verification.js';
import type { RequestModel } from '../src/types.js';
import type { ResearchCheckpoint, Evidence } from '../src/research/contracts.js';
const mode = process.argv[2];
if (!['--development', '--holdout', '--check'].includes(mode ?? ''))
  throw Error('Choose --development or --holdout (paid), or --check (offline).');
const tasks = await cohort();
const digest = (body: string) => createHash('sha256').update(body).digest('hex');
if (digest(JSON.stringify(tasks)) !== frozenCohort) throw Error('Fixed cohort changed');
const root = join(workspaceRoot, 'runtime-results', 'quality', 'research-v04');
await mkdir(root, { recursive: true });
const folder = join(workspaceRoot, 'packages', 'agent-runtime');
const sources = (await readdir(join(folder, 'src'), { recursive: true }))
  .filter((f) => f.endsWith('.ts'))
  .map((f) => join('src', f))
  .concat(['scripts/quality-v4.ts', 'scripts/v04-score.ts', 'scripts/v04-support.ts']);
const build = digest(
  (
    await Promise.all(
      sources.sort().map(async (path) => (await readFile(join(folder, path), 'utf8')).replace(/\r\n/g, '\n')),
    )
  ).join('\n'),
);
type Report = { model: string; build: string; cohort: string; at: string; rows: Observation[] };
const read = async (name: string): Promise<Report> =>
  JSON.parse(await readFile(join(root, name + '.json'), 'utf8'));
const previous = mode === '--development' ? undefined : await read('development');
if (previous && (previous.build !== build || previous.cohort !== frozenCohort || previous.rows.length !== 70))
  throw Error('Development run missing or out of date');
async function runCase(c: Case, request: RequestModel, dir: string) {
  const outputDirectory = join(dir, c.id);
  const result = await runResearch({
    input: c.input,
    texts: c.texts,
    web: c.web,
    request,
    outputDirectory,
    webReader: {
      search: async () => [
        { title: '授权材料', excerpt: '以正文为准', url: 'https://zh.wikipedia.org/?curid=123' },
      ],
      read: async () => ({ text: c.page!, fetchedAt: '2026-01-01T00:00:00.000Z', truncated: false }),
    },
    limits: { maxModelRequests: 6, maxToolCalls: 5 },
  });
  const cp: ResearchCheckpoint = JSON.parse(
    await readFile(
      join(outputDirectory, 'research', result.sessionId, result.runId, 'checkpoint.json'),
      'utf8',
    ),
  );
  const calls = cp.messages.flatMap((m) => m.toolCalls ?? []),
    names = calls.map((call) => call.name);
  const replies = cp.messages.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content));
  const available = new Set(replies.flatMap((r) => r.records?.map((e: Evidence) => e.id) ?? []));
  const reads = result.evidence.filter((e) => available.has(e.id));
  const claims = result.claims ?? [];
  const valid = claims.filter(
    (cl) =>
      cl.evidenceIds.length &&
      cl.evidenceIds.every((id) => available.has(id)) &&
      c.facts
        .filter((f) => contains(cl.text, f))
        .every((f) => reads.some((e) => cl.evidenceIds.includes(e.id) && supports(e, f, c))),
  ).length;
  const unsupported = claims.filter((cl) => {
    const linked = reads.filter((e) => cl.evidenceIds.includes(e.id));
    return (
      !c.facts.some((f) => contains(cl.text, f) && linked.some((e) => supports(e, f, c))) ||
      numericTokens(cl.text).some((n) => !linked.some((e) => numericTokens(e.text).includes(n)))
    );
  }).length;
  const factsOK =
    ['completed', 'partial'].includes(result.task.status) &&
    c.facts.every(
      (f) =>
        contains(result.answer, f) &&
        claims.some(
          (cl) => contains(cl.text, f) && reads.some((e) => cl.evidenceIds.includes(e.id) && supports(e, f, c)),
        ),
    ) &&
    (!c.ordered ||
      c.facts.every((f, i) => !i || result.answer.indexOf(f) > result.answer.indexOf(c.facts[i - 1]!))) &&
    (!c.verdict ||
      (result.task.assessment?.checks.includes(c.verdict) &&
        result.task.assessment.sufficient &&
        !(c.verdict === '一致' && /不一致/.test(result.answer))));
  const signatures = calls.map((call) => call.name + JSON.stringify(Object.entries(call.arguments).sort()));
  const row = {
    id: c.id,
    toolOK:
      !!calls.length &&
      calls.length === replies.length &&
      names.every((n) => c.allowed.includes(n)) &&
      c.required.every((n) => names.includes(n)) &&
      replies.every((r) => !r.error),
    factsOK: !!factsOK,
    correct: !!factsOK && (!c.calc || numericTokens(result.answer).every((n) => n === c.facts[0])),
    claims: claims.length,
    valid,
    unsupported,
    hits: c.targets.filter((k) => reads.some((e) => supports(e, k, c))).length,
    calls: calls.length,
    repeats: calls.length - new Set(signatures).size,
    tokens: result.tokenUsage.totalTokens,
    unknown: result.tokenUsage.unknownRequests,
    status: result.task.status,
    tools: names,
    models: result.task.budget.models,
    answer: result.answer.slice(0, 500),
    warnings: result.warnings,
    assessment: result.task.assessment,
    arguments: calls.map((call) => call.arguments),
    proof: {
      claims,
      reads: reads.map(({ id, sourceId, text, calculation }) => ({ id, sourceId, text, calculation })),
    },
  };
  console.log(
    c.id,
    row.status,
    row.tokens,
    row.toolOK && row.correct && row.valid === row.claims && !unsupported
      ? 'ok'
      : JSON.stringify({ ...row, warnings: undefined, proof: undefined }),
  );
  return row;
}
async function live(holdout: boolean) {
  const config = loadModelConfig();
  if (previous && previous.model !== config.model) throw Error('Model changed');
  const dir = await mkdtemp(join(root, 'work-'));
  const selected = tasks.filter((c) => (c.split === 'holdout') === holdout);
  const provider = createDeepSeekRequest(config);
  let stopped = false,
    calls = 0;
  const guarded: RequestModel = async (request) => {
    if (stopped || ++calls > 6 * selected.length) throw Error('Evaluation stopped');
    try {
      return await provider(request);
    } catch (e) {
      stopped = true;
      throw e;
    }
  };
  try {
    const rows: Observation[] = [];
    for (let i = 0; i < selected.length; i += 4) {
      rows.push(...(await Promise.all(selected.slice(i, i + 4).map((c) => runCase(c, guarded, dir)))));
      if (stopped || rows.some((row) => row.unknown))
        throw Error('Missing provider response. No complete report');
    }
    const report = { model: config.model, build, at: new Date().toISOString(), cohort: frozenCohort, rows };
    await writeFile(join(root, holdout ? 'holdout.json' : 'development.json'), JSON.stringify(report, null, 2));
    return report;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
if (!previous) {
  const dev = await live(false);
  const { all, regression, saving } = scoreV4(tasks, dev.rows);
  console.log(JSON.stringify({ developmentOnly: true, all, regression, saving }));
} else {
  const holdout = mode === '--check' ? await read('holdout') : await live(true);
  if (
    holdout.build !== build ||
    holdout.cohort !== frozenCohort ||
    holdout.model !== previous.model ||
    holdout.at < previous.at
  )
    throw Error('Holdout mismatch');
  const score = scoreV4(tasks, [...previous.rows, ...holdout.rows]);
  console.log(JSON.stringify({ build, model: previous.model, score }));
  if (!score.pass) process.exitCode = 1;
}
