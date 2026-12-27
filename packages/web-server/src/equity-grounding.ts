import { quarterlyChanges } from './equity-deltas.js';
import type { EquityJob } from './equity-store.js';
import type { Passage } from './equity-passages.js';

const cleanNumber = (n: string) => Number(n.replaceAll(',', ''));
const amounts = /([（(]\d[\d,]*(?:\.\d+)?[）)]|-?\d[\d,]*(?:\.\d+)?)\s*(万亿|十亿|百万|千万|亿|万)?美[元金]/g;
const units: Record<string, number> = { 万: 1e4, 百万: 1e6, 千万: 1e7, 亿: 1e8, 十亿: 1e9, 万亿: 1e12 };
const currencyPrefix =
  /(?:\$|\bUSD)\s*(-?\d[\d,]*(?:\.\d+)?)\s*(billion|million|thousand|bn\b|[mbk]\b|万亿|十亿|百万|千万|亿|万)?/gi;
const amountScale = (unit: string) => {
  if (/^(?:billions?|bn|b)$/i.test(unit)) return 1e9;
  if (/^(?:millions?|m)$/i.test(unit)) return 1e6;
  if (/^(?:thousands?|k)$/i.test(unit)) return 1e3;
  return units[unit] ?? 1;
};
const pct = /(-?\d+(?:\.\d+)?)\s*[%％]/g;
const rounded = (value: number, display: string) => {
  const decimals = display.split('.')[1]?.length ?? 0;
  return Number.isFinite(value) && Math.abs(value - cleanNumber(display)) < 0.5 * 10 ** -decimals + 1e-9;
};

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
  const quoted = passages.filter((p) => refs.includes(p.queryId));
  const source = quoted.map((p) => p.text).join('\n');
  if (unsupportedSpreadAttribution(text, source))
    return '披露只解释了单项增速，不能把两个增速的差额说成公司已作归因。';
  const snapshots = job.queries.filter(
    (q) => q.symbol === job.symbol && q.source === 'company_snapshot' && refs.includes(q.queryId),
  );
  const metrics = snapshots.flatMap((q) =>
    Object.values(
      (q.data as { metrics?: Record<string, { value: number | null; unit: string }> })?.metrics ?? {},
    ),
  );
  const rates = [...source.matchAll(pct)].map((m) => Number(m[1]));
  const dollars = metrics.filter((m) => m.unit === 'USD' && m.value != null).map((m) => m.value!);
  rates.push(
    ...metrics.filter((m) => ['percent', '%'].includes(m.unit) && m.value != null).map((m) => m.value!),
  );
  const tableScales = new Set<number>();
  for (const p of quoted) {
    const scale = /in (millions|billions|thousands)\b/i.exec(p.text)?.[1]?.toLowerCase();
    const multiplier = scale ? amountScale(scale) : 0;
    if (multiplier) tableScales.add(multiplier);
    if (multiplier)
      for (const row of p.text.split('\n')) {
        const val = /^\$?\s*(\(?)(-?\d[\d,]*(?:\.\d+)?)\)?$/.exec(row.trim());
        if (val) dollars.push((val[1] ? -1 : 1) * cleanNumber(val[2]!) * multiplier);
      }
    for (const match of p.text.matchAll(/\$\s*(-?\d[\d,]*(?:\.\d+)?)\s*(billion|million|thousand)?/gi)) {
      const unit = match[2]?.toLowerCase();
      dollars.push(cleanNumber(match[1]!) * (unit ? amountScale(unit) : multiplier || 1));
    }
  }
  const { calculated, contradiction, missingQuarter } = quarterlyChanges(quoted, text);
  if (missingQuarter) return '上年同期数据只能说明同比。环比判断需同时引用相邻两季的依据。';
  if (contradiction) return '环比方向与已引两份单季数据不符。';
  // A percentage and a percentage-point change are different quantities.
  for (const match of text.matchAll(pct)) {
    if (![...rates, ...calculated(match.index, 'percent')].some((n) => rounded(n, match[1]!)))
      return '所引片段无法核对百分比。';
  }
  for (const match of text.matchAll(amounts)) {
    const scale = amountScale(match[2] ?? '');
    const before = text.slice(Math.max(0, match.index - 12), match.index);
    const loss = /(?:亏损|损失|负(?:数|值|的)?|亏)(?:为|了|约|达|至|合计|为约|约为)?\s*$/.test(before);
    const value = match[1]!.replace(/^[（(](.+)[）)]$/, '-$1');
    const amount = loss && !value.startsWith('-') ? '-' + value : value;
    if (
      !dollars.some((n) => rounded(n / scale, amount)) &&
      !calculated(match.index, scale).some((n) => rounded(n, amount))
    )
      return '所引片段无法核对金额或单位。';
  }
  for (const match of text.matchAll(currencyPrefix)) {
    const scales = match[2] ? [amountScale(match[2])] : [1, ...tableScales];
    if (!scales.some((scale) => dollars.some((n) => rounded(n / scale, match[1]!))))
      return '所引片段无法核对金额或单位。';
  }
  if (
    /历史新高|创(?:下)?历史(?:最高|纪录)|all.time high/i.test(text) &&
    !/record high|highest (?:ever|in)|all.time high|historical high/i.test(source)
  )
    return '仅凭所列期间不能确认历史纪录。';
  if (
    /毛利(?:率|额)?[^。；]{0,52}(?:来自|归因|源于|带动|主要因|由于|主要由|驱动)/.test(text) &&
    !/无法|不足|未(?:取|披露|说明)|不能|假设|推测/.test(text)
  ) {
    const isRate = /毛利率/.test(text);
    const lines = source
      .split(/[\n。]|\.\s+/)
      .filter(
        (s) =>
          (isRate
            ? /gross (?:margin|profit)(?: percentage| rate|.*?\d+%)|毛利率/i
            : /gross (?:margin|profit)|毛利/i
          ).test(s) && /due to|driven|attribut|reflect|primarily (?:by|from)|影响|主要由|归因/i.test(s),
      );
    if (!lines.length || (/广告/.test(text) && !lines.some((s) => /advertis|广告/i.test(s))))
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
