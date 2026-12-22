import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseConfig } from '@ledgerscout/chain-data';
import { flowQuery, row, owner, peer } from '../../chain-data/test/fixtures/flows.js';
import { fallbackAnswer, parseAnswer, renderAnswer } from '../src/answer.js';
import { runAgent } from '../src/runtime.js';
import type { ModelRequest } from '../src/types.js';
const final = (queryId: string) => ({ content: JSON.stringify({ kind: 'answer', queryIds: [queryId],
  claims: [{ queryId, field: 'flow_summary' }, { queryId, field: 'counterparties' }] }) });
function id(r: ModelRequest): string { return JSON.parse(r.messages.find(m => m.role === 'tool')!.content).queryId; }
async function harness(partial: boolean | 'incoming' = false, rich = false) {
  const dir = await mkdtemp(join(tmpdir(), 'ledger-flow-runtime-')); let http = 0; let models = 0;
  const config = parseConfig({ ALCHEMY_API_KEY: 'offline', ETHERSCAN_API_KEY: 'offline', REQUEST_INTERVAL_MS: '0', MAX_RETRIES: '0' });
  const request = async (r: ModelRequest) => {
    models++;
    if (!r.messages.some(m => m.role === 'tool')) return { content: '', toolCalls: [{ id: 'transfers', name: 'list_asset_transfers',
      arguments: { address: owner, ...(partial === true ? { pageSize: 1, maxRecords: 1 } : {}) } }] };
    if (!r.messages.some(m => m.role === 'tool' && m.name === 'analyze_asset_flows')) return { content: '', toolCalls: [
      { id: 'analysis', name: 'analyze_asset_flows', arguments: { queryId: id(r) } }] };
    return final(id(r));
  };
  const fetcher = (async (_input, init) => {
    http++; const b = JSON.parse(String(init?.body)); const incoming = b.params?.[0]?.toAddress === owner;
    const offset = Number(b.params?.[0]?.pageKey ?? 0);
    const length = partial === 'incoming' ? (incoming ? Number(b.params[0].maxCount) : 0) : rich ? 5 : 1;
    const transfers = Array.from({ length }, (_, i) => ({
      uniqueId: (incoming ? 'in' : 'out') + (offset + i), hash: '0x' + 'a'.repeat(64), blockNum: '0xa',
      from: incoming ? rich ? '0x' + String(i + 2).repeat(40) : peer : owner, to: incoming ? owner : peer,
      category: rich ? 'erc20' : 'external', asset: rich ? 'TESTTOKEN' : 'ETH', value: incoming ? 2 : 3,
      rawContract: { value: incoming ? '0x1bc16d674ec80000' : '0x29a2241af62c0000', decimal: '0x12', address: rich ? '0x' + String(i + 2).repeat(40) : null },
    }));
    const value = b.method === 'eth_chainId' ? '0x1' : b.method === 'eth_blockNumber' ? '0xa' :
      { transfers, ...(partial && length ? { pageKey: String(offset + length) } : {}) };
    return Response.json({ jsonrpc: '2.0', id: b.id, result: value });
  }) as typeof fetch;
  const run = (extra: Partial<Parameters<typeof runAgent>[0]> = {}) => runAgent({ input: `分析 ${owner} 的资金流和主要往来地址`, config,
    outputDirectory: dir, request, fetch: fetcher, ...extra });
  return { dir, run, calls: () => ({ http, models }), close: () => rm(dir, { recursive: true, force: true }) };
}
test('flow facts render exact source amounts, counterparties and evidence rather than model totals', () => {
  const q = flowQuery([row('in', { rawValue: '0x1bc16d674ec80000' })], [row('out', { from: owner, to: peer, rawValue: '0x29a2241af62c0000' })]);
  const draft = parseAnswer(final(q.queryId).content, [q]); const answer = renderAnswer(draft, [q]);
  assert.match(answer, /流入.*2/); assert.match(answer, /流出.*3/); assert.match(answer, /净流量.*-1/);
  assert.match(answer, /主要对手方/); assert.match(answer, new RegExp(peer)); assert.match(answer, /q_flow/);
  assert.throws(() => parseAnswer(JSON.stringify({ kind: 'answer', queryIds: [q.queryId], claims: [{ queryId: q.queryId, field: 'flow_summary', amount: 999 }] }), [q]));
});
test('unknown precision and partial history stay explicit in flow answers', () => {
  const q = flowQuery([row('unknown', { category: 'erc20', tokenAddress: '0x' + 'a'.repeat(40), decimalsHex: null })], [], false);
  const answer = renderAnswer(parseAnswer(final(q.queryId).content, [q]), [q]);
  assert.match(answer, /部分历史|已取得样本/); assert.match(answer, /精度.*缺失|精度.*missing/); assert.match(answer, /原始单位/);
});
test('Pi queries transfers then analyzes full evidence with no extra data requests', async () => {
  const h = await harness();
  try {
    const r = await h.run(); assert.equal(r.status, 'completed'); assert.equal(r.counts.tools, 2); assert.equal(r.counts.http, 4);
    assert.match(r.answer, /净流量.*-1/); assert.match(r.answer, /主要对手方/);
    assert.equal(r.queries[0]?.data.flowAnalysis.assets[0].netAmount, '-1');
  } finally { await h.close(); }
});
test('a page-size change reuses both directions at the same 50-record limit', async () => {
  const h = await harness('incoming');
  let turn = 0;
  try {
    const r = await h.run({ request: async req => {
      if (++turn <= 2) return { content: '', toolCalls: [{ id: 'transfers' + turn, name: 'list_asset_transfers',
        arguments: { address: owner, ...(turn === 2 ? { pageSize: 50, maxPages: 2 } : {}) } }] };
      return final(id(req));
    } });
    assert.equal(r.counts.http, 5); // chain, snapshot, two incoming pages, one outgoing page
    assert.equal(h.calls().http, 5);
    assert.equal(r.queries.length, 1);
    assert.equal(r.queries[0]?.data.incoming.count, 50);
    assert.equal(r.status, 'partial');
    assert.equal((r.answer.match(/资金流分析/g) ?? []).length, 1);
    assert.doesNotMatch(r.answer, /未通过校验/);
  } finally { await h.close(); }
});
test('a larger attainable sample or a different block range must not hit the transfer cache', async () => {
  const h = await harness('incoming');
  let turn = 0;
  try {
    const r = await h.run({ request: async () => ++turn === 1 ? { content: '', toolCalls: [
      { id: 'small', name: 'list_asset_transfers', arguments: { address: owner, pageSize: 1, maxPages: 1 } },
      { id: 'more', name: 'list_asset_transfers', arguments: { address: owner, pageSize: 2, maxPages: 1 } },
      { id: 'other', name: 'list_asset_transfers', arguments: { address: owner, pageSize: 2, maxPages: 1, startBlock: 5 } },
    ] } : { content: JSON.stringify({ kind: 'clarification', message: '请选择范围' }) } });
    assert.deepEqual(r.queries.map(q => [q.range.startBlock, q.data.incoming.count]), [[0,1],[0,2],[5,2]]);
    assert.equal(r.counts.http, 8);
    assert.equal((r.answer.match(/资金流分析/g) ?? []).length, 3);
  } finally { await h.close(); }
});
test('identical samples render once in normal and fallback answers without hiding either evidence ID', () => {
  const q = flowQuery([row('a'), row('b')]);
  const other = { ...flowQuery([row('b'), row('a')]), queryId: 'q_other' };
  const queries = [q, other];
  const draft = parseAnswer(JSON.stringify({ kind: 'answer', queryIds: queries.map(x => x.queryId),
    claims: queries.flatMap(x => JSON.parse(final(x.queryId).content).claims) }), queries);
  for (const answer of [renderAnswer(draft, queries), fallbackAnswer(queries, '', true)]) {
    assert.equal((answer.match(/资金流分析/g) ?? []).length, 1);
    assert.match(answer, /q_flow/);
    assert.match(answer, /q_other/);
  }
  other.data.incoming.transfers[0].rawValue = '0x3';
  assert.equal((fallbackAnswer(queries, '', true).match(/资金流分析/g) ?? []).length, 2);
});
test('flow analysis cannot upgrade a page-limited source to complete', async () => {
  const h = await harness(true);
  try { const r = await h.run(); assert.equal(r.status, 'partial'); assert.match(r.answer, /部分历史|已取得样本/); }
  finally { await h.close(); }
});
test('historical follow-up explains an exhausted zero outflow without appending a contradictory model guess', async () => {
  const h = await harness('incoming');
  try {
    const first = await h.run();
    const queryId = first.queries[0]!.queryId;
    const follow = await h.run({ sessionId: first.sessionId,
      input: `请基于查询 ${queryId} 的现有证据分析主要往来地址，解释最大的资金流出去了哪里，不要刷新数据。`,
      request: async () => ({ content: JSON.stringify({ ...JSON.parse(final(queryId).content),
        interpretation: '如方向为流出而未显示，很可能是翻页上限未覆盖，需要继续分页。' }) }) });
    assert.equal(follow.counts.http, 0);
    assert.equal(follow.status, 'partial');
    assert.match(follow.answer, /流入：部分历史/);
    assert.match(follow.answer, /流出：范围完成/);
    assert.match(follow.answer, /没有最大流出去向/);
    assert.doesNotMatch(follow.answer, /翻页上限未覆盖|继续分页/);
  } finally { await h.close(); }
});
test('a mixed tool batch cannot restart a stalled analysis of one explicitly named historical transfer query', async () => {
  const h = await harness('incoming');
  try {
    const first = await h.run();
    const queryId = first.queries[0]!.queryId;
    const analysis = { name: 'analyze_asset_flows', arguments: { queryId } };
    const peers = { name: 'read_query_evidence', arguments: { queryId, collection: 'flow_counterparties', offset: 0, limit: 20 } };
    const batches = [[analysis], [peers], [analysis], [peers, { ...peers, arguments: { ...peers.arguments, collection: 'flow_assets' } }]];
    const follow = await h.run({ sessionId: first.sessionId, input: `根据 ${queryId} 分析主要往来地址和最大流出，不要刷新`,
      request: async () => {
        const calls = batches.shift();
        if (!calls) throw Error('No model budget left');
        return { content: '', toolCalls: calls.map((call, i) => ({ ...call, id: `batch${batches.length}_${i}` })) };
      } });
    assert.equal(follow.status, 'partial');
    assert.equal(follow.counts.models, 4);
    assert.equal(follow.counts.http, 0);
    assert.deepEqual(follow.queries.map(q => q.queryId), [queryId]);
    assert.match(follow.answer, /主要对手方/);
    assert.match(follow.answer, /没有最大流出去向/);
    assert.match(follow.warnings.join(''), /重复/);
  } finally { await h.close(); }
});
test('zero outgoing sample with incomplete coverage cannot establish the absence of outflows', () => {
  const partial = flowQuery([row('in')], [], false);
  const answer = fallbackAnswer([partial], '', true);
  assert.match(answer, /不能断定没有流出/);
  assert.doesNotMatch(answer, /没有最大流出去向/);
  const paid = flowQuery([], [row('out', { direction: 'outgoing', from: owner, to: peer })]);
  const paidAnswer = fallbackAnswer([paid], '', true);
  assert.match(paidAnswer, /流出已知金额排名/);
  assert.doesNotMatch(paidAnswer, /没有最大流出去向|不能断定没有流出/);
});
test('analysis request repairs a count-only answer instead of claiming analysis was completed', async () => {
  const h = await harness(); let turn = 0;
  try {
    const r = await h.run({ request: async req => ++turn === 1 ? { content: '', toolCalls: [
      { id: 'transfers', name: 'list_asset_transfers', arguments: { address: owner } }] } :
      turn === 2 ? { content: JSON.stringify({ kind: 'answer', queryIds: [id(req)], claims: [{ queryId: id(req), field: 'incoming.count' }] }) } : final(id(req)) });
    assert.equal(turn, 3); assert.equal(r.status, 'completed'); assert.match(r.answer, /净流量/);
  } finally { await h.close(); }
});
test('analysis tool rejects unavailable query IDs without data access', async () => {
  const h = await harness(); let turn = 0; let denied = false;
  try {
    const r = await h.run({ request: async () => ++turn === 1 ? { content: '', toolCalls: [
      { id: 'bad', name: 'analyze_asset_flows', arguments: { queryId: 'q_other' } }] } :
      { content: JSON.stringify({ kind: 'clarification', message: '请先提供转账证据' }) },
      onEvent: e => { if (e.type === 'tool_finished' && e.isError) denied = true; } });
    assert.equal(denied, true); assert.equal(r.counts.http, 0); assert.equal(r.status, 'awaiting_user');
  } finally { await h.close(); }
});
test('cancelled analysis resumes using unchanged source hashes and cumulative budgets', async () => {
  const h = await harness(); const ctl = new AbortController();
  try {
    const first = await h.run({ signal: ctl.signal, onEvent: e => { if (e.type === 'tool_finished' && e.name === 'analyze_asset_flows') ctl.abort(); } });
    assert.equal(first.status, 'cancelled'); const q = first.queries[0]!;
    const path = join(first.directory, 'queries', q.queryId, 'query.json'); const before = await readFile(path, 'utf8');
    const resumed = await h.run({ input: '', sessionId: first.sessionId, resumeRunId: first.runId });
    assert.equal(resumed.status, 'completed'); assert.equal(resumed.counts.http, first.counts.http); assert.equal(resumed.counts.tools, first.counts.tools);
    assert.equal(await readFile(path, 'utf8'), before); assert.match(resumed.answer, /净流量.*-1/);
  } finally { await h.close(); }
});
test('multi-token analysis fits estimated context without raising runtime limits', async () => {
  const h = await harness(false, true);
  try {
    const r = await h.run({ input: `分析 ${owner} 的资金流和主要往来地址。研究背景：${'a'.repeat(1000)}` });
    assert.equal(r.status, 'completed'); assert.equal(r.counts.models, 3);
    assert.equal(r.queries[0]?.data.flowAnalysis.assets.length, 5);
  } finally { await h.close(); }
});
test('paged multi-token flow details do not accumulate oversized tool context', async () => {
  const h = await harness(false, true); let turn = 0;
  try {
    const r = await h.run({ input: `分析 ${owner} 的资金流和主要往来地址。研究背景：${'a'.repeat(1000)}`, request: async req => {
      turn++;
      if (turn === 1) return { content: '', toolCalls: [{ id: 'transfers', name: 'list_asset_transfers', arguments: { address: owner } }] };
      if (turn === 2) return { content: '', toolCalls: [{ id: 'analysis', name: 'analyze_asset_flows', arguments: { queryId: id(req) } }] };
      if (turn < 6) return { content: '', toolCalls: [{ id: `details${turn}`, name: 'read_query_evidence', arguments: { queryId: id(req), collection: 'flow_assets', offset: turn - 3, limit: 1 } }] };
      return final(id(req));
    } });
    assert.equal(r.status, 'completed', JSON.stringify({ error: r.error, counts: r.counts })); assert.equal(r.counts.http, 4); assert.equal(r.counts.models, 6);
  } finally { await h.close(); }
});
for (const wording of ['分析该地址按币种的流入、流出和净额', 'Analyze the net flow for this address', 'Show per-asset inflows and outflows']) {
  test(`flow intent requires actual analysis: ${wording}`, async () => {
    const h = await harness(); let turn = 0;
    try {
      const r = await h.run({ input: `${owner} ${wording}`, request: async req => ++turn === 1 ? { content: '', toolCalls: [
        { id: 'transfers', name: 'list_asset_transfers', arguments: { address: owner } }] } : turn === 2 ?
        { content: JSON.stringify({ kind: 'answer', queryIds: [id(req)], claims: [{ queryId: id(req), field: 'incoming.count' }] }) } : final(id(req)) });
      assert.equal(turn, 3); assert.match(r.answer, /净流量/);
    } finally { await h.close(); }
  });
}
test('flow raw-detail requests keep truthful pagination without overflowing analysis context', async () => {
  const h = await harness(false, true); let turn = 0;
  try {
    const r = await h.run({ input: `分析 ${owner} 资金流。背景${'a'.repeat(1000)}`, request: async req => {
      turn++;
      if (turn === 1) return { content: '', toolCalls: [{ id: 'transfers', name: 'list_asset_transfers', arguments: { address: owner } }] };
      if (turn === 2) return { content: '', toolCalls: [{ id: 'analysis', name: 'analyze_asset_flows', arguments: { queryId: id(req) } }] };
      if (turn === 3) return { content: '', toolCalls: [{ id: 'raw', name: 'read_query_evidence', arguments: { queryId: id(req), collection: 'incoming', offset: 0, limit: 20 } }] };
      const page = JSON.parse(req.messages.filter(m => m.role === 'tool').at(-1)!.content);
      assert.equal(page.records.length, 2); assert.equal(page.totalAvailable, 5); assert.equal(page.hasMore, true);
      return final(id(req));
    } });
    assert.equal(r.status, 'completed'); assert.equal(r.queries[0]?.data.incoming.count, 5);
  } finally { await h.close(); }
});

test('historical counterparty reads stop on the second duplicate page without refreshing data',async()=>{
  const h=await harness();
  try{
    const first=await h.run(); const queryId=first.queries[0]!.queryId;let calls=0;
    const follow=await h.run({sessionId:first.sessionId,input:'分析上次资金流的对手方 '+queryId,request:async r=>{
      calls++;
      if(r.finalOnly)return final(queryId);
      return{content:'',toolCalls:[{id:'f'+calls,name:'read_query_evidence',arguments:{queryId,collection:'flow_counterparties',offset:0,limit:5}}]};
    }});
    assert.equal(follow.status,'completed');assert.equal(calls,4);assert.equal(follow.counts.http,0);
    assert.match(follow.warnings.join(''),/重复/);
  }finally{await h.close();}
});
