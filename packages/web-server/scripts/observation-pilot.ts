import { createHash, randomInt } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { redact } from '@ledgerscout/chain-data';
import { createDeepSeekRequest, loadModelConfig, workspaceRoot } from '../../agent-runtime/src/model.js';
import type { RequestModel } from '../../agent-runtime/src/types.js';
import type { DiscoveryJob } from '../../equity-data/src/discovery-types.js';
import {
  fields,
  parseNotes,
  requiredText,
  type Brief,
  type Finding,
  type Passage,
  type TextNote,
} from '../../equity-data/src/observation-types.js';
import { DiscoveryBudget, newDiscoveryJob } from '../src/discovery-runtime.js';
import { checkRefs, collectPassages, locateQuote } from '../src/observation-evidence.js';
import { runRoles, runSelfReview } from '../src/observation-roles.js';
import { providerSecrets } from '../src/provider-secrets.js';

type Sample = { question: string; notes: TextNote[] };
type Setup = ({ mode: 'offline' } | { mode: 'live'; input: string }) & { root?: string };
type Method = 'single' | 'roles';
type Side = 'left' | 'right';
type Cost = Pick<DiscoveryJob, 'counts' | 'tokenUsage' | 'reservedMs'> & {
  method: Method;
  model: string;
  passageHashes: string[];
};
type Analysis = { brief: Brief; findings: Finding[] };

async function inputs(setup: Setup): Promise<{ samples: Sample[]; model: string; request: RequestModel }> {
  if (setup.mode === 'offline') {
    const { observationCases, offlineObservationModel } = await import('../test/fixtures/observations.js');
    const samples = observationCases.slice(0, 6).map(({ question, notes }) => ({ question, notes }));
    return { samples, model: 'offline', request: offlineObservationModel };
  }
  const raw: unknown = JSON.parse(await readFile(setup.input, 'utf8'));
  if (!Array.isArray(raw) || !raw.length || raw.length > 5) throw Error('请提供一至五条观察。');
  const samples = raw.map((row) => {
    const data = fields(row, ['question', 'notes']);
    const notes = parseNotes(data.notes);
    if (!notes.length) throw Error('每条试用观察都需要材料。');
    return { question: requiredText(data.question), notes };
  });
  if (!isDeepStrictEqual(samples, redact(samples, providerSecrets([]))))
    throw Error('材料含敏感字段，请先移除。');
  const config = loadModelConfig();
  return { samples, model: config.model, request: createDeepSeekRequest(config) };
}

async function freeze(sample: Sample, index: number) {
  const job = newDiscoveryJob('explore', {
    question: sample.question,
    companies: [],
    members: [],
    universeVersion: 0,
    explore: { mode: 'verify', observationId: 'obs_pilot_' + index, expectedVersion: 0, notes: sample.notes },
  });
  job.explore = { stage: 'collect', passages: [], roles: {} };
  const blocked = async () => {
    throw Error('试用禁止联网取证。');
  };
  const budget = new DiscoveryBudget(job, () => {});
  try {
    const passages = await collectPassages(job, [], { search: blocked, read: blocked }, budget);
    if (!passages.length) throw Error('没有可用于对照的相关片段，请调整本机试用材料。');
    job.explore.stage = 'industry';
    return job;
  } finally {
    budget.close();
  }
}

const hashes = (passages: Passage[]) =>
  passages.map((p) => createHash('sha256').update(p.text).digest('hex'));
async function analyze(
  frozen: DiscoveryJob,
  method: Method,
  request: RequestModel,
  save: (cost: Omit<Cost, 'model'>) => Promise<void>
): Promise<Analysis> {
  const job = structuredClone(frozen);
  let passageHashes: string[] = [];
  const send: RequestModel = async (r) => {
    const input = JSON.parse(r.messages[1]!.content);
    if (input.role !== 'synthesis') {
      passageHashes = hashes(input.passages);
      if (
        !isDeepStrictEqual(passageHashes, hashes(frozen.explore!.passages)) ||
        input.question !== frozen.input.question
      )
        throw Error('试用分组的材料不一致。');
    }
    return request(r);
  };
  const budget = new DiscoveryBudget(job, () =>
    save({
      method,
      passageHashes,
      counts: job.counts,
      tokenUsage: job.tokenUsage,
      reservedMs: job.reservedMs,
    })
  );
  try {
    if (method === 'single') return await runSelfReview(job, budget, send, checkRefs);
    const brief = await runRoles(job, budget, send, checkRefs);
    return { brief, findings: Object.values(job.explore!.roles).flatMap((r) => r.findings) };
  } finally {
    budget.close();
    await budget.save();
  }
}

const escapeHtml = (s: string) =>
  s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
function column(label: string, { brief, findings }: Analysis, passages: Passage[]) {
  const { signal } = brief;
  const evidence = (heading: string, ids: string[]) => {
    const refs = ids.flatMap((id) => findings.find((f) => f.id === id)!.refs);
    return (
      '<details><summary>' +
      heading +
      ' · ' +
      refs.length +
      '</summary>' +
      refs
        .map((r) => {
          const p = passages.find((p) => p.id === r.passageId)!;
          const at = p.start + locateQuote(r.quote, p.text).index;
          return `<blockquote>${escapeHtml(r.quote)}<footer>${escapeHtml(
            p.title
          )} · 起始位置 ${at} · 发布日期${escapeHtml(p.publishedAt ?? '未知')}</footer></blockquote>`;
        })
        .join('') +
      '</details>'
    );
  };
  const rows = [
    ['另一种解释', brief.alternative],
    ['取舍理由', brief.rationale],
    ['下次检查', signal.period + ' · ' + signal.subject],
    ['核对口径', signal.basis],
    ['支持条件', signal.supports],
    ['削弱条件', signal.weakens],
    ['缺失时', signal.ifMissing],
    ['待查', brief.gaps.join(' ') || '暂无列出'],
  ] as const;
  const body = rows.map(([key, value]) => `<dt>${key}</dt><dd>${escapeHtml(value)}</dd>`).join('');
  if (
    /\b(?:industry|business|challenge|synthesis|single)\s*:\s*\d|分工版|单次版|产业研究员|商业分析师|独立反方|反方(?:认为|指出)/i.test(
      brief.focus + body
    )
  )
    throw Error('简报含分组信息，无法盲评。');
  return `<article><h2>${label} · ${brief.decision === 'defer' ? '暂缓' : '优先调查'}</h2><h3>${escapeHtml(
    brief.focus
  )}</h3><dl>${body}</dl>${evidence('依据', brief.pro)}${evidence('反证', brief.contra)}</article>`;
}

function pair(frozen: DiscoveryJob, left: Analysis, right: Analysis, offline: boolean) {
  const passages = frozen.explore!.passages;
  const gaps = frozen.gaps.length ? '<p>' + escapeHtml(frozen.gaps.join(' ')) + '</p>' : '';
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>观察对照</title><style>
body{font:16px/1.55 system-ui,sans-serif;background:#f5f7fa;color:#20304b;max-width:1100px;margin:2rem auto;padding:0 1rem}
main{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,24rem),1fr));gap:1.1rem}
article{background:white;padding:1.3rem;border:1px solid #d7e0ed;border-radius:12px;overflow-wrap:anywhere}
h1,h2{font-size:1.3rem}h2,summary{color:#215db2}h2{margin-top:0}
dl{display:grid;grid-template-columns:5em 1fr;gap:.8rem}dd{margin:0}dt,footer,small{color:#51617b}
summary{cursor:pointer;padding:.5rem 0}blockquote{border-left:3px solid #d1dff2;padding-left:1rem;margin:1rem 0;white-space:pre-wrap}footer{font-size:.85rem}</style>
<small>${offline ? '离线演练 · ' : ''}材料冻结于 ${frozen.createdAt}</small>
<h1>${escapeHtml(frozen.input.question)}</h1>${gaps}
<main>${column('左侧', left, passages)}${column('右侧', right, passages)}</main></html>\n`;
}

export async function runPilot(setup: Setup) {
  const { samples, model, request } = await inputs(setup);
  const root = setup.root ?? join(workspaceRoot, 'runtime-results', 'observation-pilot');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(root, setup.mode + '-'));
  await mkdir(join(dir, 'pairs'));
  await mkdir(join(dir, 'private'), { mode: 0o700 });
  const key: Record<string, Partial<Record<Side, Cost>>> = {};
  for (const [i, sample] of samples.entries()) {
    const file = 'pair-' + String(i + 1).padStart(2, '0') + '.html';
    const frozen = await freeze(sample, i);
    const leftMethod: Method = randomInt(2) ? 'roles' : 'single';
    const entry: Partial<Record<Side, Cost>> = {};
    key[file] = entry;
    const run = (side: Side, method: Method) =>
      analyze(frozen, method, request, async (cost) => {
        entry[side] = { ...cost, model };
        await writeFile(join(dir, 'private', 'key.json'), JSON.stringify(key, null, 2) + '\n', {
          mode: 0o600,
        });
      });
    const left = await run('left', leftMethod);
    const right = await run('right', leftMethod === 'roles' ? 'single' : 'roles');
    await writeFile(join(dir, 'pairs', file), pair(frozen, left, right, setup.mode === 'offline'), {
      mode: 0o600,
    });
  }
  return dir;
}

async function main() {
  const { values } = parseArgs({
    options: { offline: { type: 'boolean' }, live: { type: 'boolean' }, input: { type: 'string' } },
  });
  const setup: Setup | undefined =
    values.offline && !values.live && !values.input
      ? { mode: 'offline' }
      : values.live && !values.offline && values.input
      ? { mode: 'live', input: values.input }
      : undefined;
  if (!setup) throw Error('请选择 --offline 或 --live --input <本机试用材料路径>。');
  const dir = await runPilot(setup);
  console.log('请先打开 ' + join(dir, 'pairs') + '，记录选择后再看同目录下的 private/key.json。');
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof SyntaxError ? '试用文件不是有效的 JSON。' : error.message);
    process.exitCode = 1;
  });
}
