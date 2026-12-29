import { object, type ResearchClaim, type ResearchResult } from './contracts.js';
import { citeContinuingTerm, withholdUnsupportedCause } from './comparison-claims.js';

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
  if (!object(draft)) return;
  // Missing an empty array should not turn a complete, cited draft into a
  // fresh generation. Preserve explicit missing items written in the text.
  const omitted = draft.gaps === undefined && Array.isArray(draft.claims);
  const gaps = omitted ? [] : draft.gaps;
  if (!Array.isArray(gaps) || !gaps.every((g: unknown) => typeof g === 'string')) return;
  const read = evidence.filter((e) => readIds.has(e.id));
  const available = new Set(read.map((e) => e.id));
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
  // The UI and exports number references from evidenceIds. Strip a repeated
  // parenthetical marker only if every ID belongs to that same claim.
  const prose = (text: string, checked: string[]) => text.replace(
    /[ \t]*[（(【\[]\s*(?:引用|证据|来源)?\s*[:：]?\s*(e_[\w-]+(?:\s*[,，、]\s*e_[\w-]+)*)\s*[）)】\]]/g,
    (marker, ids: string) =>
      ids.split(/\s*[,，、]\s*/).every(id => checked.includes(aliases?.get(id) ?? id)) ? '' : marker,
  ).trim();

  let report: Pick<ResearchResult, 'claims' | 'answer' | 'citedEvidenceIds'>;
  if (draft.claims !== undefined) {
    if (!Array.isArray(draft.claims) || (!draft.claims.length && !gaps.length)) return;
    const claims: ResearchClaim[] = [];
    for (const row of draft.claims) {
      if (!object(row) || typeof row.text !== 'string') return;
      const evidenceIds = check(row.evidenceIds, claims.length + 1);
      const text = prose(row.text, evidenceIds);
      if (!text) return;
      claims.push({ text, evidenceIds });
      if (omitted) {
        const missing = /(?:仍|还|尚)缺(?:少)?\s*[:：]\s*([^。\n]+)/.exec(row.text);
        if (missing?.[1]) gaps.push(missing[1]);
      }
    }
    for (const [i, claim] of claims.entries()) {
      const warning = citeContinuingTerm(claim, claims, read);
      if (warning) gaps.push(`第 ${i + 1} 条结论${warning}`);
      const supported = withholdUnsupportedCause(claim.text, read.filter(e => claim.evidenceIds.includes(e.id)));
      if (supported !== claim.text) {
        gaps.push(`第 ${i + 1} 条结论的差异原因缺少依据，已略去该归因。`);
        claim.text = supported;
      }
    }
    report = claims.length ? { claims, ...reportFields(claims) } : { answer: '', citedEvidenceIds: [] };
  } else {
    // Older checkpoints still ask for whole-answer references.
    if (typeof draft.answer !== 'string' || !draft.answer.trim() || !Array.isArray(draft.evidenceIds)) return;
    const citedEvidenceIds = check(draft.evidenceIds, 1);
    const answer = prose(draft.answer, citedEvidenceIds);
    if (!answer) return;
    report = { answer, citedEvidenceIds };
  }
  if (report.answer.length > 100000) return;
  const warnings: string[] = gaps.map((g: string) => `未完成：${g}`);
  if (invalid.length) {
    const prefix = report.claims ? `第 ${invalid.join('、')} 条结论的` : '';
    warnings.unshift(prefix + '引用不完整或未经读取校验，研究结果仅为部分稿。');
  }
  return { report, warnings };
}
