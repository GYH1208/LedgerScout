import { object, type ResearchClaim, type ResearchResult } from './contracts.js';

// Derive both compatibility fields from the same checked claims. A top-level
// citation list must never silently supply support for an individual claim.
export function reportFields(claims: ResearchClaim[]) {
  return {
    answer: claims.map((claim) => claim.text).join('\n\n'),
    citedEvidenceIds: [...new Set(claims.flatMap((claim) => claim.evidenceIds))],
  };
}

export function readReport(
  content: string,
  readIds: Set<string>,
  evidence: ResearchResult['evidence'],
  aliases?: ReadonlyMap<string, string>,
) {
  let draft: unknown;
  try {
    const fenced = /^`{3}(?:json)?\s*([\s\S]*?)\s*`{3}$/i.exec(content.trim());
    draft = JSON.parse(fenced?.[1] ?? content);
  } catch {
    return;
  }
  if (!object(draft) || !Array.isArray(draft.gaps) || !draft.gaps.every((g: unknown) => typeof g === 'string'))
    return;
  const available = new Set(evidence.filter((e) => readIds.has(e.id)).map((e) => e.id));
  const invalid: number[] = [];
  const check = (ids: unknown, number: number) => {
    const supplied: unknown[] = Array.isArray(ids) ? ids : [];
    const checked = [
      ...new Set(
        supplied
          .filter((id): id is string => typeof id === 'string')
          .map((id) => aliases?.get(id) ?? id)
          .filter((id) => available.has(id)),
      ),
    ];
    if (!checked.length || checked.length !== supplied.length) invalid.push(number);
    return checked;
  };

  let report: Pick<ResearchResult, 'claims' | 'answer' | 'citedEvidenceIds'>;
  if (draft.claims !== undefined) {
    if (!Array.isArray(draft.claims) || (!draft.claims.length && !draft.gaps.length)) return;
    const claims: ResearchClaim[] = [];
    for (const row of draft.claims) {
      if (!object(row) || typeof row.text !== 'string' || !row.text.trim()) return;
      claims.push({ text: row.text.trim(), evidenceIds: check(row.evidenceIds, claims.length + 1) });
    }
    report = claims.length ? { claims, ...reportFields(claims) } : { answer: '', citedEvidenceIds: [] };
  } else {
    // Older checkpoints still ask for whole-answer references.
    if (typeof draft.answer !== 'string' || !draft.answer.trim() || !Array.isArray(draft.evidenceIds)) return;
    report = { answer: draft.answer.trim(), citedEvidenceIds: check(draft.evidenceIds, 1) };
  }
  if (report.answer.length > 100000) return;
  const warnings: string[] = draft.gaps.map((g: string) => `未完成：${g}`);
  if (invalid.length) {
    const prefix = report.claims ? `第 ${invalid.join('、')} 条结论的` : '';
    warnings.unshift(prefix + '引用不完整或未经读取校验，研究结果仅为部分稿。');
  }
  return { report, warnings };
}
