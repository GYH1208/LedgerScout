import assert from 'node:assert/strict';
import test from 'node:test';
import { replayFiling } from './fixtures/filing.js';

const report = [
  'Gross margin percentages (dollars in millions)',
  '2025', '2024', 'Gross margin percentage:',
  'Services', '47%', '44%', 'Products', '38%', '35%',
  'Services gross margin percentage increased due to changes in the service mix.',
].join('\n');
const question = '服务毛利率两年各是多少？相差多少个百分点？公司披露的原因是什么？';
const explanation = '公司披露服务毛利率上升主要来自服务组合变化。';
const rephrased = '据公司披露，服务毛利率上升主要由于服务组合变化。';
const comparison = '服务毛利率从44%升至47%，提高3个百分点。';
const unsupported = '服务毛利率为99%。';
const statement =
  'CONSOLIDATED STATEMENTS OF INCOME\n(in millions)\n2025\n2024\nRevenues\n200\n160\nNet income\n50\n30';

async function retry(
  first: string[],
  second: string[],
  options: { text?: string; question?: string; truncated?: boolean } = {},
) {
  const { result } = await replayFiling(first, second, { question, text: report, ...options });
  assert.equal(result.counts.modelRequests, 2);
  assert.equal(result.counts.toolCalls, 1);
  assert.equal(result.counts.dataHttpRequests, 0);
  assert.deepEqual(result.answer?.sourceRefs, ['q_filing']);
  return result.answer!;
}

test('equal audit gaps prefer an additional verified rate comparison and preserve the attribution', async () => {
  const answer = await retry([explanation, unsupported], [rephrased, comparison, unsupported]);
  assert.match(answer.analysis, /44%.*47%.*3个百分点/);
  assert.match(answer.analysis, /服务组合变化/);
  assert.doesNotMatch(answer.analysis, /99%/);
  assert.ok(answer.dataGaps.some((gap) => /百分比/.test(gap)));
});

test('a requested verified point difference adds information beyond both endpoints', async () => {
  const endpoints = '服务毛利率从44%升至47%。';
  for (const improved of [comparison, endpoints + '相差3个百分点。']) {
    const answer = await retry([endpoints, unsupported], [improved, unsupported]);
    assert.match(answer.analysis, /3个百分点/);
  }
});

test('a verified monetary difference can break a tie between identical endpoint pairs', async () => {
  const endpoints = '净利润从30百万美元升至50百万美元';
  const bad = '净利润为555百万美元。';
  const answer = await retry([endpoints, bad], [endpoints + '，增加20百万美元。', bad], {
    question: '净利润如何变化？列示两年金额及差额。',
    text: statement,
  });
  assert.match(answer.analysis, /增加20百万美元/);
});

test('a second requested statement row adds coverage even when the same amount error remains', async () => {
  const revenue = '营收为200百万美元。';
  const bad = '净利润为555百万美元。';
  const answer = await retry([revenue, bad], [revenue, '净利润为50百万美元。', bad], {
    question: '本年营收和净利润各是多少？',
    text: statement,
  });
  assert.match(answer.analysis, /营收为200百万美元/);
  assert.match(answer.analysis, /净利润为50百万美元/);
  assert.doesNotMatch(answer.analysis, /555/);
});

test('an improved correction keeps both verified net income figures across a semicolon', async () => {
  const first = ['本年净利润为50百万美元，上年同期为30百万美元。', '营收为999百万美元。'];
  const revenue = '营收从160百万美元升至200百万美元，增加40百万美元。';
  const options = { question: '营业收入同比增加多少？另列本年净利润。', text: statement };
  const answer = await retry(first, [revenue, '本年净利润为5000万美元；上年同期为3000万美元。'], options);
  assert.match(answer.analysis, /增加40百万美元/);
  assert.match(answer.analysis, /5000万美元；上年同期为3000万美元/);
  const wrong = await retry(first, [revenue, '本年净利润为5000万美元；上年同期为160百万美元。'], options);
  assert.match(wrong.analysis, /上年同期为30百万美元/);
  assert.doesNotMatch(wrong.analysis, /上年同期为160百万美元/);
});

test('a question asking for segment and consolidated operating income protects both scopes', async () => {
  const options = {
    question: 'North 分部与公司合并的单季营业利润分别多少，同比如何变动？',
    text: [
      'CONSOLIDATED STATEMENTS OF OPERATIONS', '(in millions)', 'Three Months Ended', 'September 30,',
      '2026', '2025', 'Operating income', '50', '30', 'Operating income:', 'North', '18', '21',
    ].join('\n'),
  };
  const total = '合并营业利润为50百万美元，上年同期为30百万美元。';
  const segment = 'North 分部营业利润为18百万美元，上年同期为21百万美元。';
  for (const [fact, incomplete] of [[total, segment], [segment, total]] as const) {
    const answer = await retry([fact, '营业利润为555百万美元。'], [incomplete], options);
    assert.ok(answer.analysis.includes(fact));
  }
});

test('a product revenue question does not apply the product scope to company net income', async () => {
  const options = {
    question: '本季 Orbit 订阅收入和公司合并净利润各为多少？',
    text: [
      'CONSOLIDATED STATEMENTS OF OPERATIONS', '(in millions)', 'Three Months Ended', 'September 30,',
      '2026', '2025', 'Revenues:', 'Orbit subscriptions', '19', '17', 'Total revenues', '60', '55',
      'Net income', '25', '23',
    ].join('\n'),
  };
  const total = '公司合并净利润为25百万美元。';
  const product = 'Orbit订阅收入为19百万美元。';
  const answer = await retry([total, '收入为555百万美元。'], [product], options);
  assert.ok(answer.analysis.includes(total) && answer.analysis.includes(product));
});

test('a redundant percentage cannot block a requested monetary comparison unless explicitly requested', async () => {
  const profit = '净利润从30百万美元升至50百万美元，同比增加20百万美元';
  const initial = [profit + '（约66.7%）。', '营收为999百万美元。'];
  const correction = [profit + '。', '营收从160百万美元升至200百万美元，同比增加40百万美元。'];
  const question = '本年净利润和营收分别是多少，同比各增减多少？';
  const answer = await retry(initial, correction, { question, text: statement });
  assert.match(answer.analysis, /同比增加20百万美元/);
  assert.match(answer.analysis, /同比增加40百万美元/);
  const explicit = await retry(initial, correction, { question: question + '另列净利润增长率。', text: statement });
  assert.match(explicit.analysis, /66\.7%/);
  const missing = await retry(initial, [correction[1]!], { question, text: statement });
  assert.match(missing.analysis, /同比增加20百万美元/);
});

test('only values for a requested period can break the tie', async () => {
  const current = '第三季度营收为200百万美元。';
  const wrong = '第三季度营收为777百万美元。';
  const cumulative = await retry([current, wrong], [current, '前九个月累计营收为550百万美元。', wrong], {
    question: '第三季度营收是多少？',
    text: [
      'CONSOLIDATED STATEMENTS OF INCOME', '(in millions)', 'Three Months Ended', 'Nine Months Ended',
      'September 30,', '2024', '2025', '2024', '2025', 'Revenues', '120', '200', '370', '550',
    ].join('\n'),
  });
  assert.equal(cumulative.analysis, current + ' [q_filing]');
  const annual = await retry(['损益表列出两年数字。', wrong], ['2024年净利润为30百万美元。', wrong], {
    question: '2024年净利润是多少？',
    text: statement,
  });
  assert.match(annual.analysis, /2024年净利润为30百万美元/);
});

test('repetition, unrelated product rates and rejected figures cannot win the same audit tie', async () => {
  const answer = await retry([explanation, unsupported], [
    rephrased, rephrased, '产品毛利率从35%升至38%，提高3个百分点。', unsupported, '服务毛利率为98%。',
  ]);
  assert.equal(answer.analysis, explanation + ' [q_filing]');
});

test('repeating the same rate at another precision and substituting a citation error do not improve a tie', async () => {
  const current = '服务毛利率为47%。';
  const duplicate = await retry([current, unsupported], [current, '服务毛利率为47.00%。', unsupported]);
  assert.equal(duplicate.analysis, current + ' [q_filing]');
  const foreign = await retry([current, unsupported], [comparison, '其他证据 [q_wrong]。']);
  assert.equal(foreign.analysis, current + ' [q_filing]');
});

test('a comparison cannot displace the requested reason or a verified endpoint', async () => {
  for (const reason of [explanation, '公司称变化主要来自服务组合调整。', '服务毛利率上升的主因是服务组合变化。']) {
    const missingReason = await retry([reason, unsupported], [comparison, unsupported]);
    assert.equal(missingReason.analysis, reason + ' [q_filing]');
  }
  const current = '服务毛利率为47%。';
  const missingRate = await retry([current, unsupported], ['服务毛利率提高3个百分点。', unsupported]);
  assert.equal(missingRate.analysis, current + ' [q_filing]');
  const droppedRate = await retry([current, unsupported], [explanation]);
  assert.equal(droppedRate.analysis, current + ' [q_filing]');
});

test('a newly truncated correction is not an improvement even if it removes the audit gap', async () => {
  const answer = await retry([explanation, unsupported], [rephrased, comparison], { truncated: true });
  assert.equal(answer.analysis, explanation + ' [q_filing]');
  assert.ok(!answer.dataGaps.some((gap) => /模型输出或请求预算/.test(gap)));
});

const quarterlyMargins = [
  'Gross margin percentages (dollars in millions)',
  'Three Months Ended',
  'Nine Months Ended',
  'September 30,',
  '2026',
  '2025',
  '2026',
  '2025',
  'Gross margin percentage:',
  'Services',
  '48%',
  '45%',
  '49%',
  '48%',
  'Products',
  '28%',
  '26%',
  '29%',
  '27%',
].join('\n');

test('a cumulative comparison cannot replace the requested quarterly difference', async () => {
  const current = '第三季度服务毛利率同比提高3个百分点。';
  const cumulative = '前九个月累计服务毛利率同比提高1个百分点。';
  for (const candidate of [[cumulative], [cumulative, '前九个月累计服务毛利率为49%。', unsupported]]) {
    const answer = await retry([current, unsupported], candidate, {
      question: '第三季度服务毛利率同比变化了几个百分点？',
      text: quarterlyMargins,
    });
    assert.equal(answer.analysis, current + ' [q_filing]');
  }
});

test('a correction must preserve each requested business, in either order', async () => {
  const facts = ['第三季度服务毛利率为48%。', '第三季度产品毛利率为28%。'];
  for (const names of ['产品毛利率和服务毛利率', '服务毛利率和产品毛利率']) {
    for (const kept of facts) {
      const answer = await retry([...facts, unsupported], [kept], {
        question: '第三季度' + names + '各是多少？',
        text: quarterlyMargins,
      });
      for (const fact of facts) assert.ok(answer.analysis.includes(fact));
    }
  }
});

test('complementary verified rows can be combined without adopting a rejected claim', async () => {
  const revenue = '本年营收为200百万美元。';
  const profit = '本年净利润为50百万美元。';
  const answer = await retry([revenue, '净利润为555百万美元。'], [profit], {
    question: '本年营收和净利润各是多少？',
    text: statement,
  });
  assert.match(answer.analysis, /营收为200百万美元。 \[q_filing\]/);
  assert.match(answer.analysis, /净利润为50百万美元。 \[q_filing\]/);
  assert.doesNotMatch(answer.analysis, /555/);
});

test('separate quarter and cumulative requests each protect the corresponding margin', async () => {
  const quarter = '第三季度服务毛利率为48%。';
  const cumulative = '前九个月累计服务毛利率为49%。';
  for (const kept of [quarter, cumulative]) {
    const answer = await retry([quarter, cumulative, unsupported], [kept], {
      question: '第三季度服务毛利率和前九个月累计服务毛利率各是多少？',
      text: quarterlyMargins,
    });
    assert.ok(answer.analysis.includes(quarter) && answer.analysis.includes(cumulative));
  }
});

test('an optional attribution for another segment cannot prevent a complete response', async () => {
  const answer = await retry(['产品毛利率提高主要由于材料成本下降。', unsupported], [comparison], {
    text: report + '\nProducts gross margin percentage increased due to lower material costs.',
    question: '服务毛利率两年各为多少？相差多少个百分点？',
  });
  assert.match(answer.analysis, /44%.*47%.*3个百分点/);
  assert.doesNotMatch(answer.analysis, /材料成本/);
});

test('a question naming both years protects both endpoints regardless of their order', async () => {
  const current = '2025年服务毛利率为47%。';
  const prior = '2024年服务毛利率为44%。';
  for (const years of ['2024年和2025年', '2025年和2024年']) {
    for (const kept of [prior, current]) {
      const answer = await retry([prior, current, unsupported], [kept], {
        question: years + '服务毛利率各是多少？',
      });
      assert.ok(answer.analysis.includes(current) && answer.analysis.includes(prior));
    }
  }
});

test('relative percentage growth cannot replace a requested percentage-point change', async () => {
  const endpoints = '第三季度服务毛利率从45%提高到48%';
  const answer = await retry([endpoints + '，提高3个百分点。', unsupported], [endpoints + '，增长6.67%。'], {
    question: '第三季度服务毛利率同比提高几个百分点？',
    text: quarterlyMargins,
  });
  assert.match(answer.analysis, /提高3个百分点/);
  assert.doesNotMatch(answer.analysis, /6\.67%/);
  const revised = await retry([endpoints + '，增长6.67%。', unsupported], [endpoints + '，提高3个百分点。'], {
    question: '第三季度服务毛利率同比提高几个百分点？',
    text: quarterlyMargins,
  });
  assert.match(revised.analysis, /提高3个百分点/);
});

test('individually cited amounts for the same period and row cannot be merged when they conflict', async () => {
  const answer = await retry(
    ['本年营收为200百万美元。', '净利润为555百万美元。'],
    ['本年营收为220百万美元。'],
    {
      question: '本年营收和净利润各是多少？',
      text: statement + '\nRevenues\n220\n165',
    },
  );
  assert.match(answer.analysis, /200百万美元/);
  assert.doesNotMatch(answer.analysis, /220百万美元/);
});
