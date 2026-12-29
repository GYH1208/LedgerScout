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
