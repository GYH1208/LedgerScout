// Shared by research question parsing and memory indexing. The provider verifies the security before research.
export const companyAliases: [string, RegExp][] = [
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

export const financialAbbreviations = new Set('AI LLM GPU CPU API SEC USD EUR CNY GAAP ADR ETF EPS EBITDA DCF ROE ROA ROIC PE PB PS PCE CPI GDP IPO ESG CEO CFO COO CTO IR US UK EU FY TTM YTD YOY QOQ CAGR KPI SaaS'.toUpperCase().split(' '));
