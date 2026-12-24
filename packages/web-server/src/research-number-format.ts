// The Office worker runs directly in Node without the tsx loader.
type Style = '' | '日期时间序号' | '百分比原值' | '格式未识别';
export type NumberFormat = (value: string) => Style;
type Section = { code: string; matches?: (value: number) => boolean };
const unknown: NumberFormat = () => '格式未识别';

function condition(token: string) {
  const match = /^(<>|<=|>=|<|>|=)([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)$/i.exec(token);
  if (!match) return;
  const n = Number(match[2]);
  if (!Number.isFinite(n)) return;
  switch (match[1]) {
    case '<>':
      return (v: number) => v !== n;
    case '=':
      return (v: number) => v === n;
    case '<':
      return (v: number) => v < n;
    case '<=':
      return (v: number) => v <= n;
    case '>':
      return (v: number) => v > n;
    case '>=':
      return (v: number) => v >= n;
  }
}

// Split only on unescaped separators. Ignore quoted text, spacing, fill,
// colors and currencies, but keep elapsed-time tokens such as [h].
function sections(code: string) {
  let part: Section = { code: '' };
  const parts = [part];
  for (let i = 0; i < code.length; i++) {
    const ch = code[i]!;
    if (ch === '"') {
      i = code.indexOf('"', i + 1);
      if (i < 0) return;
    } else if ('\\_*'.includes(ch)) {
      if (++i >= code.length) return;
    } else if (ch === ';') {
      if (parts.length === 4) return;
      part = { code: '' };
      parts.push(part);
    } else if (ch === '[') {
      const end = code.indexOf(']', i + 1);
      if (end < 0) return;
      const directive = code.slice(i + 1, end).trim();
      i = end;
      if (/^[<>=]/.test(directive)) {
        if (part.matches || parts.length > 2) return;
        part.matches = condition(directive);
        if (!part.matches) return;
      } else if (/^(h{1,2}|m{1,2}|s{1,2})$/i.test(directive)) part.code += directive;
    } else part.code += ch;
  }
  return parts.slice(0, 3);
}

export function numberFormat(id: string, custom?: string): NumberFormat {
  if (custom === undefined) {
    if (/^(1[4-9]|2[0-2]|2[7-9]|3[0-6]|4[5-7]|5[0-8])$/.test(id)) return () => '日期时间序号';
    if (id === '9' || id === '10') return () => '百分比原值';
    return Number(id) >= 164 ? unknown : () => '';
  }
  const parts = sections(custom);
  if (!parts) return unknown;
  const conditional = parts.some((p) => p.matches);
  if (conditional && !parts[0]?.matches) return unknown;
  return (value) => {
    const n = Number(value);
    if (!Number.isFinite(n)) return '格式未识别';
    const active = conditional
      ? parts.find((p) => !p.matches || p.matches(n))
      : parts[n === 0 && parts.length === 3 ? 2 : n < 0 && parts.length >= 2 ? 1 : 0];
    if (!active) return '格式未识别';
    if (/[ymdhs]/i.test(active.code)) return '日期时间序号';
    return active.code.includes('%') ? '百分比原值' : '';
  };
}
