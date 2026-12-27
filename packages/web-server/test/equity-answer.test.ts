import test from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { buildDocument } from '../../equity-data/src/documents.js';
import type { CompanySnapshot } from '../../equity-data/src/types.js';
import type { RequestModel } from '../../agent-runtime/src/types.js';
import { runEquityResearch } from '../src/equity-runtime.js';
import { discoveryExcerpts } from '../src/equity-excerpts.js';
import { checkedAnalysis, readPassages } from '../src/equity-passages.js';
import type { EquityJob, EquityCheckpoint } from '../src/equity-store.js';

const symbol = 'XYZ',
  fetchedAt = '2026-11-12T00:00:00Z';
const filings = ['8-K', '10-Q', '10-K', '10-Q'].map((form, i) => ({
  form,
  accession: 'report' + i,
  filed: ['2026-11-09', '2026-10-31', '2026-08-21', '2026-07-31'][i]!,
  url: 'https://example.org/disclosure' + i,
  primaryDocument: 'report.htm',
}));
const snapshot: CompanySnapshot = {
  security: {
    symbol,
    name: 'Sample',
    cik: '0000000001',
    exchange: 'NASDAQ',
    currency: 'USD',
    country: 'US',
    kind: 'common-stock',
  },
  financials: {
    annual: [
      {
        metric: 'revenue',
        value: 100,
        unit: 'USD',
        filed: '2026-01-30',
        end: '2025-12-31',
        form: '10-K',
        accession: 'prior',
      },
    ],
    quarterly: [],
    warnings: [],
  },
  prices: {
    symbol,
    bars: [{ date: '2026-11-10', close: 100 }],
    adjustment: 'split-adjusted',
    source: 'offline',
    fetchedAt,
  },
  metrics: {},
  sourceRefs: [],
  warnings: [],
  filings,
  fetchedAt,
};
function job(question: string): EquityJob {
  return {
    id: 'j_test',
    sessionId: 's_equity',
    runId: 'r_equity',
    researchDomain: 'us-equity',
    symbol,
    question,
    createdAt: fetchedAt,
    status: 'loading',
    counts: { modelRequests: 0, toolCalls: 0, dataHttpRequests: 0, elapsedMs: 0 },
    tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, unknownRequests: 0 },
    queries: [{ queryId: 'q_base', symbol, source: 'company_snapshot', fetchedAt, data: {} }],
  };
}
const stale = 'Review of customer engagement. '.repeat(88);
const gross =
  'Services net sales increased due to advertising.\n' +
  stale +
  '\nProducts and Services gross margin and gross margin percentage for 2026 and 2025 were as follows (dollars in millions):\n2026\n2025\nGross margin percentage:\nServices\n61.8\n%\n60.1\n%\n' +
  'Services Gross Margin\nServices gross margin increased due to higher net sales.\nServices gross margin percentage increased primarily due to a different mix of services, partially offset by higher costs.';
const cloud =
  'Microsoft Cloud gross margin percentage\nGross margin percentage for our cloud business.\n' +
  stale +
  '\nMicrosoft Cloud gross margin percentage decreased to 59% driven by sales mix, offset in part by efficiency gains.\n' +
  stale +
  '\nOperating expenses include investments in AI infrastructure and training allocated across multiple segments based on relative gross margin.';
const segment = (late: boolean) =>
  'Horizon Cloud revenues consist of revenues from subscriptions.\n' +
  stale +
  '\nThe following table presents segment operating income (loss) (in millions):\nThree Months Ended\n' +
  (late ? 'September' : 'June') +
  ' 30,\n2025\n2026\nOperating income (loss):\nHorizon Cloud\n91\n' +
  (late ? '133' : '115') +
  '\n' +
  'Retail operating income increased primarily due to license sales.\n'.repeat(20) +
  'Horizon Cloud operating income increased in the three months ended ' +
  (late ? 'September' : 'June') +
  ' 30, 2026. The increase was driven by higher revenues, partially offset by ' +
  (late ? 'inventory costs.' : 'staff compensation.');
const income = (late: boolean) =>
  'Total stockholders’ equity\n415,265\n650,103\n' +
  stale +
  '\nCONSOLIDATED STATEMENTS OF INCOME\n(in millions)\nThree Months Ended\nNine Months Ended\n' +
  (late ? 'September' : 'June') +
  ' 30,\n2025\n2026\n2025\n2026\n' +
  'Revenues\n103\n125\n211\n299\nIncome from operations\n32\n41\n94\n122\nOther income (expense), net\n13\n' +
  (late ? '(9)' : '91') +
  '\n26\n128\nNet income\n34\n' +
  (late ? '26' : '115') +
  '\n99\n166\n' +
  stale +
  '\nOI&E, net ' +
  (late
    ? 'decreased primarily related to net unrealized losses.'
    : 'increased primarily related to unrealized gains.');
const markdown = (text: string, refs: string[]) => ({
  content: JSON.stringify({ claims: [{ text, sourceRefs: refs }] }),
});
function harness(question: string, source: (late: boolean) => string) {
  const item = job(question),
    documents: string[] = [],
    sent: Parameters<RequestModel>[0][] = [],
    saves: EquityCheckpoint[] = [];
  const run = (respond: RequestModel) =>
    runEquityResearch({
      job: item,
      snapshot,
      peers: [],
      saveCheckpoint: async (cp) => {
        saves.push(structuredClone(cp));
      },
      request: async (r) => {
        sent.push(r);
        return respond(r);
      },
      readDisclosure: async (f) => {
        documents.push(f.accession);
        const queryId = 'q_' + f.accession;
        item.queries.push({
          queryId,
          source: 'SEC disclosure',
          symbol,
          fetchedAt,
          data: { accession: f.accession, filed: f.filed },
        });
        const text = source(f.accession === 'report1');
        const document = buildDocument({
          symbol,
          id: f.accession,
          cik: snapshot.security.cik,
          sourceKind: 'sec',
          url: f.url,
          accession: f.accession,
          html:
            '<h2>Item 2. Management’s Discussion and Analysis</h2>' +
            text
              .split('\n')
              .map((x) => '<p>' + x + '</p>')
              .join(''),
        });
        return { queryId, text: 'wrong opening.', document };
      },
    });
  return { item, documents, sent, saves, run };
}
test('an explicitly requested latest annual filing supplies both the ratio table and complete explanation without another model round', async () => {
  const f = harness('最新 10-K 如何解释 Services gross margin 的变化？', () => gross);
  const r = await f.run(async () =>
    markdown('服务毛利率为61.8%，受服务组合变化带动，较高成本抵消了部分增幅。', ['q_report2']),
  );
  assert.deepEqual(f.documents, ['report2']);
  const text = r.answer!.passages!.map((e) => e.text).join('\n');
  assert.match(text, /61.8/);
  assert.match(text, /2026 and 2025/);
  assert.match(text, /partially offset by higher costs\./);
  assert.equal(r.counts.modelRequests, 1);
  assert.equal(r.counts.toolCalls, 1);
  assert.equal(f.sent[0]!.finalOnly, true);
  assert.equal((f.sent[0] as { jsonObject?: boolean }).jsonObject, true);
  assert.match(f.sent[0]!.messages[0]!.content, /JSON/);
  assert.equal(f.sent[0]!.tools.length, 0);
  assert.ok(r.answer!.analysis.includes('61.8%'));
});
test('a cloud profitability question receives the change and its drivers, not just the metric definition', async () => {
  const f = harness(
    '最新一季 10-Q 的 Microsoft Cloud gross margin 或 AI infrastructure 对盈利能力的影响？能否断言单个产品盈利？',
    () => cloud,
  );
  const r = await f.run(async () =>
    markdown('云毛利率降至59%，销售组合变动；不能据此推断单一产品盈利。', ['q_report1']),
  );
  const text = r.answer?.passages?.map((e) => e.text).join('\n') ?? '';
  assert.match(text, /decreased to 59% driven by sales mix/);
  assert.match(text, /AI infrastructure and training/);
  assert.equal(r.counts.modelRequests, 1);
});
test('segment comparison returns the two quarterly tables with their distinct explanations and both citations', async () => {
  const f = harness('对比最近两份 10-Q 的 Horizon Cloud 营业利润变化原因。', segment);
  const r = await f.run(async () => markdown('两期营业利润均因收入增加而增长。', ['q_report1', 'q_report3']));
  assert.deepEqual(f.documents, ['report1', 'report3']);
  for (const [id, month, amount, cause] of [
    ['q_report1', 'September', '133', 'inventory costs'],
    ['q_report3', 'June', '115', 'staff compensation'],
  ]) {
    const text = r
      .answer!.passages!.filter((e) => e.queryId === id)
      .map((e) => e.text)
      .join('\n');
    assert.ok(
      text.includes(month + ' 30,') && text.includes('Three Months Ended') && text.includes('in millions'),
    );
    assert.ok(text.includes('Horizon Cloud\n91\n' + amount));
    assert.ok(text.includes(cause!));
  }
  assert.match(r.answer!.analysis, /两期营业利润/);
  assert.equal(r.counts.toolCalls, 1);
});
test('profit attribution retrieves statement dates, unit, operating and non-operating rows and causal context in each filing', async () => {
  const f = harness('最近两季净利润变化，请查两季 10-Q 的经营利润和非经营损益，能否据此推断需求？', income);
  const r = await f.run(async () =>
    markdown('两期非经营损益波动，无法仅凭净利润推断需求大幅走弱。', ['q_report1', 'q_report3']),
  );
  const ps = r.answer?.passages ?? [];
  for (const [id, month, other, driver] of [
    ['q_report1', 'September', '(9)', 'unrealized losses'],
    ['q_report3', 'June', '91', 'unrealized gains'],
  ]) {
    const text = ps
      .filter((e) => e.queryId === id)
      .map((e) => e.text)
      .join('\n');
    assert.ok(text.includes('CONSOLIDATED STATEMENTS OF INCOME\n(in millions)\nThree Months Ended'));
    assert.ok(text.includes(month + ' 30,\n2025\n2026') && text.includes('Income from operations\n32\n41'));
    assert.ok(text.includes('Other income (expense), net\n13\n' + other) && text.includes(driver!));
    assert.ok(!text.includes('Total stockholders'));
  }
});
test('JSON repair stays in the current budget, does not re-read disclosures, and rejects foreign citations', async () => {
  const f = harness('最新 10-K 如何解释 Services gross margin 的变化？', () => gross);
  const r = await f.run(async () => ({
    ...(f.sent.length === 1
      ? { content: '<DSML invoke />' }
      : markdown('材料支持服务组合变动。', ['q_report2'])),
    usage: { inputTokens: 123, outputTokens: 45, totalTokens: 168 },
  }));
  assert.equal(f.sent.length, 2);
  assert.equal(f.documents.length, 1);
  for (const request of f.sent) {
    assert.equal(request.messages.at(-1)?.role, 'user');
    assert.match(request.messages.at(-1)?.content ?? '', /JSON.*claims.*sourceRefs/i);
    assert.equal(request.messages.filter((m) => m.role === 'user').length, 2);
    assert.equal(request.messages.filter((m) => m.role === 'tool').length, 1);
  }
  assert.deepEqual(
    f.sent.map((x) => x.finalOnly),
    [true, true],
  );
  assert.equal(r.tokenUsage.totalTokens, 336);
  assert.match(r.answer!.analysis, /组合变动/);
  const g = harness('最新 10-K 如何解释 Services gross margin 的变化？', () => gross);
  g.item.counts.modelRequests = 14;
  const invalid = await g.run(async () => markdown('消息称盈利。', ['q_foreign']));
  assert.equal(invalid.counts.modelRequests, 15);
  assert.equal(invalid.answer!.analysis, '');
});
test('identical returned excerpts collapse to one while different passages of one filing are preserved', () => {
  const j = job('读披露');
  j.queries.push({ queryId: 'q_saved', symbol, source: 'SEC disclosure', fetchedAt, data: {} });
  const calls = ['a', 'b', 'c'].map((id) => ({ id, name: 'search_filing', arguments: {} }));
  const rows = readPassages(
    [
      { role: 'assistant', content: '', toolCalls: calls },
      ...calls.map((c) => ({
        role: 'tool' as const,
        name: c.name,
        callId: c.id,
        content: JSON.stringify({
          queryId: 'q_saved',
          text: c.id === 'c' ? 'other' : 'same',
          start: c.id === 'c' ? 49 : 10,
        }),
      })),
    ],
    j,
  );
  assert.deepEqual(
    rows.map((p) => p.text),
    ['same', 'other'],
  );
});
test('a valid disclosure identifier cannot support a sales-to-margin attribution, invented percentage or nonexistent table units', () => {
  const j = job('毛利率变化原因');
  j.queries.push({ queryId: 'q_saved', symbol, source: 'SEC disclosure', fetchedAt, data: {} });
  const p = [
    {
      queryId: 'q_saved',
      text: 'Services net sales increased primarily due to advertising. Services gross margin increased primarily…\nTotal stockholders’ equity\n618,123\n620,101',
    },
  ];
  const gaps = new Set<string>();
  const r = checkedAnalysis(
    {
      claims: [
        '10-K 明确说明服务毛利率上升主要来自广告。',
        '毛利率达到历史新高 88.2%。',
        '当期总股东权益为618,123百万美元。',
        '毛利率归因证据不足。',
      ].map((text) => ({ text, sourceRefs: ['q_saved'] })),
    },
    j,
    p,
    gaps,
  );
  assert.equal(r.analysis.split('\n\n').length, 1);
  assert.match(r.analysis, /证据不足/);
  assert.ok(gaps.size);
});

test('explicit frozen follow-up re-reads the prior topic from the authorized filing without replacing it with its opening', async () => {
  const item = job('只复用上次公司快照 q_base 和披露 q_saved，能否证明这种变化必然持续？');
  item.queries.push({
    queryId: 'q_saved',
    symbol,
    source: 'SEC disclosure',
    data: { accession: 'report2' },
    fetchedAt,
  });
  const document = buildDocument({
    symbol,
    id: 'report2',
    cik: snapshot.security.cik,
    sourceKind: 'sec',
    url: filings[2]!.url,
    html: gross
      .split('\n')
      .map((s) => '<p>' + s + '</p>')
      .join(''),
  });
  const r = await runEquityResearch({
    job: item,
    snapshot,
    peers: [],
    previousQuestion: '最新 10-K 如何解释 Services gross margin 的变化？',
    saveCheckpoint: async () => {},
    readSavedDisclosure: async (queryId) => ({
      queryId,
      source: 'SEC disclosure',
      text: 'wrong opening',
      document,
    }),
    request: async () => markdown('毛利率虽有改善，仍不能证明未来持续。', ['q_saved']),
  });
  assert.equal(r.counts.dataHttpRequests, 0);
  assert.equal(r.counts.modelRequests, 1);
  assert.match(r.answer!.passages!.map((x) => x.text).join(' '), /different mix of services/);
});

test('large discovery handoff reads frozen documents before closing and keeps the relevant evidence gap', async () => {
  const item = job('核对办公订阅转付费与续费。'.repeat(20));
  item.queries.push({
    queryId: 'q_theme',
    symbol,
    source: 'AI application theme context',
    data: {
      title: '应用机会',
      checks: ['是否续费'],
      gaps: ['未披露续费率', ...Array(30).fill('未核验的旧期信息。'.repeat(20))],
    },
    fetchedAt,
  });
  for (const i of [1, 2])
    item.queries.push({ queryId: 'q_saved' + i, symbol, source: 'Issuer disclosure', data: {}, fetchedAt });
  const sent: Parameters<RequestModel>[0][] = [];
  const r = await runEquityResearch({
    job: item,
    snapshot,
    peers: [],
    saveCheckpoint: async () => {},
    readSavedDisclosure: async (queryId) => ({
      queryId,
      source: 'Issuer disclosure',
      text: 'Reported paid conversion. No renewal metrics.',
    }),
    request: async (req) => {
      sent.push(req);
      return markdown('未披露续费率。', ['q_saved1', 'q_saved2']);
    },
  });
  assert.deepEqual(
    r.answer?.passages?.map((p) => p.queryId),
    ['q_saved1', 'q_saved2'],
  );
  assert.equal(r.counts.dataHttpRequests, 0);
  assert.equal(sent.length, 1);
  assert.ok(sent[0]?.jsonObject);
  assert.ok(r.answer!.dataGaps.includes('未披露续费率'));
});

test('a legacy handoff re-locates commercial evidence and cost allocation in the frozen document, avoiding navigation', async () => {
  const item = job('围绕 Notary 订阅验证付费与每席位提价，成本和基础设施如何分摊？');
  const navigation =
    'Skip to main content Notary pricing all products investor relations and support '.repeat(25);
  const revenue =
    'Workflow cloud revenue grew 18% driven by higher revenue per user, including Notary upsell. We do not disclose product-level renewals.';
  const costs =
    'Infrastructure and training costs are allocated across segments based on relative gross margin.';
  const document = buildDocument({
    symbol,
    id: 'd_legacy',
    cik: snapshot.security.cik,
    sourceKind: 'issuer',
    url: 'https://example.org/ir',
    html: [navigation, stale, revenue, stale, costs].map((s) => '<p>' + s + '</p>').join(''),
  });
  item.queries.push({
    queryId: 'q_theme',
    symbol,
    source: 'AI application theme context',
    data: { title: '订阅', checks: ['付费率'], gaps: ['尚无续费数据'] },
    fetchedAt,
  });
  item.queries.push({ queryId: 'q_saved', symbol, source: 'Issuer disclosure', data: {}, fetchedAt });
  item.queries.push({
    queryId: 'q_foreign_peer',
    symbol: 'OTHER',
    source: 'peer_snapshot',
    data: {},
    fetchedAt,
  });
  const sent: Parameters<RequestModel>[0][] = [];
  const result = await runEquityResearch({
    job: item,
    snapshot,
    peers: [{ ...snapshot, security: { ...snapshot.security, symbol: 'OTHER' } }],
    saveCheckpoint: async () => {},
    readSavedDisclosure: async (queryId) => ({
      queryId,
      source: 'Issuer disclosure',
      text: navigation,
      document,
    }),
    request: async (req) => {
      sent.push(req);
      return req.messages.some((x) => x.role === 'tool')
        ? markdown('订阅已有增收，但没有披露独立续费率。', ['q_saved'])
        : {
            content: '',
            toolCalls: [{ id: 'saved', name: 'read_saved_disclosure', arguments: { queryId: 'q_saved' } }],
          };
    },
  });
  assert.deepEqual(
    result.answer?.passages?.map((p) => p.text),
    [revenue, costs],
  );
  for (const p of result.answer!.passages!)
    assert.equal(document.text.slice(p.start, p.start! + p.text.length), p.text);
  assert.ok(!sent[0]!.tools.some((t) => t.name === 'compare_pool_peers'));
  assert.ok(!sent[0]!.messages.some((m) => m.content.includes('q_foreign_peer')));
  assert.match(sent.at(-1)!.messages.at(-1)!.content, /仅核验 XYZ.*其他公司.*缺口/);
  assert.equal(sent.at(-1)?.jsonObject, true);
  assert.equal(sent.at(-1)?.tools.length, 0);
  assert.equal(result.counts.dataHttpRequests, 0);
});

test('a failed correction does not erase an already validated claim and its references', async () => {
  const f = harness('最新 10-K 如何解释 Services gross margin 的变化？', () => gross);
  const r = await f.run(async () => {
    if (f.sent.length === 2) throw Error('unavailable');
    return {
      content: JSON.stringify({
        claims: [
          { text: '毛利率达到61.8%。', sourceRefs: ['q_report2'] },
          { text: '产品已盈利。', sourceRefs: ['q_other'] },
        ],
      }),
      usage: { inputTokens: 50, outputTokens: 30, totalTokens: 80 },
    };
  });
  assert.equal(r.status, 'partial');
  assert.ok(r.answer!.analysis.includes('61.8%'));
  assert.ok(!r.answer!.analysis.includes('产品已盈利'));
  assert.deepEqual(r.answer!.sourceRefs, ['q_base', 'q_report2']);
  assert.equal(r.counts.modelRequests, 2);
  assert.equal(r.tokenUsage.unknownRequests, 1);
  assert.equal(r.tokenUsage.totalTokens, 80);
});

test('a negative statement amount can be named as a loss but not as a gain', () => {
  const j = job('税前损益');
  j.queries.push({ queryId: 'q_saved', symbol, source: 'SEC disclosure', fetchedAt, data: {} });
  const p = [
    {
      queryId: 'q_saved',
      text: 'CONSOLIDATED STATEMENTS OF INCOME\n(in millions)\nOther income (expense), net\n(8,221)',
    },
  ];
  const gaps = new Set<string>();
  const r = checkedAnalysis(
    {
      claims: ['其他损益为负82.21亿美元。', '其他损益为8,221百万美元。', '其他损益亏损8,221百万美元。'].map(
        (text) => ({ text, sourceRefs: ['q_saved'] }),
      ),
    },
    j,
    p,
    gaps,
  );
  assert.deepEqual(
    r.analysis.split('\n\n').map((s) => s.replace(' [q_saved]', '')),
    ['其他损益为负82.21亿美元。', '其他损益亏损8,221百万美元。'],
  );
  assert.equal(gaps.size, 1);
});

test('a pinned read uses the precise identifier and refuses a saved foreign document even with a local query id', async () => {
  const item = job('只复用上次披露 q_saved_02 核对产品收入。');
  for (const queryId of ['q_saved', 'q_saved_02'])
    item.queries.push({ queryId, symbol, source: 'SEC disclosure', fetchedAt, data: {} });
  const document = buildDocument({
    symbol: 'BAD',
    id: 'other',
    cik: '0000000009',
    sourceKind: 'sec',
    url: filings[2]!.url,
    html: '<p>Foreign data.</p>',
  });
  const reads: string[] = [];
  const r = await runEquityResearch({
    job: item,
    snapshot,
    peers: [],
    saveCheckpoint: async () => {},
    readSavedDisclosure: async (queryId) => {
      reads.push(queryId);
      return { queryId, source: 'SEC disclosure', text: 'Foreign data.', document };
    },
    request: async () => markdown('产品收入增长。', ['q_saved_02']),
  });
  assert.deepEqual(reads, ['q_saved_02']);
  assert.equal(r.answer?.analysis, '');
  assert.deepEqual(r.answer?.passages, []);
});

test('allocation terminology keeps a disclosed gross margin base distinct from a percentage', () => {
  const j = job('成本分摊规则如何？');
  j.queries.push({ queryId: 'q_saved', symbol, source: 'SEC disclosure', fetchedAt, data: {} });
  const p = [
    {
      queryId: 'q_saved',
      text: 'Operating expenses are generally allocated based on relative gross margin.',
    },
  ];
  const gaps = new Set<string>();
  const r = checkedAnalysis(
    {
      claims: [
        '这些费用使多个分部受益，分摊时一般按相对毛利率进行。',
        '基础设施费用按相对毛利率分配。',
        '费用一般按相对毛利分摊，未明确为毛利率。',
      ].map((text) => ({ text, sourceRefs: ['q_saved'] })),
    },
    j,
    p,
    gaps,
  );
  assert.equal(r.analysis, '费用一般按相对毛利分摊，未明确为毛利率。 [q_saved]');
  assert.equal(gaps.size, 1);
});

test('dollar amounts retain the scale of the cited table or explicit narrative', () => {
  const j = job('营业利润');
  j.queries.push({ queryId: 'q_saved', symbol, source: 'SEC disclosure', fetchedAt, data: {} });
  const p = [
    { queryId: 'q_saved', text: 'Operating income (in millions)\n$\n7,112\nRevenue increased $4.1 billion.' },
  ];
  const gaps = new Set<string>();
  const r = checkedAnalysis(
    {
      claims: [
        '以百万美元为单位，营业利润为$7,112。',
        '营业利润为$71,120。',
        '收入增长410亿美元。',
        '收入增长41亿美元。',
      ].map((text) => ({ text, sourceRefs: ['q_saved'] })),
    },
    j,
    p,
    gaps,
  );
  assert.equal(r.analysis, '以百万美元为单位，营业利润为$7,112。 [q_saved]\n\n收入增长41亿美元。 [q_saved]');
  assert.equal(gaps.size, 1);
});

test('only identifiers bound to returned passages are offered in the final JSON instruction', async () => {
  const f = harness('对比最近两份 10-Q 的 Horizon Cloud 营业利润变化原因。', segment);
  const r = await f.run(async (req) => {
    const last = req.messages.at(-1)!;
    assert.equal(last.role, 'user');
    assert.ok(last.content.includes('q_report1') && last.content.includes('q_report3'));
    assert.ok(!last.content.includes('q_base'));
    return markdown('两季披露有各自的同比解释。', ['q_report1', 'q_report3']);
  });
  assert.equal(r.status, 'completed');
});

test('an unavailable retry preserves original passages and audit issues even when the first answer had no verified claims', async () => {
  const f = harness('最新 10-K 如何解释 Services gross margin 的变化？', () => gross);
  const r = await f.run(async () => {
    if (f.sent.length === 2) throw Error('unavailable');
    return markdown('未经核对的回答。', ['q_foreign']);
  });
  assert.equal(r.status, 'failed');
  assert.equal(r.resumable, true);
  assert.ok(r.answer?.passages?.some((p) => p.text.includes('different mix of services')));
  assert.ok(r.answer?.dataGaps.some((g) => g.includes('未经授权')));
  assert.equal(r.answer?.analysis, '');
});

test('when the input budget forces a shorter excerpt, its offset and hash still match exactly what was delivered', async () => {
  const item = job('核验订阅业务。');
  item.queries.push({
    queryId: 'q_theme',
    symbol,
    source: 'AI application theme context',
    data: { title: '订阅核查', gaps: ['未取得续费率', ...Array(20).fill('历史材料未核验。'.repeat(12))] },
    fetchedAt,
  });
  const refs = ['q_a', 'q_b', 'q_c'];
  for (const queryId of refs)
    item.queries.push({ queryId, symbol, source: 'Issuer disclosure', data: {}, fetchedAt });
  const quote = '订阅收入受到多种因素影响。'.repeat(67);
  const document = buildDocument({
    symbol,
    id: 'd_large',
    cik: snapshot.security.cik,
    sourceKind: 'issuer',
    url: 'https://example.org/ir',
    html: '<p>Opening disclosure</p><p>' + quote + '</p>',
  });
  const r = await runEquityResearch({
    job: item,
    snapshot,
    peers: [],
    saveCheckpoint: async () => {},
    readSavedDisclosure: async (queryId) => ({
      queryId,
      source: 'Issuer disclosure',
      document,
      quotes: [quote],
      text: quote,
    }),
    request: async () => markdown('公司指出订阅收入受到多种因素影响。', refs),
  });
  assert.equal(r.answer!.passages!.length, 3);
  for (const p of r.answer!.passages!) {
    assert.ok(p.text.length < quote.length);
    assert.equal(document.text.slice(p.start, p.start! + p.text.length), p.text);
    assert.equal(p.hash, createHash('sha256').update(p.text).digest('hex'));
  }
  assert.ok(r.answer?.dataGaps.some((g) => g.includes('输入预算')));
});

function statementAudit(text: string, refs = ['q_june', 'q_sept']) {
  const j = job('最近两季经营利润与收入变化');
  for (const queryId of ['q_june', 'q_sept'])
    j.queries.push({ queryId, symbol, source: 'SEC disclosure', fetchedAt, data: {} });
  const rows = ['q_june', 'q_sept'].flatMap((queryId, i) => {
    const months =
      'Three Months Ended\n' +
      (i ? 'Nine' : 'Six') +
      ' Months Ended\n' +
      (i ? 'September' : 'June') +
      ' 30,\n2025\n2026\n2025\n2026\n';
    return [
      {
        queryId,
        text:
          'CONSOLIDATED STATEMENTS OF INCOME\n(in millions)\n' +
          months +
          'Revenues\n$\n885\n$\n' +
          (i ? '1190' : '1035') +
          '\n1701\n2199\nIncome from operations\n160\n' +
          (i ? '177' : '184') +
          '\n301\n391\nOther income (expense), net\n31\n' +
          (i ? '(35)' : '110') +
          '\n44\n113\nNet income\n96\n' +
          (i ? '95' : '205') +
          '\n201\n315',
      },
      {
        queryId,
        text:
          'The following table presents segment operating income (loss) (in millions):\n' +
          months +
          'Operating income (loss):\nHorizon Cloud\n71\n' +
          (i ? '132' : '105') +
          '\n175\n243',
      },
    ];
  });
  const gaps = new Set<string>();
  const r = checkedAnalysis({ claims: [{ text, sourceRefs: refs }] }, j, rows, gaps);
  return { granted: !!r.analysis, gaps: [...gaps] };
}

test('directly reproducible quarter changes use both numbers on the same row with signed amounts and rounded percentages', () => {
  for (const [text, refs] of [
    ['Horizon Cloud 单季营业利润为132百万美元，较上年同期的71百万美元增加61百万美元。', ['q_sept']],
    ['Horizon Cloud 营业利润从第二季度105百万美元升至第三季度132百万美元，环比增加27百万美元。', undefined],
    [
      '按环比看，净利润从205百万美元降至95百万美元（减少110百万美元），但经营利润从184百万美元降至177百万美元（减少7百万美元）；同期其他收支净额从+110百万美元转为-35百万美元（变动-145百万美元）。',
      undefined,
    ],
    ['经营利润从184降至177，环比仅减少7（约3.8%）。', undefined],
    [
      '收入环比上升，从1035升至1190（约增加155，约15.0%）；经营利润同比改善，177对上年同期160（约增加10.6%）。',
      undefined,
    ],
  ] as const) {
    const r = statementAudit(text, refs ? [...refs] : undefined);
    assert.equal(r.granted, true, text + ' ' + r.gaps.join(' '));
  }
});

test('arithmetic never substitutes an unrelated row, cumulative column, incorrect unit or period, unseen endpoint, or wrong direction', () => {
  for (const text of [
    'Horizon Cloud 收入从105升至132，环比增加27百万美元。',
    'Horizon Cloud 营业利润从132升至105，环比增加27百万美元。',
    'Horizon Cloud 营业利润从105升至132，环比减少27百万美元。',
    'Horizon Cloud 营业利润从105升至132，同比增加27百万美元。',
    'Horizon Cloud 营业利润从105升至132，环比增加27亿美元。',
    'Horizon Cloud 营业利润从105升至132，环比增加28百万美元。',
    'Horizon Cloud 营业利润从105升至132，环比增加25.5%。',
    'Horizon Cloud 单季营业利润为243，上年同期175，同比增加68百万美元。',
    '经营利润从105升至132，环比增加27百万美元。',
    '经营利润从177升至184，环比增加7百万美元。',
    '经营利润由177升至205，环比增加28百万美元。',
    '经营利润环比减少7百万美元。',
    '同期经营利润、收入均未出现下降。',
  ])
    assert.equal(statementAudit(text).granted, false, text);
  assert.equal(
    statementAudit('Horizon Cloud 营业利润从105升至132，环比增加27百万美元。', ['q_sept']).granted,
    false,
  );
  assert.equal(statementAudit('经营利润未出现大幅下降，但略有减弱。').granted, true);
});

test('frozen navigation anchors cannot replace a complete sentence or crowd out the cost basis', () => {
  const navigation = 'Home Account Support Download Center Explore Notary View Sitemap All products';
  const segment = 'We reported results for two segments, Subscription Platform and Enterprise Services.';
  const sales = 'Notary subscriptions revenue increased 9% driven by premium seat upsell.';
  const costs =
    'Infrastructure and training investments are generally allocated based on relative gross margin.';
  const document = buildDocument({
    symbol,
    id: 'd_theme',
    cik: snapshot.security.cik,
    sourceKind: 'issuer',
    url: 'https://example.org/ir',
    html: [
      navigation,
      'The chief executive reviews segmented results for this period. ' + segment,
      sales,
      costs,
    ]
      .map((s) => '<p>' + s + '</p>')
      .join(''),
  });
  const rows = discoveryExcerpts(document, '核对 Notary 付费席位与基础设施成本分摊依据。', [
    'Explore Notary',
    segment,
  ]);
  assert.deepEqual(
    rows.map((s) => s.text),
    [segment, sales, costs],
  );
  for (const p of rows) assert.ok(document.text.startsWith(p.text, p.start));
});

test('accounting parentheses are validated as signed amounts, including fullwidth Chinese typography', () => {
  const j = job('其他损益');
  j.queries.push({ queryId: 'q_saved', symbol, source: 'SEC disclosure', fetchedAt, data: {} });
  const p = [
    {
      queryId: 'q_saved',
      text: 'CONSOLIDATED STATEMENTS OF INCOME\n(in millions)\nOther income (expense), net\n31\n(35)',
    },
  ];
  const options = [
    '净额为(35)百万美元。',
    '净额为（35）百万美元。',
    '净额为(31)百万美元。',
    '净额为（36）百万美元。',
    '净额为(35)亿美元。',
  ];
  const result = checkedAnalysis(
    { claims: options.map((text) => ({ text, sourceRefs: ['q_saved'] })) },
    j,
    p,
    new Set(),
  );
  assert.deepEqual(
    result.analysis.split('\n\n'),
    options.slice(0, 2).map((s) => s + ' [q_saved]'),
  );
});

test('two reported growth rates do not prove the company attributed their difference to a stated revenue driver', () => {
  const j = job('收入与付费席位的变化');
  j.queries.push({ queryId: 'q_saved', symbol, source: 'SEC disclosure', fetchedAt, data: {} });
  const source =
    'Subscription revenue increased 15% driven by higher prices. Paid seats grew 9% driven by geographic expansion.';
  const p = [{ queryId: 'q_saved', text: source }];
  const claims = [
    '付费席位增长9%，订阅收入增长15%，差额由公司归因于每用户价格提高。',
    '公司将收入增长15%与席位增长9%的增速差归因于提价。',
    '收入增长15%，公司归因于价格提高。席位增长9%。',
    '披露未将席位增长9%与收入增长15%的差额归因于提价。',
  ].map((text) => ({ text, sourceRefs: ['q_saved'] }));
  const gaps = new Set<string>();
  const r = checkedAnalysis({ claims }, j, p, gaps);
  assert.deepEqual(
    r.analysis.split('\n\n'),
    claims.slice(2).map((c) => c.text + ' [q_saved]'),
  );
  assert.deepEqual(r.refs, ['q_saved']);
  assert.equal(gaps.size, 1);
  const unrelated = checkedAnalysis(
    { claims: claims.slice(0, 1) },
    j,
    [
      {
        queryId: 'q_saved',
        text: source + ' The difference between 15% revenue growth and a budget of 15% was due to rounding.',
      },
    ],
    new Set(),
  );
  assert.equal(unrelated.analysis, '');
  const explicit = checkedAnalysis(
    { claims: claims.slice(0, 1) },
    j,
    [
      {
        queryId: 'q_saved',
        text:
          source +
          ' The difference between 15% revenue growth and 9% seat growth was due to price increases.',
      },
    ],
    new Set(),
  );
  assert.equal(explicit.analysis, claims[0]!.text + ' [q_saved]');
});

test('a prior scan hypothesis and peer index cannot be bundled with a valid disclosure citation in a handoff', () => {
  const j = job('核对本公司商业化依据。');
  j.queries.push(
    { queryId: 'q_theme', symbol, source: 'AI application theme context', fetchedAt, data: {} },
    { queryId: 'q_other', symbol: 'OTHER', source: 'peer_snapshot', fetchedAt, data: {} },
    { queryId: 'q_original', symbol, source: 'Issuer disclosure', fetchedAt, data: {} },
  );
  const passages = [{ queryId: 'q_original', text: 'Paid seats increased.' }];
  const claims = [['q_theme', 'q_original'], ['q_original', 'q_other'], ['q_original']].map(
    (sourceRefs, index) => ({ text: '付费席位增长。' + index, sourceRefs }),
  );
  const r = checkedAnalysis({ claims }, j, passages, new Set());
  assert.equal(r.analysis, '付费席位增长。2 [q_original]');
  assert.deepEqual(r.refs, ['q_original']);
});

test('signed prose preserves a negative table amount without treating a positive amount as a loss', () => {
  assert.ok(statementAudit('其他收益（费用）净额从正的110百万美元转为负的35百万美元。').granted);
  assert.ok(!statementAudit('其他收益（费用）净额为负的110百万美元。').granted);
  assert.ok(!statementAudit('其他收益（费用）净额为负的35亿美元。').granted);
});

test('a year-ago comparison alone cannot support an assertion of a sequential decline', () => {
  const mixed = '净利润从上年同期的96百万美元降至95百万美元，这解释了净利润环比回落。';
  assert.ok(!statementAudit(mixed, ['q_sept']).granted);
  assert.ok(statementAudit('净利润从上年同期的96百万美元降至95百万美元，不能证明环比回落。', ['q_sept']).granted);
  assert.ok(statementAudit('净利润同比从96百万美元降至95百万美元，环比从205百万美元降至95百万美元。').granted);
});
