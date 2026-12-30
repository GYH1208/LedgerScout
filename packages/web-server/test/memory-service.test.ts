import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModelRequest, RequestModel } from '@ledgerscout/agent-runtime';
import { MemoryStore } from '../src/memory-store.js';
import { MemoryService } from '../src/memory-service.js';

const origin = { domain: 'research', id: 's_previous', runId: 'j_old' } as const;
const current = { domain: 'us-equity', id: 's_new', runId: 'r_new' } as const;
const question = '以后请优先用表格展示现金流。';
function fixture(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'memory-wire-'));
  const db = new MemoryStore(dir);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const hidden = new Set<string>();
  const secrets: string[] = [];
  const service = new MemoryService(
    db,
    (id) => hidden.has(id),
    () => secrets,
  );
  const requests: ModelRequest[] = [];
  const request: RequestModel = Object.assign(
    async (r: ModelRequest) => {
      requests.push(r);
      return { content: 'ok' };
    },
    { maxOutputTokens: 4096, timeoutMs: 90000, maxInputTokens: 32000, maxContextBytes: 96000 },
  );
  const input: ModelRequest = {
    messages: [
      { role: 'system', content: '遵守证据要求' },
      { role: 'user', content: JSON.stringify({ question: '现金流如何？' }) },
    ],
    tools: [],
    continuation: {},
  };
  return { service, request, requests, input, db, hidden, secrets };
}
test('only confirmed memory reaches a different session, separate from system, evidence and durable messages', async (t) => {
  const { service, request, requests, input, db } = fixture(t);
  service.capture(origin, question);
  const pending = db.state().items[0]!;
  assert.equal(pending.status, 'pending');
  await service.wrap(request, current, '现金流')(input);
  assert.equal(requests[0], input);
  db.apply({ action: 'confirm', id: pending.id, revision: pending.revision });
  const wrapped = service.wrap(request, current, '现金流');
  assert.equal(wrapped.maxOutputTokens, 4096);
  assert.equal(wrapped.timeoutMs, 90000);
  assert.equal(wrapped.maxInputTokens, 32000);
  assert.equal(wrapped.maxContextBytes, 96000);
  const before = JSON.stringify(input);
  await wrapped(input);
  const payload = requests[1]!;
  assert.equal(JSON.stringify(input), before);
  assert.equal(payload.continuation, input.continuation);
  assert.equal(payload.tools, input.tools);
  assert.match(payload.messages[0]!.content, /证据/);
  assert.doesNotMatch(payload.messages[0]!.content, /表格/);
  const body = JSON.parse(payload.messages[1]!.content);
  assert.equal(body.question, '现金流如何？');
  assert.deepEqual(body.researchMemory, [{ kind: 'preference', text: pending.text }]);
  assert.doesNotMatch(JSON.stringify(payload), /s_previous|j_old|revision|expiresAt/);
});
test('revocation, blocking, trash, secret rotation and changed revisions take effect on the next model call', async (t) => {
  const { service, request, requests, input, db, hidden, secrets } = fixture(t);
  service.capture(origin, question);
  const pending = db.state().items[0]!;
  db.apply({ action: 'confirm', id: pending.id, revision: pending.revision });
  const send = service.wrap(request, current, '现金流');
  async function check(expected: boolean) {
    await send(input);
    assert.equal(JSON.stringify(requests.at(-1)).includes('表格'), expected);
  }
  await check(true);
  hidden.add(origin.id);
  await check(false);
  hidden.clear();
  db.apply({ action: 'block', ...{ domain: current.domain, id: current.id }, blocked: true });
  await check(false);
  db.apply({ action: 'block', ...{ domain: current.domain, id: current.id }, blocked: false });
  await check(true);
  db.apply({ action: 'settings', enabled: false });
  await check(false);
  db.apply({ action: 'settings', enabled: true });
  await check(true);
  secrets.push('表格展示现金流');
  await check(false);
  secrets.length = 0;
  const item = db.state().items[0]!;
  db.apply({ action: 'edit', id: item.id, revision: item.revision, text: '只用表格展示现金流' });
  await check(false);
  assert.equal(service.recall('现金流').length, 1);
});
test('summaries, isolated evidence readers and tight context budgets omit memory without trimming the task', async (t) => {
  const { service, request, requests, input, db } = fixture(t);
  db.apply({ action: 'create', kind: 'preference', text: question });
  const wrapped = service.wrap(request, current, '现金流');
  await wrapped({ ...input, skipMemory: true });
  await wrapped({ ...input, inputBudget: { maxInputTokens: 300, maxContextBytes: 5000 } });
  await wrapped({ ...input, inputBudget: { maxInputTokens: 5000, maxContextBytes: 300 } });
  const analyze = service.wrap(request, { domain: 'observation', id: 'o_1' }, '现金流');
  for (const role of ['buyer', 'seller', 'skeptic', 'synthesis']) {
    await analyze({
      ...input,
      messages: [input.messages[0]!, { role: 'user', content: JSON.stringify({ role }) }],
    });
  }
  for (const r of requests.slice(0, -1)) assert.doesNotMatch(JSON.stringify(r), /表格/);
  assert.match(JSON.stringify(requests.at(-1)), /表格/);
});

test('chain history remains unchanged and the transport appends memory to the active user turn only', async (t) => {
  const { service, request, requests, input, db } = fixture(t);
  db.apply({ action: 'create', kind: 'preference', text: question });
  const send = service.wrap(request, { domain: 'ethereum', id: 's_research' }, '现金流');
  const messages: ModelRequest['messages'] = [
    input.messages[0]!,
    { role: 'user', content: '历史问题' },
    { role: 'assistant', content: '历史回答' },
    { role: 'user', content: '当前问题' },
  ];
  await send({ ...input, messages });
  assert.deepEqual(requests[0]!.messages.slice(1, 3), messages.slice(1, 3));
  assert.match(requests[0]!.messages[3]!.content, /当前问题[\s\S]*researchMemory/);
});

test('rotated provider credentials remain hidden both in list responses and in later context', (t) => {
  const { db, service, secrets } = fixture(t);
  db.apply({ action: 'create', kind: 'judgment', text: '下季度续约需复核', tags: ['样本公司'] });
  const item = db.state().items[0]!;
  db.apply({ action: 'review', id: item.id, revision: item.revision, outcome: 'uncertain', note: '新增备注' });
  secrets.push('下季度续约', '样本公司', '新增备注');
  assert.doesNotMatch(JSON.stringify(service.state()), /下季度续约|样本公司|新增备注/);
  assert.equal(service.recall('下季度续约').length, 0);
  assert.equal(db.state().items[0]!.text, item.text);
});

test('a domain change revokes the in-flight shortlist and never sends the scope or source to the model', async t => {
  const { db, service, request, requests, input } = fixture(t);
  db.apply({ action: 'create', kind: 'preference', text: '美股研究按风险排序' });
  const send = service.wrap(request, current, '费用');
  await send(input);
  const body = JSON.parse(requests.at(-1)!.messages[1]!.content);
  assert.deepEqual(body.researchMemory, [{ kind: 'preference', text: '美股研究按风险排序' }]);
  await service.wrap(request, origin, '费用')(input);
  assert.equal(requests.at(-1), input);
  const { id, revision } = db.state().items[0]!;
  db.apply({ action: 'edit', id, revision, text: '通用研究按风险排序' });
  await send(input);
  assert.equal(requests.at(-1), input);
  await service.wrap(request, origin, '费用')(input);
  assert.match(JSON.stringify(requests.at(-1)), /按风险排序/);
});

test('preview and dispatch fit complete UTF-8 records, filling remaining slots after oversized candidates', async t => {
  const { db, service, request, requests, input } = fixture(t);
  for (const suffix of ['甲', '乙', '丙', '丁']) {
    db.apply({ action: 'create', kind: 'todo', text: '现金流' + suffix.repeat(460) });
  }
  db.apply({ action: 'create', kind: 'preference', text: '先列风险' });
  const hits = service.recall('现金流', current);
  assert.deepEqual(hits.map(h => h.item.kind), ['todo', 'preference']);
  assert.equal(hits[0]!.item.text.length, 463);
  await service.wrap(request, current, '现金流')(input);
  const { researchMemory } = JSON.parse(requests[0]!.messages[1]!.content);
  assert.deepEqual(researchMemory, hits.map(({ item: { text, kind } }) => ({ kind, text })));
  assert.ok(Buffer.byteLength(JSON.stringify(researchMemory)) <= 2400);
});

test('rotated secrets are excluded before ranking and cannot suppress a safe shared default', t => {
  const { db, service, secrets } = fixture(t);
  db.apply({ action: 'create', kind: 'preference', text: '用中文回答' });
  db.apply({ action: 'create', kind: 'preference', text: '美股研究时重点客户用英文回答' });
  for (const i of [1, 2, 3, 4]) {
    db.apply({ action: 'create', kind: 'todo', text: '核对重点客户现金流' + i });
  }
  assert.equal(service.recall('现金流', current).length, 4);
  secrets.push('重点客户');
  assert.deepEqual(service.recall('现金流', current).map(h => h.item.text), ['用中文回答']);
});

test('repeating a confirmed preference in a new session does not duplicate it or reassign its source', t => {
  const { db, service, hidden } = fixture(t);
  service.capture(origin, question);
  const { id, revision } = db.state().items[0]!;
  db.apply({ action: 'confirm', id, revision });
  const before = db.state();
  service.capture(current, question);
  assert.deepEqual(db.state(), before);
  // Hiding the earlier source should allow a genuinely new suggestion.
  hidden.add(origin.id);
  service.capture({ ...current, id: 's_later' }, question);
  const items = db.state().items;
  assert.equal(items.length, 2);
  assert.equal(items[0]?.status, 'pending');
  assert.equal(items[0]?.source?.id, 's_later');
});

test('preference deduplication respects tags, scope and expiry, and never combines research judgments', t => {
  const { service, db } = fixture(t);
  const text = '我偏好这类研究先看风险';
  service.capture({ ...current, id: 's_original' }, text, { tags: ['NVDA'] });
  const { id, revision } = db.state().items[0]!;
  db.apply({ action: 'confirm', id, revision });
  db.apply({ action: 'create', kind: 'preference', text, tags: ['AAPL'], expiresAt: '2001-03-01' });
  service.capture(current, text, { tags: ['NVDA'] });
  assert.equal(db.state().items.length, 2);
  service.capture(origin, text, { tags: ['NVDA'] });
  service.capture({ ...current, id: 's_apple' }, text, { tags: ['AAPL'] });
  service.capture({ ...current, id: 's_msft' }, text, { tags: ['MSFT'] });
  assert.deepEqual(db.state().items.filter(i => i.status === 'pending').map(i => i.tags[0]).sort(),
    ['AAPL', 'MSFT', 'NVDA']);
  db.apply({ action: 'create', kind: 'judgment', text: '我认为续约有风险' });
  service.capture(current, '我认为续约有风险');
  assert.equal(db.state().items.filter(i => i.kind === 'judgment').length, 2);
});
