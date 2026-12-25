import type { Evidence } from '../src/research/contracts.js';
import type { Case } from './v04-cases.js';
import { numericTokens } from '../src/research/verification.js';
export function contains(text: string, key: string) {
  return /^-?\d+(\.\d+)?$/.test(key) ? numericTokens(text).includes(key) : text.includes(key);
}
export function supports(
  e: Evidence,
  key: string,
  c: Pick<Case, 'calc' | 'required' | 'facts' | 'texts' | 'ordered'>,
) {
  if (!e.calculation) return !c.calc && contains(e.text, key);
  if (!c.required.includes(e.calculation.name)) return false;
  const rows = JSON.parse(e.text).rows as Record<string, unknown>[];
  return rows.some((row) => {
    if (e.calculation?.name === 'compare_documents' && Array.isArray(row.versions)) {
      // A paragraph diff stores the quote in the corresponding version instead of a field value.
      const idx = c.facts.indexOf(key),
        original = c.texts[idx],
        quoted = row.versions[idx];
      return !!(
        c.ordered &&
        original &&
        quoted?.source === String(idx + 1) &&
        quoted.title === original.title &&
        typeof quoted.text === 'string' &&
        original.text.includes(quoted.text) &&
        contains(quoted.text, key)
      );
    }
    return ['value', 'event', 'verdict', 'label', 'peak'].some(
      (k) => row[k] != null && contains(String(row[k]), key),
    );
  });
}
