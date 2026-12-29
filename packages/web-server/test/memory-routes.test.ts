import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { done, headers, post, start } from './support.js';
import type { MemoryState, MemoryHit } from '../src/memory-store.js';

async function fixture(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'memory-http-'));
  const api = await start(dir);
  t.after(async () => {
    await api.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const url = api.base + '/api/memory';
  const change = (body: unknown) => post(api.base, '/api/memory', body);
  const state = async () => (await (await fetch(url)).json()) as MemoryState;
  const preview = async () =>
    ((await (await post(api.base, '/api/memory/recall', { q: 'FCF' })).json()) as { matches: MemoryHit[] })
      .matches;
  return { base: api.base, url, change, state, preview };
}

test('memory API enforces the local client boundary, input checks and optimistic revisions', async (t) => {
  const { base, url, change, state, preview } = await fixture(t);
  const res = await fetch(url);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal((await state()).items.length, 0);
  assert.equal((await fetch(url, { method: 'POST', body: '{}' })).status, 403);
  assert.equal((await fetch(url, { headers: { ...headers, origin: 'https://example.com' } })).status, 403);
  const recall = (body: unknown) => post(base, '/api/memory/recall', body);
  for (const body of [
    { domain: 'foreign' },
    { id: '../file' },
    { q: '字'.repeat(4001) },
    { q: null },
    { q: [] },
    { tag: 'test' },
  ]) {
    assert.equal((await recall(body)).status, 400);
  }
  assert.equal((await recall({ q: '字'.repeat(4000), domain: 'research', id: 's_ok' })).status, 200);
  assert.equal((await fetch(url + '/recall')).status, 405);
  assert.equal((await change({ action: 'create', kind: 'fact', text: 'offline-model-secret' })).status, 400);
  assert.equal(
    (await change({ action: 'create', kind: 'preference', text: '优先比较自由现金流' })).status,
    200,
  );
  const first = (await state()).items[0]!;
  assert.equal((await preview())[0]?.item.id, first.id);
  const pin = { action: 'pin', id: first.id, revision: first.revision, pinned: true };
  assert.equal((await change(pin)).status, 200);
  assert.equal((await change(pin)).status, 409);
  assert.equal((await change({ action: 'delete', id: first.id, revision: first.revision + 1 })).status, 200);
  assert.equal((await change(pin)).status, 404);
  assert.deepEqual(await preview(), []);
});

test('new questions create suggestions only, and trashed sources are excluded until restored', async (t) => {
  const { base, change, state, preview } = await fixture(t);
  const accepted = await post(base, '/api/runs', {
    kind: 'ethereum',
    question: '以后请优先用表格展示现金流。',
  });
  assert.equal(accepted.status, 202);
  const { sessionId } = (await accepted.json()) as { sessionId: string };
  await done(base);
  const pending = (await state()).items[0]!;
  assert.equal(pending.source?.id, sessionId);
  assert.equal(pending.kind, 'preference');
  assert.equal(pending.status, 'pending');
  assert.deepEqual(await preview(), []);
  assert.equal((await change({ action: 'confirm', id: pending.id, revision: pending.revision })).status, 200);
  assert.equal((await preview()).length, 1);
  for (const action of ['trash', 'restore']) {
    assert.equal((await post(base, '/api/sessions/' + sessionId, { action })).status, 200);
    assert.equal((await preview()).length, action === 'trash' ? 0 : 1);
  }
});
