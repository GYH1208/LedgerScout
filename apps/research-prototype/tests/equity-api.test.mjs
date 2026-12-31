import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createEquityApi, parseSymbols, isEquityRunning, marketReturnPair, refreshProgress } from '../src/equity-api.js';
import { researchSymbols } from '../src/equity-question.js';

test('research accepts a company name or ticker within the question', () => {
  for (const prompt of ['分析一下甲骨文的长期趋势', 'Oracle 的现金流如何？', '分析甲骨文（ORCL）的 FCF', '看看 orcl']) {
    assert.deepEqual(researchSymbols(prompt), ['ORCL']);
  }
  assert.deepEqual(researchSymbols('苹果的 AI 业务对 EPS 有何影响？'), ['AAPL']);
  assert.deepEqual(researchSymbols('分析一下 Q3 的 AI、EPS 和自由现金流 q_ABC-2026'), []);
  assert.deepEqual(researchSymbols('分析 $AI 的业务'), ['AI']);
  assert.deepEqual(researchSymbols('BRK.B 的估值怎么样？'), ['BRK.B']);
  assert.deepEqual(researchSymbols('分析一下 PLTR'), ['PLTR']);
});

test('research matches local names and keeps ambiguous issuers available for selection', () => {
  const state = {
    pool: {symbols:['EXM', 'XYZ', 'GOOG']},
    companies: [
      {security:{symbol:'EXM', name:'Acme & Sons, Inc.'}},
      {security:{symbol:'GOOG', name:'Alphabet Inc.'}},
    ],
  };
  assert.deepEqual(researchSymbols('分析一下 ACME & SONS 的毛利率', state), ['EXM']);
  assert.deepEqual(researchSymbols('看看 xyz 的股价', state), ['XYZ']);
  assert.deepEqual(new Set(researchSymbols('比较微软和苹果')), new Set(['MSFT','AAPL']));
  assert.deepEqual(new Set(researchSymbols('分析谷歌', state)), new Set(['GOOG','GOOGL']));
  assert.deepEqual(researchSymbols('Alphabet (GOOGL) 的财报', state), ['GOOGL']);
  assert.deepEqual(researchSymbols('GOOG 的估值', state), ['GOOG']);
});

test('partial refresh shows completed, remaining, and actual supplier failure reasons',()=>{
  const text=refreshProgress({kind:'stocks',status:'partial',completed:['AAPL'],remaining:['MSFT'],errors:[{symbol:'MSFT',code:'PERMISSION_DENIED'}]});
  assert.ok(text.includes('AAPL'));assert.ok(text.includes('MSFT'));assert.ok(text.includes('权限'));
});

test('market display reads trading-day return keys from the data contract',()=>{
  assert.deepEqual(marketReturnPair({returns:{'21d':12.5},relativeToSpy:{'21d':3.1}},'21'),{value:12.5,relative:3.1});
  assert.deepEqual(marketReturnPair({returns:{'1d':null},relativeToSpy:{}},'1'),{value:null,relative:null});
});

test('symbol input is explicit, normalized, unique and bounded', () => {
  assert.deepEqual(parseSymbols('aapl, MSFT\nBRK.B aapl'), ['AAPL', 'MSFT', 'BRK.B']);
  assert.deepEqual(parseSymbols(''), []);
  assert.throws(() => parseSymbols('AAPL/MSFT'), /股票代码/);
  assert.throws(() => parseSymbols('A B C D E F', 5), /5/);
});

test('cached reads stay GET and mutations carry the web client header', async (t) => {
  const calls = [];
  const server = createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    calls.push({ path: req.url, method: req.method, client: req.headers['x-ledgerscout-client'], body: body && JSON.parse(body) });
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/equity/screen') { res.statusCode = 422; res.end(JSON.stringify({ error: '缺少可比较期间' })); }
    else res.end(JSON.stringify({ ok: true }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const api = createEquityApi((path, options) => fetch(`http://127.0.0.1:${server.address().port}${path}`, options));
  await api.state();
  await api.refresh({ kind: 'stocks', symbols: ['AAPL'] });
  await api.evidence('job/a', 'query?#', 20);
  await api.comparison('ABC', ['BCD', 'CDE'], 'quarterly', undefined, 300);
  assert.deepEqual(calls[0], { path: '/api/equity/state', method: 'GET', client: undefined, body: '' });
  assert.deepEqual(calls[1], { path: '/api/equity/refresh', method: 'POST', client: 'web', body: { kind: 'stocks', symbols: ['AAPL'] } });
  assert.equal(calls[2].path, '/api/equity/evidence/job%2Fa/query%3F%23?offset=20');
  assert.equal(calls[3].method, 'GET');
  assert.equal(calls[3].path, '/api/equity/comparison?symbol=ABC&frequency=quarterly&peer=BCD&peer=CDE&assumedCap=300');
  await assert.rejects(api.screen({ filters: [] }), /缺少可比较期间/);
});

test('unavailable or malformed services fail without fallback data', async () => {
  const api = createEquityApi(async () => new Response('<html>preview</html>'));
  await assert.rejects(api.state(), /服务/);
  await assert.rejects(createEquityApi(async () => new Response('{}', { status: 503 })).state(), /503/);
});

test('polling is limited to ongoing work', () => {
  assert.equal(isEquityRunning({ busy: false, activeJob: { status: 'completed' } }), false);
  assert.equal(isEquityRunning({ busy: true }), true);
  assert.equal(isEquityRunning({ activeJob: { status: 'loading' } }), true);
  assert.equal(isEquityRunning(null), false);
});
