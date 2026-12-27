import test from 'node:test';
import assert from 'node:assert/strict';
import { unsupportedClaim } from '../src/equity-grounding.js';
import type { EquityJob } from '../src/equity-store.js';
import type { Passage } from '../src/equity-passages.js';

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
