import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runResearch } from '@ledgerscout/agent-runtime';
import { textModel } from '../../agent-runtime/test/research-model.js';
import { createWebServer } from '../src/server.js';
import { cfg, done, offlineRun, post, question } from './support.js';

const tasks = [
  { name: 'observation', path: '/api/equity/discovery/observations/:id/run', input: { mode: 'frame', expectedVersion: 0 } },
  { name: 'discovery', path: '/api/equity/discovery/refresh', input: { symbols: ['MSFT'] } },
  { name: 'equity', path: '/api/equity/refresh', input: { kind: 'market' } },
  { name: 'research', path: '/api/runs', input: {
    kind: 'research', question: '比较报价', texts: [{ title: '报价', text: '甲10元，乙20元。' }],
  } },
  { name: 'ethereum', path: '/api/runs', input: { question } },
];

for (const task of tasks) test(`${task.name} blocks competing tasks across workspaces until cancelled`, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ledger-concurrency-'));
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const server = createWebServer({
    config: () => cfg(dir),
    run: offlineRun({ onModel: () => gate }),
    runResearch: opts => runResearch({ ...opts, request: async r => { await gate; return textModel(r); } }),
    equity: {
      config: () => ({
        outputDirectory: dir, fmpKey: 'offline-company', twelveDataKey: 'offline-market',
        secUserAgent: 'offline test@example.invalid', timeoutMs: 5000, maxRetries: 0, dailyLimit: 200,
      }),
      request: async () => { await gate; throw Error('offline'); },
      fetch: async () => { await gate; throw Error('offline'); },
    },
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    assert.equal(await server.ready, true);
    const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
    const busy = async () => Promise.all(['/api/state', '/api/equity/state', '/api/equity/discovery/state']
      .map(async path => {
        const response = await fetch(base + path);
        assert.equal(response.status, 200);
        return (await response.json() as { busy: boolean }).busy;
      }));
    const observation = await post(base, '/api/equity/discovery/observations', { question: '最近谁在付费？' });
    const { id } = await observation.json() as { id: string };
    const accepted = await post(base, task.path.replace(':id', id), task.input);
    assert.equal(accepted.status, 202);
    const { jobId } = await accepted.json() as { jobId: string };
    const observed = await busy();
    for (const other of tasks) {
      if (other === task) continue;
      const blocked = await post(base, other.path.replace(':id', id), other.input);
      assert.equal(blocked.status, 409, `${task.name} must block ${other.name}`);
    }
    assert.deepEqual(observed, [true, true, true]);
    const cancel = task.name === 'observation' ? '/api/equity/discovery/cancel' : task.path === '/api/runs' ? `/api/runs/${jobId}/cancel` : task.path.replace('/refresh', '/cancel');
    const response = await post(base, cancel, task.path === '/api/runs' ? {} : { jobId });
    assert.deepEqual(await response.json(), { requested: true });
    release();
    await done(base);
    assert.deepEqual(await busy(), [false, false, false]);
    assert.equal((await post(base, '/api/runs', { kind: 'research', question: '新任务' })).status, 202);
    await done(base);
  } finally {
    release();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await server.shutdown;
    await rm(dir, { recursive: true, force: true });
  }
});
