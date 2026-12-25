import type { Evidence } from './contracts.js';
// Local, per-run inverted index. Do not expand an exact identifier into a fuzzy match.
const aliases = [
  ['营业收入', '营收'],
  ['净利润', '净利'],
  ['销售收入', '销售额'],
  ['研发支出', '研发费用'],
  ['期末存货', '期末库存'],
  ['应收账款', '应收款项'],
  ['营业成本', '成本'],
  ['发货日期', '发运日'],
  ['毛利润', '毛利'],
  ['存货', '库存'],
  ['现金流量', '现金流'],
  ['交货日', '交付日期'],
  ['报价', '报盘'],
];
function normalized(value: string) {
  let text = value.normalize('NFKC').toLowerCase();
  for (const group of aliases) text = text.split(group[0]!).join(group[1]!);
  return text;
}
function tokens(text: string) {
  const terms = new Set<string>();
  for (const m of text.matchAll(/[\p{Script=Han}]+|[\p{Letter}\d]+/gu)) {
    const word = m[0];
    if (!/\p{Script=Han}/u.test(word) || word.length < 2) terms.add(word);
    else for (let i = 1; i < word.length; i++) terms.add(word.slice(i - 1, i + 1));
  }
  return terms;
}
export function createLookup(evidence: Evidence[]) {
  let size = -1;
  const index = new Map<string, Set<Evidence>>(),
    content = new Map<Evidence, string>();
  function build() {
    index.clear();
    content.clear();
    for (const row of evidence) {
      if (row.calculation) continue;
      const text = normalized(row.text);
      content.set(row, text);
      for (const term of tokens(text)) {
        let set = index.get(term);
        if (!set) {
          set = new Set();
          index.set(term, set);
        }
        set.add(row);
      }
    }
    size = evidence.length;
  }
  return (rows: Evidence[], query: string) => {
    if (!query) return rows;
    if (size !== evidence.length) build();
    const phrase = normalized(query),
      terms = [...tokens(phrase)];
    if (!terms.length) return [];
    const allowed = new Set(rows);
    const scores = new Map<Evidence, number>();
    for (const term of terms) {
      const matches = index.get(term);
      if (!matches) continue;
      for (const row of matches)
        if (allowed.has(row))
          scores.set(row, (scores.get(row) ?? 0) + Math.log(1 + content.size / matches.size));
    }
    return [...scores]
      .flatMap(([row, score]) => {
        const body = content.get(row)!;
        const includes = body.includes(phrase);
        if (!includes && (!/\s/.test(phrase) || !terms.every((t) => body.includes(t)))) return [];
        return [{ row, weight: ((includes ? 2 : 1) * score) / Math.sqrt(20 + body.length) }];
      })
      .sort((a, b) => b.weight - a.weight)
      .map((h) => h.row);
  };
}
