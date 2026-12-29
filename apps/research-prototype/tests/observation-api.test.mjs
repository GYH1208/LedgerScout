import test from 'node:test';
import assert from 'node:assert/strict';
import * as api from '../src/discovery-api.js';

function recordingClient() {
  const calls = [];
  const client = api.createDiscoveryApi(async (path, options) => {
    calls.push({ path, ...options });
    return Response.json({ ok: true });
  });
  return { client, calls };
}

test('saving an observation and framing it need no symbols, materials or web grant', async () => {
  const { client, calls } = recordingClient();
  await client.createObservation('一个人可以同时指挥好几个 AI');
  const body = JSON.parse(calls[0].body);
  assert.equal(body.question, '一个人可以同时指挥好几个 AI');
  assert.deepEqual(Object.keys(body), ['question']);
  assert.equal(calls[0].path, '/api/equity/discovery/observations');
  await client.runObservation(
    'a/b',
    api.observationRun({
      mode: 'frame',
      expectedVersion: 0,
      notes: [{ text: '不要发送' }],
      symbols: ['A'],
      webGranted: true,
      query: '私密',
    })
  );
  assert.equal(calls[1].path, '/api/equity/discovery/observations/a%2Fb/run');
  const runBody = JSON.parse(calls[1].body);
  assert.equal('symbols' in runBody, false);
  assert.deepEqual(runBody, { mode: 'frame', expectedVersion: 0 });
  for (const call of calls) {
    assert.equal(call.method, 'POST');
    assert.equal(call.headers['content-type'], 'application/json');
    assert.equal(call.headers['x-ledgerscout-client'], 'web');
  }
});

test('local reads support paging, cancellation and job-bound original text', async () => {
  const { client, calls } = recordingClient();
  const { signal } = new AbortController();
  await client.observations(undefined, signal);
  await client.observations(26, signal);
  await client.observations(undefined, signal, 'pending');
  await client.observations(12, signal, 'conflict');
  await client.observation('a/b', signal);
  await client.observationPassage('a/b', 'job 1', 'sec:1/2', signal);
  assert.deepEqual(
    calls.map((call) => call.path),
    [
      '/api/equity/discovery/observations',
      '/api/equity/discovery/observations?before=26',
      '/api/equity/discovery/observations?filter=pending',
      '/api/equity/discovery/observations?before=12&filter=conflict',
      '/api/equity/discovery/observations/a%2Fb',
      '/api/equity/discovery/observations/a%2Fb/jobs/job%201/passages/sec%3A1%2F2',
    ]
  );
  for (const call of calls) {
    assert.equal(call.signal, signal);
    assert.equal(call.method, undefined);
    assert.equal(call.body, undefined);
  }
});

test('source text stays byte-for-byte intact, including outer whitespace and line endings', async () => {
  const { client, calls } = recordingClient();
  const text = '  初始记录\r\n\r\n 单价 112 元，现为 12 元。\n  ';
  const notes = [
    { title: '  买方记录 ', text },
    { title: '', text: '  \n' },
  ];
  await client.runObservation('a', api.observationRun({ mode: 'verify', expectedVersion: 0, notes }));
  const body = JSON.parse(calls[0].body);
  assert.deepEqual(body.notes, [{ title: '买方记录', text }]);
  assert.equal(api.noteBytes(notes), Buffer.byteLength(text));
});

test('a bound offset locates the right number and a mismatched offset cannot silently move', () => {
  const text = '112 元，现为 12 元。';
  const quote = '12 元';
  assert.equal(api.quoteLocation(text, { quote, offset: 9 }), 9);
  assert.equal(api.quoteLocation(text, { quote, offset: 8 }), -1);
  assert.equal(api.quoteLocation(text, { quote, offset: -1 }), -1);
  assert.equal(api.quoteLocation(text, { quote: '112 元', offset: 0 }), 0);
  assert.equal(api.quoteLocation(text, { quote: '12 元。' }), 9);
});

test('verification never sends a suggested search until explicitly granted', async () => {
  const { client, calls } = recordingClient();
  const input = {
    mode: 'verify',
    expectedVersion: 2,
    query: '包年 余量',
    provider: 'brave',
    notes: [
      { title: '采购记录', text: '测试费已支付。' },
      { title: '', text: ' ' },
    ],
    symbols: [],
    webGranted: false,
  };
  await client.runObservation('a', api.observationRun(input));
  const body = JSON.parse(calls[0].body);
  assert.equal('web' in body, false);
  assert.deepEqual(body, { mode: 'verify', expectedVersion: 2, strategy: 'single', notes: [input.notes[0]] });
  const run = api.observationRun({ ...input, notes: [], symbols: ['A', 'B'], webGranted: true });
  assert.deepEqual(run, {
    mode: 'verify',
    strategy: 'single',
    expectedVersion: 2,
    symbols: ['A', 'B'],
    web: { provider: 'brave', query: input.query },
  });
  assert.throws(() => api.observationRun({ ...input, notes: [] }), /材料/);
  assert.throws(
    () => api.observationRun({ ...input, webGranted: true, query: 'word '.repeat(40) + 'x' }),
    /200/
  );
  assert.throws(() => api.observationRun({ ...input, webGranted: true, query: 'a '.repeat(76) }), /75/);
  assert.throws(
    () => api.observationRun({ ...input, notes: [{ title: '', text: '中'.repeat(5400) }] }),
    /16000/
  );
  assert.throws(() => api.observationRun({ ...input, symbols: ['A', 'B', 'C', 'D'] }), /3/);
  assert.throws(
    () => api.observationRun({ ...input, webGranted: true, query: 'https://example.com' }),
    /关键词/
  );
  assert.throws(
    () => api.observationRun({ ...input, notes: [{ title: '', text: '一段\r\n \r\n'.repeat(65) }] }),
    /64/
  );
});

test('deep analysis and one prior quote require a selection, only the citation is sent', () => {
  const input = { mode: 'verify', expectedVersion: 1, notes: [{ title: '', text: '实际新增费用。' }] };
  const baseline = { quote: '没有新增费用。', passageId: 'p:0', number: 3, offset: 45, title: '旧账单' };
  const normal = api.observationRun(input);
  assert.equal(normal.strategy, 'single');
  assert.equal('baseline' in normal, false);
  assert.equal('rerun' in normal, false);
  assert.deepEqual(api.observationRun({ ...input, strategy: 'roles', baseline }), {
    ...normal, strategy: 'roles', baseline: { quote: baseline.quote, passageId: baseline.passageId },
  });
  assert.equal('baseline' in api.observationRun({ ...input, expectedVersion: 0, baseline }), false);
  assert.throws(() => api.observationRun({ ...input, strategy: 'other' }), /验证方式/);
});

test('a check-in schedules a new date without making a decision', async () => {
  const { client, calls } = recordingClient();
  const check = { expectedVersion: 2, nextCheck: '2027-03-01', resolvedGaps: ['核对付款情况。'] };
  await client.checkObservation('a/b', check);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/api/equity/discovery/observations/a%2Fb/checks');
  assert.equal(calls[0].method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].body), check);
});

test('confirmation, rejection and prefill keep the selected observation and job independent of a scan', async () => {
  const { client, calls } = recordingClient();
  const accept = {
    jobId: 'j',
    expectedVersion: 2,
    decision: 'accept',
    edit: {
      view: '暂缓',
      nextCheck: '2027-03-01',
      horizonMonths: 12,
      signal: {
        subject: '客户',
        basis: '相同套餐',
        period: '季度',
        supports: '增加',
        weakens: '减少',
        ifMissing: '等待',
      },
    },
  };
  const reject = { jobId: 'k', expectedVersion: 2, decision: 'reject' };
  await client.decideObservation('a/b', accept);
  await client.decideObservation('a/b', reject);
  await client.prefillObservation('a/b', 'j', 'MSFT');
  assert.deepEqual(
    calls.map((c) => c.path),
    [
      '/api/equity/discovery/observations/a%2Fb/decisions',
      '/api/equity/discovery/observations/a%2Fb/decisions',
      '/api/equity/discovery/observations/a%2Fb/prefill',
    ]
  );
  assert.deepEqual(
    calls.map((c) => JSON.parse(c.body)),
    [accept, reject, { jobId: 'j', symbol: 'MSFT' }]
  );
  for (const call of calls) assert.equal(call.method, 'POST');
  const conflict = api.createDiscoveryApi(async () =>
    Response.json({ error: '版本已更新' }, { status: 409 })
  );
  await assert.rejects(conflict.decideObservation('a', accept), /版本已更新/);
});
