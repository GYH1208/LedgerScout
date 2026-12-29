import { createHash } from 'node:crypto';
import type { ChatMessage } from '../../agent-runtime/src/types.js';
import type { EquityJob } from './equity-store.js';
import { checkedAnalysis, readPassages, type CitedClaim } from './equity-passages.js';
import {
  changeKind,
  comparisons,
  financialParts,
  hasExplicitPeriod,
  matchedComparisons,
  matchedRows,
  matchesCell,
  matchesPeriod,
  scopedCells,
  type Pair,
} from './equity-deltas.js';
import { metricNames, metricOf, statementCells, type Cell } from './equity-statements.js';

const closing =
  '现在结束检索。仅返回一个合法 JSON 对象，禁止代码围栏、前言和尾注。格式 {"claims":[{"text":"一句证据能够支持的中文解释或明确的证据缺口","sourceRefs":["从本次披露正文工具结果逐字复制的 queryId"]}]}。每条结论各附原文编号。文中没有的信息要说证据不足。若做跨期对比，须引两份披露。区分销售额、毛利额和毛利率。分摊依据需保留原词，未指明 percentage 或 rate 时不要自行解释为百分比。按表头确认期间与单位，括号为负数。分清单季与累计、同比与环比，不能把同期归因换成环比归因。不得把相关性写成因果或从公司推断产品盈亏。只回答目标公司，缺口也引实际读过的披露。';

export function hasClosing(input: ChatMessage[]) {
  const last = input.at(-1);
  return last?.role === 'user' && last.content.startsWith(closing);
}
export function closingMessages(input: ChatMessage[], job: EquityJob, repair?: string): ChatMessage[] {
  const messages = hasClosing(input) ? input.slice(0, -1) : input;
  const passages = readPassages(messages, job);
  const allowed = [...new Set(passages.map((p) => p.queryId))];
  const refs = allowed.length ? '本轮可引原文编号仅限 ' + JSON.stringify(allowed) + '。' : '';
  const scope = job.queries.some((q) => q.source === 'AI application theme context')
    ? `仅核验 ${job.symbol}，其他公司只列为证据缺口。单项增速的原因不能解释两项增速的差额。`
    : '';
  const periods = passages.some((p) => p.comparison)
    ? '两季对照先按同一报表行分别列示相邻单季数值，沿用原表单位和正负号。环比结论同时引两期。管理层同比解释单列。'
    : '';
  const content = closing + periods + scope + refs + (repair ? '\n请重新作答。' + repair.slice(0, 240) : '');
  return [...messages, { role: 'user', content }];
}

/** Preserve entire text spans and their locators before resorting to truncation. */
export function conciseContext(input: ChatMessage[]): ChatMessage[] {
  return input.map((m) => {
    if (m.role !== 'user') return m;
    return {
      ...m,
      content: m.content.replace(/^已核验快照：([^\n]+)$/m, (line, raw: string) => {
        try {
          const data = JSON.parse(raw);
          if (!data?.metrics) return line;
          const { security, metrics, fetchedAt } = data;
          const compact = Object.fromEntries(
            Object.entries(metrics).map(([k, v]: [string, any]) => {
              const { value, unit, period, reason } = v;
              return [k, { value, unit, period, reason }];
            }),
          );
          return '已核验快照：' + JSON.stringify({ security, fetchedAt, metrics: compact });
        } catch {
          return line;
        }
      }),
    };
  });
}

export function auditAnswer(content: string, messages: ChatMessage[], job: EquityJob, truncated = false) {
  let draft: unknown;
  const issues = new Set<string>();
  try {
    draft = JSON.parse(content.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ''));
  } catch {
    issues.add('模型未返回可核验的结构化解释；保留程序事实。');
  }
  const passages = readPassages(messages, job);
  const checked = checkedAnalysis(draft, job, passages, issues);
  return { ...checked, issues, passages, truncated };
}

type Audit = ReturnType<typeof auditAnswer>;

// The same amount reported for different periods is not interchangeable.
// Conversely, equivalent units, precision, and repeated citations count once.
function periodKey(row: Cell) {
  return [row.metric, row.scope, row.year, row.month, row.day, row.duration].join(':');
}

function cellKey(row: Cell) {
  const value = row.unit === 'percent' ? row.value + '%' : row.value * row.unit;
  return periodKey(row) + ':' + value;
}

function pairKey({ base, current, relation }: Pair) {
  return [relation, cellKey(base), cellKey(current)].join('/');
}

function* questionParts(question: string) {
  for (const sentence of question.split(/[。；;！!？?\n]/)) {
    const parts = sentence.replace(/(20\d\d)(?=[和与及、]20\d\d年)/g, '$1年').split(/以及|另列|[和与及、，]/);
    // A single shared period applies to all named businesses. Separate
    // periods with their own subjects instead apply to their own clauses.
    const dated = parts.filter(hasExplicitPeriod);
    if (dated.filter(metricOf).length > 1) {
      for (const part of parts) yield { text: part, periods: [part] };
    } else {
      yield { text: sentence, periods: dated.length > 1 ? dated : [sentence] };
    }
  }
}

function requestedFacts(question: string, cells: Cell[]) {
  const requested = new Set<Cell>();
  const changes = new Set<string>();
  const compare =
    /变化|变动|相差|差[额值异]|同比|环比|百分点|基点|两[年季期]|前一年|比较|对比|change|difference/i;
  for (const { text, periods } of questionParts(question)) {
    for (const name of new Set(text.match(metricNames))) {
      const rows = scopedCells(cells, { text, metric: metricOf(name) });
      const wanted = (row: Cell) => periods.some((period) => matchesPeriod(row, period, rows));
      for (const row of rows) if (wanted(row)) requested.add(row);
      if (!compare.test(question)) continue;
      const relations = new Set(text.match(/环比|同比/g));
      for (const pair of comparisons(rows)) {
        if (relations.size && !relations.has(pair.relation)) continue;
        if (!wanted(pair.current)) continue;
        changes.add(pairKey(pair));
        requested.add(pair.base);
        requested.add(pair.current);
      }
    }
  }
  return { requested, changes };
}

const attribution = /由于|主要由|增长由|原因是|主因|来自|归因|驱动|带动|源于|due to|driven by|attribut/i;

function financialCoverage(question: string, audit: Audit) {
  const cells = audit.passages.flatMap(statementCells);
  const { requested, changes } = requestedFacts(question, cells);
  const values = new Set<string>();
  const reasons = new Set<string>();
  const standalone = new Map<string, CitedClaim>();
  if (!requested.size) return { values, reasons, standalone };
  for (const claim of audit.claims) {
    const cited = cells.filter((c) => claim.sourceRefs.includes(c.passage.queryId));
    for (const { part, values: figures, rows } of financialParts(claim.text, cited)) {
      if (/无法|不足|未披露|缺少|尚无|是否/.test(part.text)) continue;
      // An attribution can be a separate sentence without a repeated metric.
      if (attribution.test(part.text)) {
        if (rows.length && !rows.some((row) => requested.has(row))) continue;
        for (const ref of claim.sourceRefs) reasons.add(ref);
        for (const row of rows) if (requested.has(row)) reasons.add(row.metric + ':' + row.scope);
      }
      if (!figures.length || !rows.some((row) => requested.has(row))) continue;
      const pairs = matchedComparisons(part, figures, rows);
      for (const q of figures) {
        const kind = changeKind(q, rows[0]!);
        if (kind) {
          // A percentage calculated from the same verified endpoints and
          // difference is optional unless the question asks for a rate.
          if (
            kind === 'growth' &&
            !/增速|增长率|增幅|降幅|变动率|变化率|相对|百分比|百分之|[%％]|growth rate|percent(?!age point)/i.test(
              question,
            ) &&
            (/百分点|基点/.test(question) || figures.some((v) => changeKind(v, rows[0]!) === 'difference'))
          )
            continue;
          if (pairs.length === 1 && changes.has(pairKey(pairs[0]!)))
            values.add(pairKey(pairs[0]!) + ':' + kind);
          continue;
        }
        const matches = pairs.length
          ? pairs.flatMap((p) => [p.base, p.current]).filter((row) => matchesCell(q, row.value, row.unit))
          : matchedRows(part, q, rows);
        const keys = new Set(matches.map(cellKey));
        if (keys.size !== 1 || !matches.every((row) => requested.has(row))) continue;
        const key = cellKey(matches[0]!);
        values.add(key);
        if (
          !pairs.length &&
          figures.length === 1 &&
          !attribution.test(claim.text) &&
          /^[^。；，！？\n]{1,100}(?:元|%|％)。?$/.test(claim.text) &&
          !cells.some((c) => periodKey(c) === periodKey(matches[0]!) && cellKey(c) !== key)
        )
          standalone.set(key, claim);
      }
    }
  }
  return { values, reasons, standalone };
}

export function preferCorrection(question: string, first: Audit, next: Audit) {
  if (!next.analysis || (next.truncated && !first.truncated)) return false;
  if (!first.analysis) return true;
  if ([...next.issues].some((issue) => !first.issues.has(issue))) return false;
  if (first.refs.some((ref) => !next.refs.includes(ref))) return false;
  const prior = financialCoverage(question, first);
  const revised = financialCoverage(question, next);
  if ([...prior.values].some((value) => !revised.values.has(value))) return false;
  if ([...prior.reasons].some((reason) => !revised.reasons.has(reason))) return false;
  return (
    next.issues.size < first.issues.size ||
    (first.truncated && !next.truncated) ||
    revised.values.size > prior.values.size
  );
}

// Repair may return just the missing line. Only import independently verified
// figures. Re-audit against the first context before using any of them.
export function complementaryAnswer(job: EquityJob, first: Audit, next: Audit, messages: ChatMessage[]) {
  if (!first.analysis || !next.analysis || next.truncated || next.issues.size) return;
  const prior = financialCoverage(job.question, first);
  const additions = [...financialCoverage(job.question, next).standalone].filter(
    ([key]) => !prior.values.has(key),
  );
  if (!additions.length) return;
  const content = JSON.stringify({ claims: [...first.claims, ...additions.map(([, claim]) => claim)] });
  const merged = auditAnswer(content, messages, job);
  if (merged.issues.size || merged.claims.length !== first.claims.length + additions.length) return;
  const verified = financialCoverage(job.question, merged);
  if (additions.every(([key]) => verified.standalone.has(key))) return content;
}

export function compactToolMessages(messages: ChatMessage[], textBytes: number): ChatMessage[] {
  const trim = (value: unknown): unknown => {
    if (typeof value === 'string') {
      if (Buffer.byteLength(value) <= textBytes) return value;
      let text = '',
        bytes = 0;
      for (const char of value) {
        bytes += Buffer.byteLength(char);
        if (bytes > textBytes) break;
        text += char;
      }
      return text;
    }
    if (Array.isArray(value)) return value.map(trim);
    if (value && typeof value === 'object') {
      const out = Object.fromEntries(
        Object.entries(value)
          .filter(([key]) => key !== 'definition')
          .map(([key, v]) => [key, trim(v)]),
      );
      if (
        typeof out.hash === 'string' &&
        typeof out.text === 'string' &&
        out.text !== (value as { text: string }).text
      )
        out.hash = createHash('sha256').update(out.text).digest('hex');
      return out;
    }
    return value;
  };
  return messages.map((message) => {
    if (message.role !== 'tool') return message;
    try {
      return {
        ...message,
        content: JSON.stringify({
          ...(trim(JSON.parse(message.content)) as Record<string, unknown>),
          truncated: true,
          note: '输入预算限制；仅为原始证据的部分片段，完整来源仍保存在本机。',
        }),
      };
    } catch {
      return { ...message, content: JSON.stringify({ error: 'TOOL_RESULT_UNAVAILABLE', truncated: true }) };
    }
  });
}
