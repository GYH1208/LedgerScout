import { filingDates, rounded, unsupportedNumbers } from './equity-deltas.js';
import { amountScale, metricOf } from './equity-statements.js';
import type { EquityJob } from './equity-store.js';
import type { Passage } from './equity-passages.js';

const cleanNumber = (n: string) => Number(n.replaceAll(',', ''));
const pct = /(-?\d+(?:\.\d+)?)\s*[%％]/g;

// An explanation of one series does not automatically explain its spread
// against a second series. Require the attribution in the same source sentence.
function unsupportedSpreadAttribution(text: string, source: string) {
  const attribution =
    /(?:差额|差距|增速差|增长率差|两者之差)(?:由|被)?(?:公司|管理层|发行人)(?:明确|直接|主要)?(?:归因|解释为)|(?:公司|管理层|发行人)(?:明确|直接)?(?:将|把)[^。；;]{1,80}(?:差额|差距|增速差|增长率差|两者之差)(?:明确|直接|主要)?(?:归因|解释为)/;
  return text.split(/[。；;]/).some((clause) => {
    if (!attribution.test(clause)) return false;
    const rates = new Set(Array.from(clause.matchAll(pct), (m) => Number(m[1])));
    if (rates.size < 2) return false;
    return !source.split(/[。\n]|\.\s+/).some((line) => {
      if (
        !/\b(?:difference|gap|spread)\b|差额|差距|增速差/i.test(line) ||
        !/driven by|due to|attribut|reflecting|归因|导致|所致/i.test(line)
      )
        return false;
      const fromLine = new Set(Array.from(line.matchAll(pct), (m) => Number(m[1])));
      return [...rates].every((rate) => fromLine.has(rate));
    });
  });
}

/** Reject clear evidence mismatches. This does not establish semantic truth. */
export function unsupportedClaim(text: string, refs: string[], job: EquityJob, passages: Passage[]) {
  const authorized = new Set(
    job.queries.filter((q) => q.symbol === job.symbol && refs.includes(q.queryId)).map((q) => q.queryId),
  );
  const quoted = passages.filter((p) => authorized.has(p.queryId));
  if (!quoted.length) return '缺少所研究公司对应的披露原文。';
  // Submission dates belong to the cited filing, not to its statement columns.
  // Older stored disclosures may lack this metadata.
  const dates = [...text.matchAll(filingDates)].map((m) => m[1] ?? m[2]!);
  if (dates.length) {
    const filed = job.queries
      .filter((q) => q.symbol === job.symbol && quoted.some((p) => p.queryId === q.queryId))
      .map((q) => (q.data as { filed?: unknown })?.filed)
      .filter((d): d is string => typeof d === 'string' && !!d)
      .map((d) => d.slice(0, 10));
    if (filed.length && dates.some((d) => !filed.includes(d))) return '提交日期与所引披露文件不符。';
  }
  const source = quoted.map((p) => p.text).join('\n');
  if (unsupportedSpreadAttribution(text, source))
    return '披露只解释了单项增速，不能把两个增速的差额说成公司已作归因。';
  const snapshots = job.queries.filter(
    (q) => q.symbol === job.symbol && q.source === 'company_snapshot' && refs.includes(q.queryId),
  );
  // Narrative figures and snapshot metrics are fallbacks only. They cannot
  // replace a mismatched cell in a cited, identifiable statement row.
  const metrics = snapshots.flatMap((q) =>
    Object.entries(
      (q.data as { metrics?: Record<string, { value: number | null; unit: string }> })?.metrics ?? {},
    ),
  );
  const issue = unsupportedNumbers(text, quoted, (q, metric) => {
    if (q.unit === 'points' || q.unit === 'basisPoints') return false;
    const isRate = q.unit === 'percent';
    const scale = typeof q.unit === 'number' ? q.unit : 1;
    if (
      metrics.some(
        ([key, m]) =>
          m.value != null &&
          (!metric || metricOf(key.replace(/([a-z])([A-Z])/g, '$1 $2')) === metric) &&
          (isRate ? ['percent', '%'].includes(m.unit) : m.unit === 'USD') &&
          rounded(m.value / scale, q.display),
      )
    )
      return true;
    for (const p of quoted) {
      const table = /in (millions|billions|thousands)\b/i.exec(p.text)?.[1];
      const multiplier = table ? amountScale(table) : 1;
      for (const line of p.text.split('\n')) {
        if (metric && metricOf(line) !== metric) continue;
        if (isRate) {
          if ([...line.matchAll(pct)].some((m) => rounded(Number(m[1]), q.display))) return true;
          continue;
        }
        const val = table && /^\$?\s*(\(?)(-?\d[\d,]*(?:\.\d+)?)\)?$/.exec(line.trim());
        if (val && rounded(((val[1] ? -1 : 1) * cleanNumber(val[2]!) * multiplier) / scale, q.display))
          return true;
        for (const m of line.matchAll(/\$\s*(-?\d[\d,]*(?:\.\d+)?)\s*(billion|million|thousand)?/gi)) {
          const unit = m[2] ? amountScale(m[2]) : multiplier;
          if (rounded((cleanNumber(m[1]!) * unit) / scale, q.display)) return true;
        }
      }
    }
    return false;
  });
  if (issue) return issue;
  if (
    /历史新高|创(?:下)?历史(?:最高|纪录)|all.time high/i.test(text) &&
    !/record high|highest (?:ever|in)|all.time high|historical high/i.test(source)
  )
    return '仅凭所列期间不能确认历史纪录。';
  if (
    /(?:毛利(?:率|额)?|gross (?:margin|profit))[^。；]{0,52}(?:来自|归因|源于|带动|主要因|由于|主要由|驱动)/i.test(
      text,
    ) &&
    !/无法|不足|未(?:取|披露|说明)|不能|假设|推测/.test(text)
  ) {
    const isRate = /毛利率|gross (?:margin|profit) (?:percentage|rate)/i.test(text);
    const lines = source
      .split(/[\n。]|\.\s+/)
      .filter(
        (s) =>
          (isRate
            ? /gross (?:margin|profit)(?: percentage| rate|.*?\d+%)|毛利率/i
            : /gross (?:margin|profit)|毛利/i
          ).test(s) && /due to|driven|attribut|reflect|primarily (?:by|from)|影响|主要由|归因/i.test(s),
      );
    const salesDriver = /(?:来自|归因于?|源于|由于|主要由)\s*(?:净)?销售额/.test(text);
    if (
      !lines.length ||
      (/广告/.test(text) && !lines.some((s) => /advertis|广告/i.test(s))) ||
      (isRate && salesDriver && !lines.some((s) => /net sales|销售额/i.test(s)))
    )
      return '毛利归因缺少对应的披露原文，不能用销售额驱动因素替代。';
  }
  if (
    /(?:按|根据|基于|以|依据)\s*(?:各分部的?)?相对毛利率|相对毛利率.{0,8}分[配摊]/.test(text) &&
    /relative gross margin(?! percentage| rate)/i.test(source) &&
    !/未明确|不能确定|并非|不能译为/.test(text)
  )
    return '分摊依据未明确为毛利率。';
  if (
    /AI\s*相关收入(?:均|全部|都)?被?并入/i.test(text) &&
    !/(?:all|total) (?:AI|artificial intelligence) (?:revenue|sales)/i.test(source)
  )
    return '未披露全部 AI 收入归属。';
}
