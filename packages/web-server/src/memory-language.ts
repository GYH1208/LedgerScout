import type { MemoryItem, MemoryKind } from './memory-store.js';

// Ordered, explicit signals from the user's own question only. Never infer a
// preference from a one-off request or read assistant answers, files or tools.
const signals: [MemoryKind, RegExp][] = [
  ['todo', /^(?:我的)?(?:待办|待核实|下次(?:请)?(?:提醒我|跟进|检查|核对|复查|关注)|(?:请)?提醒我|后续(?:需要|要|请)?(?:跟进|核对|验证|复盘)|todo\b|remind me\b)/i],
  ['hypothesis', /^(?:我(?:的)?(?:长期)?(?:假设|猜想|猜测|推测)|(?:长期|研究)假设|假设[：:]|(?:my hypothesis|i suspect|i assume)\b)/i],
  ['judgment', /^(?:我(?:的)?(?:长期|仍然|现在|不再)?(?:认为|觉得|判断|看好|看空|看多|观点|预计)|长期(?:判断|看好|看空)|i (?:believe|think|expect)\b|my thesis\b)/i],
  ['preference', /^(?:我(?:的)?(?:更|比较|最|长期|一直|持续|通常|不|不再)?(?:偏好|喜欢|习惯|关注|跟踪|关心|看重|重视)|(?:长期|持续|重点)(?:关注|跟踪)|(?:以后|今后|往后|每次|默认|请始终|我希望以后)(?:都|请|优先|用|先|回答|默认|分析|仅|只|不要|避免|别用)|i (?:prefer|always|usually|follow)\b|(?:please )?always\b)/i],
  ['fact', /^(?:这个)?事实[：:]|^my (?:time horizon|portfolio)\b/i],
];

export function suggestions(question: string) {
  const results: { kind: MemoryKind; text: string }[] = [];
  for (const part of question.split(/[。；;！!\n]+|(?<=[.?？])\s+/u)) {
    const text = part.replace(/^\s*(?:请|帮我)?记住[，,:：\s]*/, '')
      .replace(/[，,]\s*(?:帮我|请(?:分析|计算|查|比较|对比)|这次|这轮|本次|please\b).*$/i, '')
      .trim().replace(/\.$/, '');
    if (text.length < 4 || text.length > 180 || /[?？]/.test(text)) continue;
    const match = signals.find(([, pattern]) => pattern.test(text));
    if (match) results.push({ kind: match[0], text });
    if (results.length === 3) break;
  }
  return results;
}

const companies: [string, RegExp][] = [
  ['NVDA', /英伟达|英偉達|辉达|\b(?:nvda|nvidia)\b/i],
  ['TSM', /台积电|台積電|台湾积体电路|\btsm(?:c)?\b/i],
  ['AAPL', /苹果|\b(?:aapl|apple)\b/i],
  ['MSFT', /微软|\b(?:msft|microsoft)\b/i],
  ['TSLA', /特斯拉|\b(?:tsla|tesla)\b/i],
  ['GOOGL', /谷歌|\b(?:googl?|google|alphabet)\b/i],
  ['AMZN', /亚马逊|\b(?:amzn|amazon|aws)\b/i],
  ['META', /脸书|\b(?:meta|facebook)\b/i],
  ['AMD', /超微半导体|\bamd\b/i],
  ['INTC', /英特尔|\b(?:intc|intel)\b/i],
  ['AVGO', /博通|\b(?:avgo|broadcom)\b/i],
  ['ASML', /阿斯麦|\basml\b/i],
  ['MU', /美光|\b(?:mu|micron)\b/i],
  ['ORCL', /甲骨文|\b(?:orcl|oracle)\b/i],
  ['BABA', /阿里巴巴|\b(?:baba|alibaba)\b/i],
];
const topics: [string, RegExp][] = [
  ['半导体', /半导体|芯片|晶圆|\b(?:semiconductors?|chips?)\b/i],
  ['数据中心', /数据中心|算力中心|\bdata\s*cent(?:er|re)s?\b/i],
  ['人工智能', /人工智能|大模型|\b(?:ai|artificial intelligence|llms?)\b/i],
  ['自由现金流', /自由现金流|\b(?:fcf|free cash\s*flows?)\b/i],
  ['经营现金流', /经营(?:性|活动)?现金流|\b(?:ocf|operating cash\s*flows?)\b/i],
  ['现金流', /现金流|\b(?:cash\s*flows?|fcf|ocf)\b/i],
  ['资本开支', /资本(?:性)?(?:支出|开支)|\b(?:capex|capital (?:expenditures?|spending))\b/i],
  ['毛利率', /毛利|\bgross (?:margins?|profit)\b/i],
  ['营收', /营收|营业收入|销售收入|销售额|\brevenues?\b/i],
  ['净利润', /净利(?:润|率)?|\bnet (?:income|profit)\b/i],
  ['估值', /估值|市盈率|\b(?:valuation|p\/e)\b/i],
  ['回购', /回购|\b(?:repurchases?|buybacks?)\b/i],
  ['分红', /分红|股息|派息|\bdividends?\b/i],
  ['应收账款', /应收(?:账|帐)?款|\breceivables?\b/i],
  ['库存', /存货|库存|\binventor(?:y|ies)\b/i],
  ['以太坊', /以太坊|以太币|\beth(?:ereum)?\b/i],
  ['转账', /转账|转入|转出|资金流向|\btransfers?\b/i],
  ['稳定币', /稳定币|\b(?:stablecoins?|usdt|usdc)\b/i],
  ['余额', /余额|持币|\bbalances?\b/i],
];

const abbreviations = new Set('AI LLM GPU CPU API SEC USD EUR CNY GAAP ADR ETF EPS EBITDA DCF ROE ROA ROIC PE PB PS PCE CPI GDP IPO ESG CEO CFO COO CTO IR US UK EU FY TTM YTD YOY QOQ CAGR KPI SaaS'.toUpperCase().split(' '));
export function concepts(text: string, tags: string[] = []) {
  const raw = [text, ...tags.map(t => t.length <= 5 ? t.toUpperCase() : t)].join(' ').normalize('NFKC');
  const matched = (list: typeof companies) => list.filter(([, regex]) => regex.test(raw)).map(([name]) => name);
  const issuers = new Set(matched(companies));
  // Preserve unfamiliar symbols without confusing reported metrics for issuers.
  for (const symbol of raw.match(/\b[A-Z]{2,5}(?:[.-][A-Z])?\b/g) ?? []) {
    if (!abbreviations.has(symbol) && !companies.some(([, re]) => re.test(symbol)) && !topics.some(([, re]) => re.test(symbol))) {
      issuers.add(symbol);
    }
  }
  return { companies: [...issuers], topics: matched(topics) };
}

// Index only explicit opposing choices. Topic overlap alone is not dissent.
const preferenceAxes: [RegExp, RegExp][] = [
  [/(?:中文|汉语|\bchinese\b)/i, /(?:英文|英语|\benglish\b)/i],
  [/简洁|简短|精简|简明|\bconcise\b/i, /详尽|详细|详实|\bdetailed\b/i],
  [/先.{0,4}结论|结论先行/, /先.{0,4}(?:证据|依据|过程)/],
];
function positions(item: MemoryItem) {
  const { text } = item;
  const result: [string, boolean][] = [];
  if (item.kind === 'preference') {
    preferenceAxes.forEach(([yes, no], i) => {
      if (yes.test(text) !== no.test(text) && !/(?:不要|不再|不喜欢|避免)/.test(text)) {
        result.push(['style' + i, yes.test(text)]);
      }
    });
    if (/表格|\btables?\b/i.test(text)) result.push(['table', !/(?:不要|不再|不喜欢|避免|别用|不用|without|avoid|no )/i.test(text)]);
  }
  if (item.kind === 'judgment' || item.kind === 'hypothesis') {
    const negative = /不(?:再)?看好|看空|看跌|悲观|\bbearish\b/i.test(text);
    const positive = /看好|看多|看涨|乐观|\bbullish\b/i.test(text.replace(/不(?:再)?看好/g, ''));
    if (negative !== positive) {
      const { companies } = concepts(text, item.tags);
      if (companies.length === 1) result.push(['outlook:' + companies[0], positive]);
    }
  }
  return result;
}

export function positionKeys(item: MemoryItem, opposite = false) {
  return positions(item).map(([axis, side]) => 'stance:' + axis + ':' + (opposite !== side));
}

export function conflictLookup(items: MemoryItem[]) {
  const index = new Map<string, string[]>();
  for (const item of items) {
    if (item.status !== 'active' || item.expired) continue;
    for (const key of positionKeys(item)) {
      if (!index.has(key)) index.set(key, []);
      index.get(key)!.push(item.id);
    }
  }
  return (candidate: MemoryItem) => {
    const ids = positionKeys(candidate, true).flatMap(key => index.get(key) ?? []);
    return [...new Set(ids)].filter(id => id !== candidate.id);
  };
}
