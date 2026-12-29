import test from 'node:test';
import assert from 'node:assert/strict';
import type { ModelRequest } from '../src/types.js';
const key = 'offline-deepseek-secret';
const request: ModelRequest = { messages: [{ role: 'user', content: 'query' }], tools: [] };
test('input budgets are validated independently, forwarded to runtimes and kept off the wire', async () => {
  const { loadModelConfig, createDeepSeekRequest } = await import('../src/model.js');
  const offline = { DEEPSEEK_API_KEY: key, DEEPSEEK_MODEL: 'deepseek-flash' };
  for (const [name, low, high] of [
    ['LEDGERSCOUT_MAX_INPUT_TOKENS', 4096, 65536],
    ['LEDGERSCOUT_MAX_CONTEXT_BYTES', 8192, 131072],
  ] as const) {
    for (const value of ['', '1.5', '1e4', '10000x', String(low - 1), String(high + 1)])
      assert.throws(() => loadModelConfig({ ...offline, [name]: value }), new RegExp(name));
  }
  const config = loadModelConfig({ ...offline, LEDGERSCOUT_MAX_INPUT_TOKENS:' 50000 ', LEDGERSCOUT_MAX_CONTEXT_BYTES:'120000' });
  let wire: any;
  const send = createDeepSeekRequest(config, async (_url, init) => {
    wire = JSON.parse(String(init?.body));
    return Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '{}' } }] });
  });
  assert.equal(send.maxInputTokens, 50000);
  assert.equal(send.maxContextBytes, 120000);
  await send({ ...request, inputBudget: { maxInputTokens: 50000, maxContextBytes: 120000 }, skipMemory:true });
  assert.equal(wire.inputBudget, undefined);
  assert.equal(wire.skipMemory, undefined);
  assert.throws(() => createDeepSeekRequest({ ...config, maxInputTokens: NaN }), /LEDGERSCOUT_MAX_INPUT_TOKENS/);
  assert.throws(() => createDeepSeekRequest({ ...config, maxContextBytes: 131073 }), /LEDGERSCOUT_MAX_CONTEXT_BYTES/);
});
test('DeepSeek adapter uses official endpoint and returns validated function arguments', async () => {
  const { createDeepSeekRequest } = await import('../src/model.js');
  let payload: any;
  const call = createDeepSeekRequest({ key, model: 'deepseek-flash' }, (async (url, init) => {
    assert.equal(String(url), 'https://api.deepseek.com/chat/completions');
    assert.equal(init?.redirect, 'error'); payload = JSON.parse(String(init?.body));
    return Response.json({ choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
      tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_eth_balance', arguments: '{"address":"0x1111111111111111111111111111111111111111"}' } }] } }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
  }) as typeof fetch);
  const r = await call({ ...request, tools: [{ name: 'get_eth_balance', description: 'balance', parameters: { type: 'object', properties: {} } }] });
  assert.equal(payload.max_tokens, 16_384);
  assert.equal(payload.reasoning_effort, 'high');
  assert.equal(payload.model, 'deepseek-flash'); assert.equal(payload.thinking.type, 'enabled');
  assert.equal(r.toolCalls?.[0]?.id, 'c1'); assert.equal(r.usage?.totalTokens, 15);
  assert.ok(!JSON.stringify(r).includes(key));
});

test('DeepSeek wire messages preserve tool-call identities and no synthetic tool results', async () => {
  const { createDeepSeekRequest } = await import('../src/model.js');
  const call = createDeepSeekRequest({ key, model: 'deepseek-flash' }, (async (_url, init) => {
    const p = JSON.parse(String(init?.body));
    assert.equal(p.messages[1].tool_calls[0].id, 'c');
    assert.equal(p.messages[1].reasoning_content, '');
    assert.equal(p.messages[2].tool_call_id, 'c');
    assert.equal(p.tool_choice, 'none'); assert.equal(p.tools, undefined);
    return Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '{}' } }] });
  }) as typeof fetch);
  await call({ tools: [], messages: [{ role: 'user', content: 'query' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'c', name: 'balance', arguments: {} }] },
    { role: 'tool', content: '{"ok":true}', callId: 'c', name: 'balance' }] });
});

test('DeepSeek credentials, authentication errors and malformed responses never leak secrets', async () => {
  const { createDeepSeekRequest } = await import('../src/model.js');
  assert.throws(() => createDeepSeekRequest({ key: '', model: 'deepseek-flash' }), /DEEPSEEK_API_KEY/);
  const auth = createDeepSeekRequest({ key, model: 'deepseek-flash' }, (async () => new Response(key, { status: 401 })) as typeof fetch);
  await assert.rejects(auth(request), (e: any) => !e.retryable && !e.message.includes(key));
  const limited = createDeepSeekRequest({ key, model: 'deepseek-flash' }, (async () => new Response(key, { status: 429 })) as typeof fetch);
  await assert.rejects(limited(request), (e: any) => e.retryable === true && !e.message.includes(key));
  const malformed = createDeepSeekRequest({ key, model: 'deepseek-flash' }, (async () => Response.json({ choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: '',
    tool_calls: [{ id: 'c', type: 'function', function: { name: 'x', arguments: '{bad' } }] } }] })) as typeof fetch);
  await assert.rejects(malformed(request), /invalid|malformed/i);
});

test('DeepSeek adapter honours a parent abort and redacts response echoes', async () => {
  const { createDeepSeekRequest } = await import('../src/model.js');
  const ctl = new AbortController(); ctl.abort();
  const call = createDeepSeekRequest({ key, model: 'deepseek-flash' }, (async () => { throw new Error('must not fetch'); }) as typeof fetch);
  await assert.rejects(call({ ...request, signal: ctl.signal }));
  const echo = createDeepSeekRequest({ key, model: 'deepseek-flash' }, (async () => Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: key } }] })) as typeof fetch);
  assert.equal((await echo(request)).content, '[REDACTED]');
});

test('per-request output reserve caps the provider payload and invalid limits never fetch', async () => {
  const { createDeepSeekRequest } = await import('../src/model.js');
  let calls = 0;
  const call = createDeepSeekRequest({ key, model: 'deepseek-flash' }, (async (_url, init) => {
    calls++; assert.equal(JSON.parse(String(init?.body)).max_tokens, 500);
    return Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '{}' } }] });
  }) as typeof fetch);
  await call({ ...request, maxOutputTokens: 500 });
  for (const maxOutputTokens of [0, -1, NaN, 1.5]) await assert.rejects(call({ ...request, maxOutputTokens }), /output limit/i);
  assert.equal(calls, 1);
});

test('thinking is configurable and an invalid setting cannot silently turn it off', async () => {
  const { loadModelConfig, createDeepSeekRequest } = await import('../src/model.js');
  const config = (s: string) => loadModelConfig({ DEEPSEEK_API_KEY: key, DEEPSEEK_THINKING: s });
  assert.equal(config('enabled').thinking, true);
  assert.throws(() => config('nope'), /DEEPSEEK_THINKING/);
  let sent: any;
  await createDeepSeekRequest(config('disabled'), async (_url, init) => {
    sent = JSON.parse(String(init?.body));
    return Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '{}' } }] });
  })({ ...request, jsonObject: true });
  assert.equal(sent.thinking.type, 'disabled');
  assert.equal(sent.reasoning_effort, undefined);
  assert.equal(sent.response_format.type, 'json_object');
});

test('thinking continuity is confined to one tool loop and never exposed in replies or history', async () => {
  const { createDeepSeekRequest } = await import('../src/model.js');
  const bodies: any[] = [];
  const call = createDeepSeekRequest({key, model:'deepseek-flash'}, async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    const tool_calls = [{ id: 'lookup', type: 'function', function: { name:'query_table', arguments:'{}' } }];
    const first = bodies.length === 1;
    return Response.json({ choices: [{ finish_reason: first?'tool_calls':'stop',
      message: { role:'assistant', content:first?null:'{}', reasoning_content:'private-marker-'+bodies.length,
        ...(first?{tool_calls}:{}) } }] });
  });
  const tools = [{name:'query_table', description:'lookup', parameters:{ type:'object', properties:{} }}];
  const continuation = {};
  const reply = await call({...request, tools, continuation});
  const messages: ModelRequest['messages'] = [...request.messages,
    { role:'assistant', content:'', toolCalls:reply.toolCalls },
    { role:'tool', callId:'lookup', content:'{}' }];
  await call({messages, tools, continuation});
  await call({messages, tools:[], continuation, jsonObject:true});
  await call({messages, tools, continuation:{}});
  assert.equal(bodies[1].messages[1].reasoning_content,'private-marker-1');
  assert.equal(bodies[2].messages[1].reasoning_content,'private-marker-1');
  assert.equal(bodies[2].response_format.type,'json_object');
  assert.equal(bodies[3].messages[1].reasoning_content,'');
  assert.ok(!JSON.stringify({reply,messages,continuation}).includes('private-marker'));
});

test('structured research preserves thinking with enough space for a final answer',async()=>{
  const {toDeepSeekPayload} = await import('../src/model.js');
  const body=toDeepSeekPayload({...request,finalOnly:true,jsonObject:true},'deepseek-flash');
  assert.equal(body.thinking.type,'enabled');
  assert.equal(body.reasoning_effort,'high');
  assert.equal(body.response_format?.type,'json_object');
  assert.equal(body.max_tokens, 16_384);
});

test('the local payload and HTTP adapter apply the same mode and task ceilings', async () => {
  const { toDeepSeekPayload } = await import('../src/model.js');
  const structured = { ...request, jsonObject: true };
  assert.equal(toDeepSeekPayload(structured,'deepseek-flash',undefined,false).max_tokens, 2000);
  assert.equal(toDeepSeekPayload({...structured,maxOutputTokens:500},'deepseek-flash').max_tokens, 500);
  assert.equal(toDeepSeekPayload(request, 'deepseek-flash', 8192).max_tokens, 8192);
});

test('DeepSeek accepts bounded effort and output settings for tool, plain and JSON responses', async () => {
  const { loadModelConfig, createDeepSeekRequest } = await import('../src/model.js');
  for (const effort of ['low', 'high', 'max']) {
    const config = loadModelConfig({ DEEPSEEK_API_KEY: key, DEEPSEEK_THINKING: 'enabled',
      DEEPSEEK_REASONING_EFFORT: effort, DEEPSEEK_MAX_TOKENS: '24576' });
    const sent: any[] = [];
    const call = createDeepSeekRequest(config, async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)));
      return Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '{}' } }] });
    });
    await call(request);
    await call({ ...request, jsonObject: true, maxOutputTokens: 32768 });
    await call({ ...request, tools: [{ name: 'look', description: 'look', parameters: {} }], maxOutputTokens: 9000 });
    assert.deepEqual(sent.map(body => body.max_tokens), [24576, 24576, 9000]);
    assert.ok(sent.every(body => body.reasoning_effort === effort && body.thinking.type === 'enabled'));
  }
});

test('invalid DeepSeek effort and token limits are rejected before any request', async () => {
  const { loadModelConfig, createDeepSeekRequest } = await import('../src/model.js');
  for (const value of ['', 'none', 'highest', 'bad']) {
    assert.throws(() => loadModelConfig({ DEEPSEEK_REASONING_EFFORT: value }), /DEEPSEEK_REASONING_EFFORT/);
  }
  for (const value of ['', '0', '-1', '4k', '1.25', '1e4', '32769']) {
    assert.throws(() => loadModelConfig({ DEEPSEEK_MAX_TOKENS: value }), /DEEPSEEK_MAX_TOKENS/);
  }
  assert.throws(() => createDeepSeekRequest({ key, model: 'deepseek-flash', maxOutputTokens: 32769 }), /limit/i);
  assert.throws(() => createDeepSeekRequest({ key, model: 'deepseek-flash', reasoningEffort: 'bad' as never }), /effort/i);
});
