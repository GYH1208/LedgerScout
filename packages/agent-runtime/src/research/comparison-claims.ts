import { Amount } from './amount.js';
import type { Evidence, ResearchClaim } from './contracts.js';

export type FieldOutcome = {
  id?: string;
  source?: string;
  title?: string;
  field?: string;
  value?: string;
  scope?: string;
  verdict?: string;
};

export function comparisonRows(e: Evidence): FieldOutcome[] {
  const op = e.calculation?.name;
  if (!op || !['find_contradictions', 'cross_check_evidence', 'compare_documents'].includes(op)) return [];
  return JSON.parse(e.text).rows.filter((r: FieldOutcome) => r.field && r.verdict);
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// One receipt may cover several fields. A short answer without a field
// label is unambiguous only when that receipt covers a single field.
function sections(text: string, rows: FieldOutcome[]) {
  const names = [...new Set(rows.flatMap(r => r.field ? [r.field] : []))];
  if (names.length < 2) return [{ field: names[0], text }];
  const pattern = names.sort((a, b) => b.length - a.length).map(escape).join('|');
  const labels = [...text.matchAll(new RegExp(pattern, 'g'))];
  if (!labels.length) return [{ field: undefined, text }];
  // In “甲一致。存在分歧的是乙” the lead-in belongs to the next
  // field. Preserve intervening standalone statements with the first.
  const starts = labels.map((label, i) => {
    const previous = labels[i - 1];
    if (!previous) return 0;
    const between = text.slice(previous.index + previous[0].length, label.index);
    const lead = /[。；;，,？！\n]([^。；;，,？！\n]*)$/.exec(between);
    return label.index - (lead?.[1]?.length ?? 0);
  });
  return labels.map((label, i) => ({
    field: label[0],
    text: text.slice(starts[i], starts[i + 1]),
  }));
}

function normalize(text: string) {
  return text.normalize('NFKC').replace(/(?<=\d),(?=\d{3}\b)/g, '')
    .replace(/[+-]?\d+(?:\.\d+)?/g, n => new Amount(n).toFixed())
    .replace(/(?<=\d)\s+(?=[\p{L}%])/gu, '');
}

const quantity = /^(-?\d+(?:\.\d+)?)([\p{L}%]{0,6})$/u;
const differenceLabel = /(?:相差|差额|差值|差距|差异)\s*(?:为|是|达|[:：])?\s*([+-]?\d+(?:,\d{3})*(?:\.\d+)?)/g;

export function reportsValue(
  claims: ResearchClaim[], receipt: Evidence, rows: FieldOutcome[], item: FieldOutcome,
) {
  const value = normalize(item.value!);
  const pattern = new RegExp((/^[\d+-]/.test(value) ? '(?<![\\d.+-])' : '') +
    escape(value) + (/\d$/.test(value) ? '(?![\\d.])' : ''));
  return claims.some(claim => {
    if (!claim.evidenceIds.includes(receipt.id) && !(item.id && claim.evidenceIds.includes(item.id))) return false;
    return sections(claim.text, rows).some(({ field, text }) => {
      if (field !== item.field || !pattern.test(normalize(text.replace(differenceLabel, ' ')))) return false;
      // “双方均为…” represents both values. An explicitly named party
      // reporting the shared amount alone does not cover its counterpart.
      return text.includes(item.title!) || /均为|同为|皆为/.test(text) ||
        !rows.some(r => r.field === field && r.title && text.includes(r.title));
    });
  });
}

// A number can occur in the receipt and still belong to the opposite
// party. Check explicit “<title> 原值为 <amount>” bindings only.
function sourceMismatch(rows: FieldOutcome[], text: string) {
  const statement = normalize(text);
  return rows.some(row => {
    if (!row.title || !row.value || rows.some(r => r !== row && r.title === row.title)) return false;
    const expected = quantity.exec(normalize(row.value));
    if (!expected) return false;
    const prefix = escape(normalize(row.title)) + '(?:\\s|的|中|原值|记载|记录|显示|为|是|[:“”"]){0,12}';
    for (const match of statement.matchAll(new RegExp(prefix + '(-?\\d+(?:\\.\\d+)?)', 'g'))) {
      const suffix = statement.slice(match.index + match[0].length);
      if (match[1] !== expected[1] ||
        (expected[2] && /^[\p{L}%]/u.test(suffix) && !suffix.startsWith(expected[2]))) return true;
    }
    return false;
  });
}

export function checkVerdicts(receipt: Evidence, rows: FieldOutcome[], claims: ResearchClaim[]) {
  const gaps = [];
  for (const field of new Set(rows.map(r => r.field))) {
    const group = rows.filter(r => r.field === field);
    const verdict = group[0]!.verdict;
    if (!verdict || verdict === '证据不足') continue;
    const statements = claims
      .filter(c => c.evidenceIds.includes(receipt.id) || group.every(r => r.id && c.evidenceIds.includes(r.id)))
      .flatMap(c => sections(c.text, rows)).filter(s => s.field === field).map(s => s.text).join('\n');
    if (sourceMismatch(group, statements))
      gaps.push('“' + field + '”的原值或单位与所列来源不符。');
    const explicit = statements.replace(/是否(?:一[致样]|相符|相同|有冲突)|(?:未发现|没有|无)(?:冲突|矛盾|分歧)/g,
      phrase => phrase.startsWith('是否') ? '' : '一致');
    const conflict = /冲突|不一致|矛盾|不符|相悖|分歧|不相同/.test(explicit);
    const agree = /(?<!不)(一致|相同|相符)/.test(explicit);
    const valid = verdict === '一致' ? agree && !conflict :
      verdict === '冲突' ? conflict && !agree :
      verdict === '更正' ? /更正|修订|纠正|勘误/.test(explicit) :
      /口径|不可比|不同期间|单位不同/.test(explicit);
    if (!valid) gaps.push('报告与原始字段的核验结果不符，需核对“' + field + '”的判定（' + verdict + '）。');
  }
  return gaps;
}

function difference(rows: FieldOutcome[]) {
  const [a, b] = rows;
  if (rows.length !== 2 || !a?.source || !b?.source || a.source === b.source ||
    a.scope !== b.scope || !a.value || !b.value || a.verdict !== b.verdict ||
    (a.verdict !== '冲突' && a.verdict !== '一致')) return;
  const left = quantity.exec(normalize(a.value));
  const right = quantity.exec(normalize(b.value));
  if (!left || !right || left[2] !== right[2]) return;
  return {
    amount: new Amount(left[1]!).minus(right[1]!).abs(),
    unit: left[2] === '%' ? '个百分点' : left[2]!,
  };
}

// Consume only a verified, labelled difference. The same number anywhere
// else in the claim still has to pass the ordinary citation checks.
export function checkDifferences(text: string, linked: Evidence[], gaps: Set<string>) {
  const rows = linked.flatMap(comparisonRows);
  if (!rows.length) return text;
  return sections(text, rows).map(section => {
    const pair = difference(rows.filter(r => r.field === section.field));
    return section.text.replace(
      differenceLabel,
      (match, value: string, offset: number) => {
        const suffix = section.text.slice(offset + match.length).trimStart();
        if (pair && pair.amount.eq(normalize(value)) &&
          (pair.unit ? suffix.startsWith(pair.unit) : !/^[\p{L}%％]/u.test(suffix))) return ' ';
        gaps.add('差额数字无法按所引同一字段的两方原值核实。');
        return match;
      },
    );
  }).join('');
}

// A conflicting pair establishes a discrepancy. Possible causes require
// their own support, even if the paragraph is prefixed with “推断”.
export function withholdUnsupportedCause(text: string, linked: Evidence[]) {
  const rows = linked.flatMap(comparisonRows);
  if (!rows.some(r => r.verdict === '冲突')) return text;
  const cited = linked.filter(e => !e.calculation).map(e => e.text);
  return text.replace(
    /(冲突|分歧|不一致|差异|矛盾)(?:可能|主要|是)?(?:的?原因(?:是|为|在于)|属(?:于)?|归因于|源于|源自|来自|由于|因为)([^。，,；;（(！\n]{2,80})/g,
    (match, finding: string, cause: string) => {
      if (/^(?:不明|未知|尚?无法|不确定|未披露)/.test(cause) ||
        cited.some(s => s.includes(match))) return match;
      return finding + '的原因无法从所引材料确定';
    },
  );
}

// A single original clause can establish the old term but not its survival.
// Only reuse a read amendment already paired with this original in the draft,
// and only where it explicitly preserves the remaining provisions.
export function citeContinuingTerm(claim: ResearchClaim, claims: ResearchClaim[], read: Evidence[]) {
  if (claim.evidenceIds.length !== 1 ||
    !/未(?:发生|作出?)?(?:改动|修改|调整|变更)|不变|仍(?:然)?(?:是|为|有效)|继续有效/.test(claim.text)) return;
  const id = claim.evidenceIds[0]!;
  const original = read.find(e => e.id === id && !e.calculation);
  if (!original) return;
  const amendments = read.filter(e => e.id !== id && !e.calculation &&
    /(?:其余|其他)(?:条款|约定|内容)(?:继续有效|仍然?有效|保持不变|不变)/.test(e.text) &&
    claims.some(c => c.evidenceIds.includes(id) && c.evidenceIds.includes(e.id)));
  if (!amendments.length) return;
  const term = /([\p{Script=Han}]{2,4}?)(?:仍然?|依旧)?(?:为期?|是)?(\d+(?:\.\d+)?[\p{L}%])/u.exec(
    claim.text.replace(/\s/g, ''),
  );
  const raw = original.text.replace(/\s/g, '');
  if (term && amendments.length === 1 && raw.includes(term[1]!) && raw.includes(term[2]!) &&
    !amendments[0]!.text.includes(term[1]!)) {
    claim.evidenceIds.push(amendments[0]!.id);
  } else {
    return '所引原条款尚不足以确认变更后仍然有效，请核对补充约定。';
  }
}
