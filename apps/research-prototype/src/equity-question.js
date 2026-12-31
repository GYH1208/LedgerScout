import { companyAliases, financialAbbreviations } from '../../../packages/equity-data/src/company-names.ts';

const excluded = new Set([
  ...financialAbbreviations,
  'FCF', 'OCF', 'CAPEX', 'EBIT', 'RPO', 'ARR', 'MRR', 'EV', 'PEG', 'ROI', 'EBT',
  'USA', 'NYSE', 'NASDAQ', 'AMEX', 'INC', 'LTD', 'CORP', 'PLC',
  'AND', 'OR', 'VS', 'THE', 'FOR', 'TO', 'WHY', 'HOW', 'WHAT', 'IS', 'OF', 'IN',
]);

function companyPattern(name) {
  if (!name) return;
  const shortName = name.normalize('NFKC').replace(/(?:[,\s]+(?:incorporated|inc|corporation|corp|ltd|plc|limited)\.?|股份有限公司|有限公司)$/i, '').trim();
  if (shortName.length < 2) return;
  const escaped = shortName.replace(/[.*+?^$()|[\]\\]/g, '\\$&');
  return new RegExp('(?<![a-z0-9_])' + escaped + '(?![a-z0-9_])', 'gi');
}

// Only use local hints while typing. A saved conversation or an explicit handoff
// already identifies its issuer and does not need another guess.
export function researchSymbols(question, { companies = [], pool } = {}) {
  const text = question.normalize('NFKC').trim().replace(/\bq_[A-Za-z0-9_-]+/g, ' ');
  if (!text) return [];
  const symbols = new Set();
  const known = new Set(pool?.symbols);
  let remaining = text;
  for (const { security } of companies) {
    known.add(security.symbol);
    const pattern = companyPattern(security.name);
    if (pattern?.test(text)) {
      symbols.add(security.symbol);
      remaining = remaining.replace(pattern, ' ');
    }
  }
  for (const [symbol, pattern] of companyAliases) {
    if (pattern.test(text)) symbols.add(symbol);
  }
  // Memory groups both Alphabet share classes. Use the exact class if supplied.
  if (symbols.has('GOOGL')) {
    const classes = text.toUpperCase().match(/\bGOOGL?\b/g);
    symbols.delete('GOOGL');
    symbols.delete('GOOG');
    for (const ticker of classes ?? ['GOOGL', 'GOOG']) symbols.add(ticker);
  }
  const tokens = /(\$|(?:NASDAQ|NYSE|AMEX)\s*:\s*|股票代码\s*:?\s*)?\b([a-z][a-z0-9]*(?:[.-][a-z0-9]+)*)\b/gi;
  for (const [, marker, token] of remaining.matchAll(tokens)) {
    const ticker = token.toUpperCase().replace(/\.US$/, '');
    if (ticker.length > 10) continue;
    if (marker) {
      symbols.add(ticker);
      continue;
    }
    if (excluded.has(ticker) || /^(?:Q[1-4]|H[12]|FY\d+)$/.test(ticker)) continue;
    if (companyAliases.some(([, pattern]) => pattern.test(token))) continue;
    const possibleTicker = /^[A-Z]{1,5}(?:[.-][A-Z])?$/.test(ticker);
    const capitalized = ticker.length > 1 && token === token.toUpperCase();
    if (known.has(ticker) || (possibleTicker && (token === text || capitalized))) symbols.add(ticker);
  }
  return [...symbols];
}
