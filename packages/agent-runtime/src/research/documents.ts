import type { Source, Evidence } from './contracts.js';
type Fragment = { text: string; id: string; source: string; paragraph: number; page?: number; title: string };
type Hit = Omit<Fragment, 'text'> & { field: string; value: string; scope?: string; correction?: boolean };
export type DocumentArgs = { fields?: string[]; offset?: number; query?: string };
const correction = /更正|纠正|修订|勘误|重述|取代|作废|amended|corrected/i;
const date = /\b(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?!\d)/g;
function timeline(raw: Fragment[]) {
  const events: Array<Omit<Fragment, 'text'> & { date: string; event: string }> = [];
  for (const { text, ...where } of raw) {
    const days = Array.from(text.matchAll(date));
    for (const [i, match] of days.entries()) {
      const y = Number(match[1]),
        m = Number(match[2]),
        d = Number(match[3]),
        iso = new Date(Date.UTC(y, m - 1, d));
      if (iso.getUTCFullYear() !== y || iso.getUTCMonth() !== m - 1 || iso.getUTCDate() !== d) continue;
      const event = text
        .slice(match.index! + match[0].length, days[i + 1]?.index)
        .replace(/^[\s，,:：、-]+/, '')
        .split(/[。；;\n]/)[0]!
        .trim();
      if (event) events.push({ ...where, date: iso.toISOString().slice(0, 10), event: event.slice(0, 200) });
    }
  }
  return events.sort((a, b) => a.date.localeCompare(b.date));
}
function extract(raw: Fragment[], fields: string[]) {
  const hits: Hit[] = [];
  for (const { text, ...where } of raw) {
    for (const line of text.split(/[。；;\n]/)) {
      for (const field of fields) {
        const pos = line.toLowerCase().indexOf(field.toLowerCase());
        if (pos < 0) continue;
        const tail = line.slice(pos + field.length);
        const matched =
          /^\s*(?:[:：=]|(?:调整|修改|变更)?为|是|达|约为|共计|计|\bis\b|\s+)\s*((?:[^，,。；;\n]|,(?=\d{3}\b))+)/i.exec(
            tail,
          );
        if (!matched?.[1]?.trim()) continue;
        const prefix = line.slice(0, pos);
        const subject = text.match(/(?:项目|主体|公司|产品)[：:]([^。；，\n]+)/)?.[1];
        const period = prefix
          .match(/\d{4}(?:年|Q[1-4])?|(?:税前|税后|含税|不含税|合并|母公司|国内|海外)/gi)
          ?.join(' ');
        const scope = [subject, period].filter(Boolean).join(' ') || undefined;
        hits.push({
          ...where,
          field,
          value: matched[1].trim().slice(0, 160),
          scope,
          correction: correction.test(prefix) || correction.test(text.slice(0, 32)) || undefined,
        });
      }
    }
  }
  return hits;
}
function verdict(rows: Hit[], count: number) {
  if (rows.length < 2 || new Set(rows.map((r) => r.source)).size < count) return '证据不足';
  const units = rows.map(
    (r) => r.value.match(/^[+-]?[\d.]+\s*(万元|亿元|美元|人民币|元|件|人|天|个月|%|吨|千克|公斤|万|亿)$/)?.[1],
  );
  if (new Set(rows.map((r) => r.scope)).size > 1 || new Set(units).size > 1) return '口径不同';
  if (new Set(rows.map((r) => r.value.normalize('NFKC').replace(/\s/g, '').toLowerCase())).size === 1)
    return '一致';
  if (
    rows.some((r) => r.correction) &&
    new Set(rows.filter((r) => r.correction).map((r) => r.value)).size === 1
  )
    return '更正';
  return '冲突';
}
export function analyzeDocuments(name: string, sources: Source[], evidence: Evidence[], params: DocumentArgs) {
  const raw = sources.flatMap((source, i) =>
    evidence
      .filter((e) => !e.calculation && e.sourceId === source.id)
      .map((e) => ({
        text: e.text,
        id: e.id,
        source: String(i + 1),
        title: source.title.slice(0, 36),
        page: e.locator.page,
        paragraph: e.locator.start,
      })),
  );
  if (name === 'extract_timeline')
    return timeline(raw).filter((row) => !params.query || row.event.includes(params.query));
  const fields = params.fields?.map((f) => f.trim()).filter(Boolean);
  if (!fields?.length) {
    if (name !== 'compare_documents') throw Error('Missing fields');
    // Paragraph-aligned diff for prose without explicit fields.
    const bySource = sources.map((_, i) => raw.filter((r) => r.source === String(i + 1)));
    return Array.from({ length: Math.max(...bySource.map((d) => d.length)) }, (_, i) => {
      const versions = bySource.map((d) => d[i] ?? null);
      return {
        position: i + 1,
        changed: new Set(versions.map((r) => r?.text)).size > 1,
        versions: versions.map((r) => r && { ...r, text: r.text.slice(0, 90) }),
      };
    });
  }
  const hits = extract(raw, fields);
  if (name === 'extract_structured_data') return hits;
  return fields.flatMap((field) => {
    const items = hits.filter((r) => r.field === field),
      status = verdict(items, sources.length);
    // Keep comparison outcomes and each original location on every page.
    return items.length ? items.map((item) => ({ ...item, verdict: status })) : [{ field, verdict: status }];
  });
}
