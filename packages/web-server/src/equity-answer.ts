import { createHash } from 'node:crypto';
import type { ChatMessage } from '../../agent-runtime/src/types.js';
import type { EquityJob } from './equity-store.js';
import { checkedAnalysis, readPassages } from './equity-passages.js';
import { amountChangePrefix, financialParts, matchesCell, matchesPeriod, scopedCells } from './equity-deltas.js';
import { metricNames, metricOf, statementCells } from './equity-statements.js';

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
  const periods = passages.some(p => p.comparison)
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

// Only consider retained, cited claims. Count distinct statement values in the
// requested rows, so another unit, precision or paraphrase earns no credit.
function financialCoverage(question: string, audit: Audit) {
  const cells = audit.passages.flatMap(statementCells);
  const comparison =
    /变化|变动|相差|差[额值异]|同比|环比|百分点|基点|两[年季期]|前一年|比较|对比|change|difference/i.test(question);
  const requested = new Set(
    [...question.matchAll(metricNames)].flatMap(([name]) => {
      const rows = scopedCells(cells, { text: question, metric: metricOf(name) });
      return comparison ? rows : rows.filter((row) => matchesPeriod(row, question, rows));
    }),
  );
  const values = new Set<string>();
  const reasons = new Set<string>();
  if (!requested.size) return { values, reasons };
  for (const claim of audit.analysis.split('\n\n')) {
    const refs = new Set(claim.match(/q_[\w-]+/g));
    const cited = cells.filter((c) => refs.has(c.passage.queryId));
    for (const { part, values: figures, rows } of financialParts(claim, cited)) {
      if (/无法|不足|未披露|缺少|尚无|是否/.test(part.text)) continue;
      // Attribution can be a separate sentence without a repeated metric.
      // Preserve it, but never use more prose alone to win a tie.
      const reason = /由于|主要由|来自|归因|驱动|带动|源于|due to|driven by|attribut/i.test(part.text);
      if (reason) for (const ref of refs) reasons.add(ref);
      const subject = rows.find((row) => requested.has(row));
      if (!subject) continue;
      const key = subject.metric + ':' + subject.scope;
      if (reason) reasons.add(key);
      for (const q of figures) {
        const points = q.unit === 'points' || q.unit === 'basisPoints';
        const growth = q.unit === 'percent' && subject.unit !== 'percent';
        if (points || growth || amountChangePrefix.test(q.before)) {
          if (comparison) values.add(key + (growth ? ':growth' : ':difference'));
          continue;
        }
        const matched = rows.filter((row) => matchesCell(q, row.value, row.unit));
        const row = matched[0];
        if (!row || matched.some((c) => !requested.has(c) || c.value !== row.value || c.unit !== row.unit))
          continue;
        values.add(key + ':' + (row.unit === 'percent' ? row.value + '%' : row.value * row.unit));
      }
    }
  }
  return { values, reasons };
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
