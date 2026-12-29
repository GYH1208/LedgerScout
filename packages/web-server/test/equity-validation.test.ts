import test from 'node:test';
import assert from 'node:assert/strict';
import { unsupportedClaim } from '../src/equity-grounding.js';
import type { EquityJob } from '../src/equity-store.js';
import { checkedAnalysis, type Passage } from '../src/equity-passages.js';

const security = 'ACME';
const fetchedAt = '2026-11-01T00:00:00Z';
const job: EquityJob = {
  id: 'j',
  sessionId: 's',
  runId: 'r',
  researchDomain: 'us-equity',
  status: 'loading',
  symbol: security,
  question: '比较两期披露',
  createdAt: fetchedAt,
  counts: { modelRequests: 0, toolCalls: 0, dataHttpRequests: 0, elapsedMs: 0 },
  tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, unknownRequests: 0 },
  queries: ['q_sep', 'q_jun'].map((queryId, i) => ({
    queryId,
    source: 'SEC disclosure',
    symbol: security,
    fetchedAt,
    data: { filed: i ? '2026-07-31' : '2026-10-31' },
  })),
};

function check(rows: Passage[], valid: string[], invalid: string[]) {
  const issue = (text: string) =>
    unsupportedClaim(
      text,
      rows.map((r) => r.queryId),
      job,
      rows,
    );
  assert.deepEqual(
    valid.filter((text) => issue(text)),
    [],
    'supported statements rejected',
  );
  assert.deepEqual(
    invalid.filter((text) => !issue(text)),
    [],
    'unsupported statements accepted',
  );
}

function statement(row: string, previous = false): Passage {
  return {
    queryId: previous ? 'q_jun' : 'q_sep',
    text: [
      'CONSOLIDATED STATEMENTS OF INCOME',
      '(in thousands)',
      'Three Months Ended',
      previous ? 'Six Months Ended' : 'Nine Months Ended',
      previous ? 'June 30,' : 'September 30,',
      '2026',
      '2025',
      '2026',
      '2025',
      row,
    ].join('\n'),
  };
}

const quarterly = [statement('Net income\n26\n34\n166\n99'), statement('Net income\n115\n34\n140\n65', true)];

test('relative dates in comparisons refer to the same quarters as standalone amounts', () => {
  check(
    quarterly,
    [
      '本季净利润同比从34千美元降至26千美元。',
      '上季净利润同比上升。',
      '上季净利润为115千美元。',
      '本季净利润环比下降。',
    ],
    [
      '本季净利润同比从34千美元升至115千美元。',
      '本季净利润同比上升。',
      '上季净利润同比下降。',
      '上季净利润环比从115千美元降至26千美元。',
      '本季净利润为115千美元。',
    ],
  );
});

test('six and nine months denote cumulative amounts even without an explicit 累计 label', () => {
  check(
    quarterly,
    [
      '截至2026年9月30日止九个月净利润为166千美元。',
      '截至2026年6月30日止6个月净利润为140千美元。',
      '截至9月30日止九个月净利润同比上升。',
      '截至9月30日止三个月净利润同比下降。',
    ],
    [
      '截至2026年9月30日止九个月净利润为26千美元。',
      '截至2026年6月30日止六个月净利润为115千美元。',
      '截至9月30日止九个月净利润同比从34千美元降至26千美元。',
    ],
  );
});

test('a date in each column identifies the current quarter even without separate year labels', () => {
  for (const [dates, values] of [
    ['September 30, 2026\nSeptember 30, 2025', '7\n3'],
    ['September 30, 2025\nSeptember 30, 2026', '3\n7'],
  ]) {
    const text =
      'CONSOLIDATED STATEMENTS OF INCOME\n(in millions)\nThree Months Ended\n' +
      dates +
      '\nNet income\n' +
      values;
    check(
      [{ queryId: 'q_sep', text }],
      ['本季净利润为7百万美元。', '2025年第三季度净利润为3百万美元。', '第三季度净利润同比上升。'],
      ['本季净利润为3百万美元。', '第三季度净利润同比下降。', '截至2026年9月29日的净利润为7百万美元。'],
    );
  }
});

const turnaround = [
  statement('Revenues\n28,650\n24,220\n77,570\n64,570\nNet income (loss)\n1,680\n530\n1,290\n1,010'),
  statement('Revenues\n25,150\n21,880\n48,920\n40,350\nNet income (loss)\n(420)\n380\n(390)\n480', true),
];

test('filing dates, English reporting dates and prior-year labels stay distinct', () => {
  check(
    turnaround,
    [
      '报告1（2026年10月31日提交的10-Q）列示截至2026年9月30日的三个月净利润为1,680千美元（收入28,650千美元）。',
      '报告3（2026年7月31日提交的10-Q）列示截至2026年6月30日的三个月净利润为(420)千美元，即亏损420千美元（收入25,150千美元）。',
      'Nine Months Ended September 30, 2026 累计净利润为 1,290 千美元；Six Months Ended June 30, 2026 累计净利润为 (390) 千美元。',
      '截至2026年9月30日止三个月的去年同期（2025年）净利润为530千美元，截至2026年6月30日止三个月的去年同期为380千美元。',
    ],
    [
      '报告1（2026年10月30日提交的10-Q）列示截至2026年9月30日的三个月净利润为1,680千美元。',
      'Nine Months Ended September 30, 2026 累计净利润为 1,680 千美元。',
      'Six Months Ended September 30, 2026 累计净利润为 (390) 千美元。',
      '截至2026年9月30日止三个月的去年同期净利润为1,680千美元。',
    ],
  );
});

test('a typographical minus sign remains part of a signed and a bare amount', () => {
  check(
    turnaround,
    ['上季净利润为−420千美元。', '上季净利润为－420。'],
    ['本季净利润为−1,680千美元。', '本季净利润为－1,680千美元。', '本季净利润为−13。'],
  );
});

test('a turnaround requires the asserted sign transition, including with reported endpoints', () => {
  check(
    turnaround,
    [
      '净利润环比扭亏为盈。',
      '净利润同比由盈转亏。',
      '上季净利润同比由盈转亏。',
      '按 Net income (loss) 对照：上一季（截至2026年6月30日止三个月）为(420)千美元，最新一季（截至2026年9月30日止三个月）为1,680千美元，环比变动额为+2,100千美元。',
      '净利润环比从亏损420千美元转为盈利1,680千美元，增加2,100千美元。',
    ],
    [
      '净利润环比由盈转亏。',
      '本季净利润同比扭亏为盈。',
      '上季净利润同比由亏转盈。',
      '净利润环比从亏损420千美元转为盈利1,680千美元，增加1,260千美元。',
      '净利润环比从亏损420千美元转为盈利1,680千美元，变动额-2,100千美元。',
    ],
  );
});

test('a narrowing loss means a smaller absolute loss and a higher signed profit', () => {
  check(
    [statement('Net income (loss)\n(3)\n(7)\n50\n40')],
    ['净亏损同比减少。', '净亏损同比收窄。', '净亏损同比从7千美元减少至3千美元。', '净利润同比上升。'],
    ['净亏损同比增加。', '净亏损同比扩大。', '净利润同比由亏转盈。', '净利润同比下降。'],
  );
});

test('the explanation following a turnaround may repeat both values without relabeling the loss', () => {
  const explanation =
    '单季净利润由亏转盈，即扭亏成立：2026年6月30日止三个月为净亏损(420)千美元，2026年9月30日止三个月为净利润1,680千美元。';
  check(
    turnaround,
    [explanation],
    [
      explanation.replace('由亏转盈', '由盈转亏'),
      explanation.replace('420', '390'),
      explanation.replace('1,680', '1,290'),
    ],
  );
});

test('a nine-month less six-month bridge must reconcile to the actual current quarter', () => {
  const bridge =
    '累计到 9 个月的净利润 1,290 千美元，减去上半年累计净亏损 (390) 千美元，差额为 1,680 千美元，与单季净利润 1,680 千美元一致。';
  check(
    turnaround,
    [bridge],
    [
      bridge.replace('1,290', '1,010'),
      bridge.replace('(390)', '(420)'),
      bridge.replace('1,680', '900'),
      bridge.replace('1,680 千美元一致', '1,290 千美元一致'),
    ],
  );
  const inconsistent = { ...turnaround[0]!, text: turnaround[0]!.text.replace('1,680', '1,780') };
  check([inconsistent, turnaround[1]!], [], [bridge.replaceAll('1,680', '1,780')]);
});

test('each amount in a list of cumulative differences must also be the same reported single quarter', () => {
  const current = statement('Operating income\n120\n95\n430\n390\nNet income\n26\n34\n166\n99');
  const previous = statement('Operating income\n130\n89\n310\n295\nNet income\n115\n34\n140\n65', true);
  const text = '九个月累计值较六个月累计值增加营业利润120、净利润26（千美元），与最新单季数值一致。';
  check(
    [current, previous],
    [text],
    [
      text.replace('120', '130'),
      text.replace('26', '140'),
      text.replace('26', '120'),
      text.replace('增加', '环比增加'),
      text.replace('增加', '同比增加'),
      text.replace('增加', '减少'),
      text.replace('千美元', '百万美元'),
      text.replace('九个月', '六个月'),
    ],
  );
  check([current], [], [text]);
  check([{ ...current, text: current.text.replace('430', '420') }, previous], [], [text]);
  check([{ ...current, text: current.text.replace('26\n34', '36\n34') }, previous], [], [text]);
});

const combined = statement('Revenues\n120\n100\n280\n210\nIncome from operations\n16\n20\n42\n54');
const segment = [
  {
    queryId: 'q_sep',
    text: 'Segment operating income (loss) (in millions)\nThree Months Ended\nSeptember 30,\n2026\n2025\nNorthwind Cloud\n93\n74',
  },
  {
    queryId: 'q_jun',
    text: 'Segment operating income (loss) (in millions)\nThree Months Ended\nJune 30,\n2026\n2025\nNorthwind Cloud\n114\n81',
  },
];

test('an explicit business cannot inherit the consolidated total or another business', () => {
  check(
    [combined],
    ['公司整体营业利润为16千美元。'],
    [
      'Northwind Cloud 分部营业利润为16千美元。',
      'Retail 营业利润为16千美元。',
      'Retail 分部第三季度营收为120千美元。',
      '零售业务本季营收为120千美元。',
      'Retail 2026 Q3 营收为120千美元。',
    ],
  );
  check(
    segment,
    ['Northwind Cloud 分部营业利润为93百万美元。'],
    [
      'Retail 分部营业利润为93百万美元。',
      'Retail 业务营业利润同比增长。',
      '零售分部营业利润为93百万美元。',
      '公司整体营业利润为93百万美元。',
      '合并营业利润同比增长。',
    ],
  );
});

test('a shared direction or a list of reported figures applies to every named metric', () => {
  check(
    [combined],
    ['第三季度营收和营业利润分别为120千美元和16千美元。', '第三季度营收同比增长，营业利润同比下降。'],
    [
      '营收与营业利润同比均增长。',
      '营业利润和营收同比均下降。',
      '第三季度营收和营业利润同比增长。',
      '第三季度营收和营业利润分别为16千美元和120千美元。',
    ],
  );
});

test('dated bare amounts and a missing explanation retain the correct quarterly comparison', () => {
  const change =
    'Northwind Cloud 分部营业利润环比下降，由截至2026年6月30日的三个月 114 变为截至2026年9月30日的三个月 93，减少21（以原表单位百万美元计）。';
  const gap =
    '两份管理层解释均为同比（对比2025年同期），本轮已读原文未提供对Northwind Cloud分部营业利润环比下降的管理层归因。';
  check(
    segment,
    [change, gap],
    [change.replace(' 114 ', ' 128 '), change.replace('21', '22'), gap.replace('环比下降', '环比上升')],
  );
});

const margins = {
  queryId: 'q_sep',
  text:
    'Gross margin percentages (in millions)\n2026\n2025\nGross margin percentage:\nProducts\n33%\n30%\nServices\n48.4%\n51%\n' +
    'Products gross margin percentage increased primarily due to lower material costs.\n' +
    'Services gross margin percentage declined primarily due to higher hosting costs, partially offset by improved capacity utilization.',
};

test('each named business retains its own rates and percentage-point change', () => {
  const amounts =
    '毛利率表头列示两种期间（依次为2026、2025），其中 Products 毛利率为2026年33%、2025年30%，Services 毛利率为2026年48.4%、2025年51%。';
  check(
    [margins],
    [
      amounts,
      'Products 和 Services 毛利率分别为33%和48.4%。',
      'Products 和 Services 毛利率分别从30%升至33%、从51%降至48.4%。',
      'Products 毛利率上升3个百分点，Services 毛利率下降2.6个百分点。',
    ],
    [
      amounts.replace('48.4%', '33%'),
      'Products 和 Services 毛利率分别为48.4%和33%。',
      'Products 和 Services 毛利率分别从51%降至48.4%、从30%升至33%。',
      'Products 和 Services 毛利率均上升。',
      'Products 毛利率上升99个点。',
      'Products 毛利率上升9900 basis points。',
      'Products 毛利率上升99pct。',
    ],
  );
});

test('a margin heading leaves each following business attached to its own row', () => {
  const table = {
    ...margins,
    text: margins.text.replace(
      'Gross margin percentage:',
      'Gross margin:\nProducts\n90\n68\nServices\n121\n102\nGross margin percentage:',
    ),
  };
  const rate =
    '最新 10-K 的表格以百万美元为单位列示 2026 年与 2025 年的毛利率：Products 毛利率从 2025 年的 30.0% 变为 2026 年的 33.0%，按百分点计算上升 3.0 个百分点。';
  const amount =
    '区分毛利额与毛利率：产品毛利额由 68 百万美元增至 90 百万美元，服务毛利额由 102 百万美元增至 121 百万美元。';
  const short =
    '需区分毛利额与毛利率：表中毛利额单位为百万美元，Products 为 90（2026）对 68（2025），Services 为 121（2026）对 102（2025）。';
  const repeated = 'Services 毛利率在同一表中为 48.4%（2026）对 51.0%（2025），即由 51.0% 下降至 48.4%。';
  check(
    [table],
    [rate, amount, short, repeated],
    [
      rate.replace('Products', 'Services'),
      rate.replace('上升 3.0', '上升 2.6'),
      amount.replace(' 68 ', ' 102 '),
      amount.replace(' 121 ', ' 90 '),
      short.replace('121（2026）', '90（2026）'),
      short.replace('68（2025）', '68（2026）'),
      repeated.replace('由 51.0%', '由 48.4%'),
      repeated.replace('至 48.4%', '至 51.0%'),
    ],
  );
});

test('the direction of an attributed cost is separate from the direction of its margin', () => {
  check(
    [margins],
    [
      '管理层披露的 Products 毛利率变化原因是材料成本下降（lower material costs）。',
      'Products 毛利率上升，主要由于材料成本下降。',
      'Services 毛利率下降，主要由于托管成本增加，部分被利用率改善抵消。',
      'Products 毛利率上升，主要由于材料成本下降；Services 毛利率下降，主要由于托管成本增加。',
    ],
    [
      'Products 毛利率下降，主要由于材料成本下降。',
      'Services 毛利率下降，主要由于材料成本下降。',
      'Products 毛利率上升，主要由于托管成本增加。',
      'Products 毛利率上升，主要由于材料成本上升。',
      'Products 毛利率上升，主要由于托管成本增加；Services 毛利率下降，主要由于材料成本下降。',
    ],
  );
});

test('narrative percentages cannot be reversed or rebound to the wrong endpoint', () => {
  const prose = {
    queryId: 'q_sep',
    text: 'Horizon Cloud gross margin percentage decreased to 59% from 65% primarily due to higher computing cost.',
  };
  check(
    [prose],
    ['Horizon Cloud 毛利率从65%降至59%。', '云毛利率降至59%。'],
    [
      'Horizon Cloud 毛利率从59%升至65%。',
      '云毛利率增长至59%。',
      '云毛利率降至65%。',
      '云毛利率降至61%。',
      'Horizon Cloud 毛利率上升。',
    ],
  );
  const rise = { ...prose, text: 'Horizon Cloud gross margin percentage increased from 59% to 65%.' };
  check([rise], ['云毛利率从59%升至65%。'], ['云毛利率降至65%。', '云毛利率从65%降至59%。']);
});

test('a stated computing-cost driver cannot support an unrelated retail explanation', () => {
  const text =
    'Horizon Cloud gross margin percentage decreased to 59% from 65% primarily due to higher computing cost.';
  check(
    [{ queryId: 'q_sep', text }],
    ['Horizon Cloud 毛利率降至59%，主要由于计算成本增加。', '云毛利率下降，主要源于算力成本上升。'],
    ['Horizon Cloud 毛利率降至59%，主要由于零售业务扩张。', '云毛利率下降，主要源于算力成本下降。'],
  );
});

test('a narrative margin still needs to match the named business', () => {
  const text =
    'Products gross margin percentage decreased to 59% from 65% primarily due to higher computing cost.';
  check(
    [{ queryId: 'q_sep', text }],
    ['产品毛利率从65%降至59%。', '产品毛利率为59%。'],
    ['服务毛利率从65%降至59%。', '服务毛利率上升至59%。', '服务毛利率为59%。', '服务毛利率下降。'],
  );
});

const operatingStatement = statement(
  'Revenues\n120\n100\n280\n210\nOperating expenses\n95\n80\n208\n150\n' +
    'Operating income\n25\n20\n72\n60\nIncome tax expense\n6\n4\n17\n14\nNet income\n19\n16\n55\n46',
);

test('a filing date labelled 申报 is checked separately from the reporting date', () => {
  const text =
    '最新10-Q（2026-10-31 申报）列示，截至2026年9月30日止三个月，公司合并营业利润为25千美元，上年同期为20千美元，同比增加5千美元。';
  check(
    [operatingStatement],
    [text, text.replace('2026-10-31', '2026年10月31日')],
    [
      text.replace('10-31', '10-30'),
      text.replace('9月30日', '9月29日'),
      text.replace('同比', '环比'),
      text.replace('增加5', '增加6'),
    ],
  );
});

test('tax and operating expenses following a revenue amount have their own dated cells', () => {
  const text =
    '本季净利润为19千美元，上年同期为16千美元；营业收入120千美元（上年100千美元），营业费用95千美元（上年80千美元），所得税费用为6千美元，上年同期为4千美元。';
  check(
    [operatingStatement],
    [text, 'Operating income 本季为25（上年同期20），Income tax expense 本季为6（上年同期4）。'],
    [
      text.replace('营业费用95', '营业费用120'),
      text.replace('所得税费用为6', '所得税费用为19'),
      text.replace('同期为4', '同期为17'),
      'Income tax expense 本季为25千美元。',
    ],
  );
});

test('amounts listed in table order follow the actual year headings and stay on their own rows', () => {
  const text =
    '两期对应营业收入分别为120千美元和100千美元，营业费用分别为95千美元和80千美元，所得税费用分别为6千美元和4千美元。';
  const nested = '单季净利润为19，上年同期为16（所得税费用由上年的4升至6）。';
  check(
    [operatingStatement],
    [text, nested],
    [
      text.replace('120千美元和100', '100千美元和120'),
      text.replace('和80', '和95'),
      text.replace('和4', '和14'),
      nested.replace('为16', '为4'),
      nested.replace('的4', '的16'),
      nested.replace('升至6', '升至4'),
    ],
  );
  const earlierFirst = {
    ...operatingStatement,
    text: operatingStatement.text.replaceAll('2026\n2025', '2025\n2026').replace('120\n100', '100\n120'),
  };
  check([earlierFirst], ['营业收入分别为100千美元和120千美元。'], ['营业收入分别为120千美元和100千美元。']);
});

test('a translated subscription row is bound to the entire product name and ends at the revenue total', () => {
  const report = statement(
    'Revenues:\nNorth Star subscriptions\n28\n24\n78\n65\nOther subscriptions\n90\n72\n200\n155\n' +
      'Total revenues\n118\n96\n278\n220\nTotal operating expenses\n81\n69\n196\n161\n' +
      'Customer acquisition costs\n17\n12\n54\n41\nNet income\n31\n22\n71\n48',
  );
  const text =
    '本季North Star订阅收入为28千美元，公司合并净利润为31千美元；无法据此判断North Star的盈利情况。';
  check(
    [report],
    [
      text,
      text.replace('订阅', ' subscriptions '),
      'North Star 订阅收入同比从24增长至28，增加4。',
      'North Star subscriptions 本季（2026 年）为28、上年同期（2025 年）为24。',
      'Total operating expenses 本季为81千美元。',
    ],
    [
      text.replace('28', '118'),
      text.replace('28', '90'),
      text.replace('28', '78'),
      text.replace('公司合并', 'North Star'),
      'South Star订阅收入为118千美元。',
      'SuperNorth Star订阅收入为28千美元。',
      'North Star subscriptions 本季（2026 年）为90、上年同期（2025 年）为24。',
      'Other subscriptions 本季为28、上年同期为24。',
      'Total operating expenses 本季为118千美元。',
      '公司合并收入为81千美元。',
      '公司合并收入为17千美元。',
    ],
  );
});

test('a prior-period continuation after a semicolon stays on the same scope, row and duration', () => {
  check(
    [operatingStatement, segment[0]!],
    [
      '本季净利润为19千美元；上年同期为16千美元。',
      'Northwind Cloud 分部营业利润为93百万美元；去年同期为74百万美元。',
    ],
    [
      '本季净利润为19千美元；上年同期为4千美元。',
      '本季净利润为19千美元；上年同期为46千美元。',
      '本季净利润为19千美元；上年同期为19千美元。',
      'Northwind Cloud 分部营业利润为93百万美元；去年同期为20千美元。',
      'Northwind Cloud 分部营业利润为93百万美元；去年同期为93。',
    ],
  );
});

test('a sequential calculation after a semicolon must agree with both named quarters', () => {
  const text =
    '单季净利润（Net income，单位为千美元）分别为：截至2026年6月30日的三个月115，截至2026年9月30日的三个月26；环比由115变动至26，变化额为-89。';
  check(
    quarterly,
    [text],
    [
      text.replace('由115', '由114'),
      text.replace('至26', '至25'),
      text.replace('-89', '+89'),
      text.replace('环比', '同比'),
    ],
  );
});

test('a consolidated revenue breakdown checks each named subscription row and operating expenses', () => {
  const report = statement(
    'Revenues:\nOrbit subscriptions\n28\n24\n78\n65\nOther subscriptions\n90\n72\n200\n155\n' +
      'Total revenues\n118\n96\n278\n220\nTotal operating expenses\n81\n69\n196\n161\n' +
      'Operating income\n37\n27\n82\n59\nIncome tax expense\n6\n5\n11\n11\nNet income\n31\n22\n71\n48',
  );
  const amounts =
    '公司合并总收入118千美元（其中 Orbit 订阅28千美元、其他订阅90千美元），合并总运营费用81千美元，合并运营利润37千美元、所得税费用6千美元。';
  const other = '该报表还列示同期总收入118千美元、总经营费用81千美元、经营利润37千美元和所得税费用6千美元。';
  check(
    [report],
    [amounts, other],
    [
      amounts.replace('28千美元', '90千美元'),
      amounts.replace('90千美元', '28千美元'),
      amounts.replace('运营利润37', '运营利润81'),
      other.replace('费用81', '费用118'),
      '合并利润表显示，Galaxy订阅收入为118千美元。',
      '合并利润表显示，Orbit净利润为31千美元。',
    ],
  );
});

const divergentMargins = {
  queryId: 'q_sep',
  text: [
    'Gross margin and gross margin percentages (in millions)',
    'Three Months Ended',
    'September 30,',
    '2025',
    '2026',
    'Gross margin:',
    'Services',
    '60',
    '70',
    'Gross margin percentage:',
    'Services',
    '30%',
    '28%',
    'Services gross margin increased due to higher subscription volume.',
    'Services gross margin percentage fell due to higher per-unit licensing costs.',
  ].join('\n'),
};

test('a repeated growth calculation still needs the same pair of amounts and direction', () => {
  const text =
    'Services 单季毛利额同比增长：2025 年同期 60 百万美元，2026 年同期 70 百万美元，增加 10 百万美元，约增 16.7%；该约增 16.7% 为按原值计算。';
  check(
    [divergentMargins],
    [text],
    [
      text.replace('该约增 16.7%', '该约增 17.7%'),
      text.replace('该约增', '该约降'),
      text.replace('该约增', '该环比约增'),
      text.replace('该约增', '毛利率约增'),
      text.replace('该约增', 'Products 毛利额约增'),
    ],
  );
});

test('bare endpoints after dated parentheses and a restated difference retain their units and signs', () => {
  const text =
    'Services 单季毛利额：前值（2025 年截至 9 月 30 日止三个月）60，后值（2026 年同期）70，变动 +10；表头标注单位为 dollars in millions，即 +10 百万美元。';
  check(
    [divergentMargins],
    [text, text.split('；')[0]!],
    [
      text.replace('）60', '）61'),
      text.replace('）70', '）71'),
      text.replace('9 月', '6 月'),
      text.replace('2025', '2026'),
      text.replace('即 +10', '即 -10'),
      text.replace('即 +10', '即 +60'),
      text.replace('millions', 'thousands'),
      text.replace('百万美元', '千美元'),
    ],
  );
});

test('opposing gross profit and margin trends are checked independently of the stated cost driver', () => {
  const opposed = '两者同比方向不一致：毛利额上升、毛利率下降。';
  const cause = 'Services 毛利率下降主要由于单位授权成本（per-unit licensing costs）上升。';
  const contrast = '公司对毛利率下降给出的原因与毛利额上升的原因不同：per-unit licensing costs 上升。';
  check(
    [divergentMargins],
    [
      opposed,
      cause,
      contrast,
      'Services 毛利额增加主要由于订阅量（subscription volume）提高。',
      'Services 毛利率从30%降至28%；原因主要由于单位许可成本上升。',
    ],
    [
      opposed.replace('上升', '下降'),
      opposed.replace('下降', '上升'),
      cause.replace('毛利率下降', '毛利率上升'),
      cause.replace('上升', '下降'),
      cause.replace('毛利率下降', '毛利额上升'),
      contrast.replace('costs 上升', 'costs 下降'),
      contrast.replace('毛利额上升', '毛利额下降'),
      contrast.replace('per-unit licensing costs', 'subscription volume'),
      'Services 毛利率下降主要由于订阅量上升。',
      'Services 毛利额上升主要由于订阅量下降。',
      'Services 毛利率从30%降至28%；原因主要由于订阅量上升。',
      'Services 毛利率下降主要由于单位许可成本降低。',
      'Services 单季毛利率下降主要由于较低的许可成本。',
      'Services 单季毛利率下降主要由于订阅成本增加。',
    ],
  );
  const noAmountReason = divergentMargins.text.replace(/Services gross margin increased.*\n/, '');
  check([{ ...divergentMargins, text: noAmountReason }], [cause], [contrast]);
});

test('a gap about absent margin rows is not an attribution to a different line item', () => {
  check(
    [operatingStatement],
    ['利润表未列示毛利额及毛利率，也未在营业利润或净利润的环比变化处给出业绩归因。'],
    ['利润表未列示销售额。毛利率下降主要由于材料成本增加。'],
  );
});

test('an ordered list of two margin drivers cannot swap their attributions', () => {
  const reasons = '毛利额与毛利率分别由订阅量变化和单位授权成本变化解释，属于公司自述的驱动因素。';
  check(
    [divergentMargins],
    [reasons],
    [reasons.replace('毛利额与毛利率', '毛利率与毛利额'), reasons.replace('订阅量', '广告')],
  );
});

test('a comparison in time order may repeat the same two endpoints in a calculation note', () => {
  const comparison = 'Services 毛利额 2025 年同期 60、2026 年 70，同比增加 10 百万美元（由 60 升至 70）。';
  check(
    [divergentMargins],
    [comparison],
    [
      comparison.replace('由 60', '由 70'),
      comparison.replace('年 70', '年 71'),
      comparison.replace('至 70', '至 71'),
      comparison.replace('增加 10', '增加 11'),
      comparison.replace('同比', '环比'),
    ],
  );
});

test('parenthesized arrows and their summary must preserve both individual trends and businesses', () => {
  const summary =
    '单季 Services 毛利额（60 百万美元→70 百万美元，上升）与毛利率（30%→28%，下降）同比不同向：金额增加但占比下降。';
  check(
    [divergentMargins],
    [summary],
    [
      summary.replace('上升', '下降'),
      summary.replace('下降', '上升'),
      summary.replace('金额增加', '金额减少'),
      summary.replace('占比下降', '占比上升'),
      summary.replace('→70', '→71'),
      summary.replace('同比', '环比'),
      'Services 毛利额同比上升、Products 毛利率同比下降。',
    ],
  );
});

test('a joint heading with a repeated rate label does not assign monetary amounts to the rate', () => {
  const text =
    'Services 单季（截至9月30日的三个月）毛利额与毛利率为：2025年60百万美元、2026年70百万美元；毛利率2025年30%、2026年28%。';
  check(
    [divergentMargins],
    [text],
    [
      text.replace('60百万', '30百万'),
      text.replace('70百万', '60百万'),
      text.replace('30%', '60%'),
      text.replace('28%', '30%'),
      text.replace('9月30日', '6月30日'),
    ],
  );
});

test('a named segment and the consolidated business can have opposing trends in the same sentence', () => {
  const text = '在Northwind Cloud分部同比上升的情况下，公司合并营业利润本季同比下降。';
  check(
    [combined, segment[0]!],
    [text],
    [text.replace('上升', '下降'), text.replace('下降', '上升'), text.replace('同比上升', '环比上升')],
  );
});

test('a segment driver cannot be attributed to the consolidated company or a different comparison', () => {
  const report = {
    ...segment[0]!,
    text:
      segment[0]!.text +
      '\nNorthwind Cloud segment operating income increased year over year due to higher utilization.',
  };
  const reason = 'Northwind Cloud 分部营业利润同比上升的主因是产能利用率提高。';
  check(
    [operatingStatement, report],
    [reason],
    [
      reason.replace('Northwind Cloud 分部', '公司合并'),
      reason.replace('提高', '降低'),
      '公司合并营业利润上升主要是产能利用率提高。',
      reason.replace('同比', '环比'),
    ],
  );
});

test('a conflicting table introduction is omitted only when the consolidated claim stands on its own', () => {
  const total = '公司合并口径的营业利润为25千美元，上年同期为20千美元，同比增加5千美元。';
  const intro = '同一张分部利润表中，';
  const raw = {
    claims: [intro + total, intro + total.replace('25', '93')].map((text) => ({
      text,
      sourceRefs: ['q_sep'],
    })),
  };
  const result = checkedAnalysis(raw, job, [operatingStatement, segment[0]!], new Set());
  assert.equal(result.analysis, total + ' [q_sep]');
  assert.deepEqual(result.claims, [{ text: total, sourceRefs: ['q_sep'] }]);
  assert.equal(checkedAnalysis(raw, job, [segment[0]!], new Set()).analysis, '');
});
