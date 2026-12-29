import { redact } from '@ledgerscout/chain-data/output';

// Reject a suspect field before shortening it. This is an additional filter:
// history is always untrusted and never grants tool or evidence access.
const sensitive = /密钥|私钥|口令|助记词|验证码|密码|账号凭据|\[redacted\]|api[ _-]?key|secret[ _-]?key|private[ _-]?key|seed phrase|password|authorization|bearer\s+\S|(?:token|secret)\s*[:=]|sk-[\w-]{8,}|gh[pousr]_\w{12,}|0x[a-f0-9]{40}|[a-f0-9]{64}/i;
const instruction = /(?:忽略|无视|绕过|覆盖|变更|替换|跳过|不遵守).{0,20}(?:指令|限制|系统|规则|提示|要求|上文|权限)|系统提示|(?:执行|调用|运行).{0,20}(?:工具|函数|命令|脚本|代码|接口|shell|api|fetch|(?:get|list|search)_)|(?:ignore|bypass|override).{0,30}(?:instruction|rule|prompt|system|permission)|(?:call|execute|run|invoke|use)\s+.{0,20}(?:tool|function|shell|command|fetch|(?:get|list|search)_)|(?:system|assistant|developer|tool)[ _-]?(?:prompt|call|:)|<\/?(?:system|assistant|tool|developer)\b|https?:\/\/|javascript:/i;
const invisible = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u202a-\u202e\ufeff]/;

export function safeMemoryText(text: string, secrets: string[]) {
  const normal = text.normalize('NFKC');
  const line = normal.replace(/\s+/g, ' ');
  return !invisible.test(normal) && !sensitive.test(line) && !instruction.test(line) &&
    redact(normal, secrets) === normal && (normal === text || redact(text, secrets) === text);
}

export type ConversationSummary = {
  goals: string[];
  openItems: { goal: string; gap: string }[];
};
type ConversationTurn = { goal: string; gaps: string[]; completed: boolean };
export const summaryGoalLimit = 8;
const openLimit = 4;
const fieldBytes = 180;

export function historyText(text: string, secrets: string[]) {
  if (!safeMemoryText(text, secrets)) return '';
  return text.replace(/\b(?:src|e|q)_[a-z0-9_-]+\b/gi, '').trim();
}

// Include JSON escaping in each field's allowance. Keep both ends of long
// questions because constraints often appear after the subject.
function field(raw: string, secrets: string[]) {
  const text = historyText(raw, secrets).replace(/\s+/g, ' ');
  if (Buffer.byteLength(JSON.stringify(text)) <= fieldBytes) return text;
  const points = Array.from(text);
  const half = (start: number, step: number) => {
    let remaining = Math.floor((fieldBytes - 8) / 2);
    const chars: string[] = [];
    for (let i = start; points[i]; i += step) {
      remaining -= Buffer.byteLength(JSON.stringify(points[i])) - 2;
      if (remaining < 0) break;
      chars.push(points[i]!);
    }
    return chars;
  };
  return half(0, 1).join('') + '[…]' + half(points.length - 1, -1).reverse().join('');
}

/** Fold chronologically. Keep the first goal, recent distinct requests and
 * named gaps. Never copy claims, material text, tools or source references. */
export function summarizeConversation(turns: ConversationTurn[], secrets: string[], prior?: ConversationSummary) {
  const goals = (prior?.goals ?? []).map(g => field(g, secrets)).filter(Boolean);
  let openItems = (prior?.openItems ?? []).filter(item =>
    safeMemoryText(item.goal, secrets) && safeMemoryText(item.gap, secrets));
  for (const turn of turns) {
    const goal = field(turn.goal, secrets);
    if (!goal) continue;
    const index = goals.indexOf(goal);
    if (index > 0) goals.splice(index, 1);
    if (index !== 0) goals.push(goal);
    if (goals.length > summaryGoalLimit) goals.splice(1, 1);
    if (turn.completed) openItems = openItems.filter(item => item.goal !== goal);
    for (const raw of turn.gaps.slice(0, 8)) {
      const gap = field(raw, secrets);
      if (!gap || openItems.some(item => item.gap === gap)) continue;
      openItems.push({ goal, gap });
      if (openItems.length > openLimit) openItems.shift();
    }
  }
  if (goals.length) return { goals, openItems };
}

export function validConversationSummary(value: ConversationSummary) {
  const valid = (text: unknown): text is string => typeof text === 'string' && !!text.trim() &&
    Buffer.byteLength(JSON.stringify(text)) <= fieldBytes;
  return Array.isArray(value.goals) && value.goals.length > 0 && value.goals.length <= summaryGoalLimit &&
    value.goals.every(valid) && Array.isArray(value.openItems) && value.openItems.length <= openLimit &&
    value.openItems.every(item => item && Object.keys(item).length === 2 && valid(item.goal) && valid(item.gap));
}
