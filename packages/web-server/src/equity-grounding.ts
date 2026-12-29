import { filingDates, rounded, scopedCells, unsupportedNumbers } from './equity-deltas.js';
import { amountScale, marginBusiness, metricOf, statementCells } from './equity-statements.js';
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

function supportsMarginDriver(claim: string, line: string) {
  const licensing = /(?:许可|授权)成本|licensing costs?/i;
  const volume = /订阅量|subscription volume/i;
  const subscriptionCosts = /订阅成本|subscription costs?/i;
  if (licensing.test(claim) && !licensing.test(line)) return false;
  if (volume.test(claim) && !volume.test(line)) return false;
  if (subscriptionCosts.test(claim) && !subscriptionCosts.test(line)) return false;
  const effect = claim
    .replace(/[（(][a-z -]+[）)]/gi, '')
    .replace(
      /[更较]([高低])的?([^，。；]{0,6}成本|订阅量)/g,
      (_, direction, name) => name + (direction === '高' ? '增加' : '减少'),
    );
  if (/(?:成本|costs?)\s*(?:增加|上升|上涨|提高)/i.test(effect) && /lower (?:[\w-]+ ){0,4}costs?/i.test(line))
    return false;
  if (/(?:成本|costs?)\s*(?:减少|下降|降低)/i.test(effect) && /higher (?:[\w-]+ ){0,4}costs?/i.test(line))
    return false;
  if (
    /(?:订阅量|subscription volume)\s*(?:增加|上升|提高)/i.test(effect) &&
    /lower subscription volume/i.test(line)
  )
    return false;
  if (
    /(?:订阅量|subscription volume)\s*(?:减少|下降|降低)/i.test(effect) &&
    /higher subscription volume/i.test(line)
  )
    return false;
  return true;
}

// An operating-profit explanation in a segment note is not evidence for
// the consolidated business, even when the two trends happen to agree.
function unsupportedUtilization(text: string, quoted: Passage[]) {
  const driver = /利用率|使用率|utilization/i;
  if (!driver.test(text)) return false;
  const cells = quoted.flatMap(statementCells).filter((cell) => cell.metric === 'operating');
  if (!cells.some((cell) => cell.scope)) return false;
  const scope = (s: string) => scopedCells(cells, { text: s, metric: 'operating' }, false);
  return text.split(/[。；;]/).some((claim) => {
    if (
      metricOf(claim) !== 'operating' ||
      !driver.test(claim) ||
      !/主因|主要|由于|归因|源于|原因|due to/i.test(claim) ||
      /未披露|无法|不足/.test(claim)
    )
      return false;
    const rows = scope(claim);
    return !quoted.some((p) =>
      p.text.split(/\n|\.\s+/).some((line) => {
        if (
          metricOf(line) !== 'operating' ||
          !driver.test(line) ||
          !/due to|driven|attribut|reflect|归因|主要由/i.test(line)
        )
          return false;
        if (!scope(line).some((cell) => rows.includes(cell))) return false;
        if (/环比/.test(claim) && !/sequential|quarter[- ]over[- ]quarter|环比/i.test(line)) return false;
        if (/(?:使用率|利用率)(?:提高|上升|改善)/.test(claim) && /lower|reduced|declining/i.test(line))
          return false;
        if (/(?:使用率|利用率)(?:降低|下降)/.test(claim) && /higher|improved|rising/i.test(line))
          return false;
        return true;
      }),
    );
  });
}

function unsupportedMarginAttribution(text: string, source: string) {
  const lines = source.split(/[\n。]|\.\s+/);
  // Keep the driver in the same business and statement as the margin.
  // Examples include a lower input cost and an offsetting utilization gain.
  const claims = text
    .replace(
      /((?:products|services|产品|服务)?\s*)(毛利[额率])[与和及、](毛利[额率])分别由([^，。；]{1,32}?)[与和及、]([^，。；]{1,32}?)解释/gi,
      '$1$2原因是$4；$1$3原因是$5',
    )
    .replace(/[；;](?=\s*(?:其)?原因)/g, '，')
    .replace(/未列示毛利[额率]?(?:[及和或、]毛利[额率]?)?(?:行项目)?(?=[，,])/g, '')
    .split(/[。；;]|，(?=\s*(?:products|services|产品|服务)\s*(?:毛利|gross))/i);
  return claims.some((claim) => {
    if (
      !/(?:毛利(?:率|额)?|gross (?:margin|profit))[^。；]{0,120}(?:来自|归因|源于|带动|主要因|由于|主要由|驱动|主因|原因是|原因不同|因为)/i.test(
        claim,
      ) ||
      /无法|不足|未(?:取|披露|说明)|不能|假设|推测/.test(claim)
    )
      return false;
    const scope = marginBusiness(claim);
    const subject = /毛利[额率]?|gross (?:margin|profit)(?: percentage| rate)?/i.exec(claim)![0];
    const rate = metricOf(subject) === 'margin';
    const sales = /(?:来自|归因于?|源于|由于|主要由)\s*(?:净)?销售额/.test(claim);
    const explanations = lines.filter((line) => {
      if (scope && marginBusiness(line) !== scope) return false;
      return (
        /gross (?:margin|profit)|毛利/i.test(line) &&
        /due to|driven|attribut|reflect|primarily (?:by|from)|影响|主要由|归因/i.test(line)
      );
    });
    const isRate = (line: string) =>
      /gross (?:margin|profit)(?: percentage| rate|.*?\d+%)|毛利率/i.test(line);
    if (/原因不同/.test(claim) && !explanations.some((line) => isRate(line) !== rate)) return true;
    return !explanations.some((line) => {
      if (isRate(line) !== rate || !supportsMarginDriver(claim, line)) return false;
      if (rate && sales && !/net sales|销售额/i.test(line)) return false;
      if (/广告/.test(claim) && !/advertis|广告/i.test(line)) return false;
      if (/零售/.test(claim) && !/retail|零售/i.test(line)) return false;
      if (/(?:算力|计算)成本/.test(claim) && !/comput(?:ing|e) costs?|(?:算力|计算)成本/i.test(line))
        return false;
      if (/材料成本/.test(claim) && !/material costs?|材料成本/i.test(line)) return false;
      if (/托管成本/.test(claim) && !/hosting costs?|托管成本/i.test(line)) return false;
      if (/利用率/.test(claim) && !/utilization|利用率/i.test(line)) return false;
      return true;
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
  const dates = [...text.matchAll(filingDates)].map(
    (m) => m[1] ?? m[2] ?? [m[3], m[4]!.padStart(2, '0'), m[5]!.padStart(2, '0')].join('-'),
  );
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
  const issue = unsupportedNumbers(text, quoted, (q, metric, statement) => {
    if (q.unit === 'points' || q.unit === 'basisPoints') return false;
    const isRate = q.unit === 'percent';
    const scale = typeof q.unit === 'number' ? q.unit : 1;
    const business = marginBusiness(statement);
    if (
      !business &&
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
        if (business && marginBusiness(line) !== business) continue;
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
  if (unsupportedMarginAttribution(text, source))
    return '毛利归因缺少对应的披露原文，不能用销售额驱动因素替代。';
  if (unsupportedUtilization(text, quoted))
    return '营业利润归因与所引披露的业务范围、比较期间或利用率方向不符。';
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
