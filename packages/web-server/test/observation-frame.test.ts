import test from 'node:test';
import assert from 'node:assert/strict';
import { frame, observationServer } from './observation-support.js';
const input = { mode: 'frame', expectedVersion: 0 };
test('one frame with zero data calls, no companies and no fake facts', async (t) => {
  let models = 0;
  const s = await observationServer(t, async ({ messages }) => {
    models++;
    assert.deepEqual(JSON.parse(messages[1]!.content), { role: 'frame', question: '最近的变化' });
    return {
      content: JSON.stringify(frame),
      usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 },
    };
  });
  const p = await s.create('最近的变化');
  for (const extra of [
    { symbols: ['MSFT'] },
    { web: { provider: 'wiki', query: '搜索' } },
    { notes: [{ title: 'a', text: 'b' }] },
    { question: '其他问题' },
  ])
    await s.send(p + '/run', { ...input, ...extra }, 400);
  const job = await s.run(p, input);
  assert.deepEqual([models, job.counts.dataHttpRequests, job.symbols.length], [1, 0, 0]);
  assert.equal(job.status, 'completed');
  assert.deepEqual(job.explore.brief, { ...frame, decision: 'hypothesis', pro: [], contra: [] });
  assert.equal(job.tokenUsage.totalTokens, 110);
  assert.equal(job.input, undefined);
  assert.equal(job.explore.passages, undefined);
  await s.send('/scan', { symbols: ['MSFT'] }, 422);
  await s.restart();
  assert.equal((await s.get(p)).jobs[0].explore.brief.decision, 'hypothesis');
  assert.equal(models, 1);
});
test('no model configuration preserves the original and lists history after restart', async (t) => {
  const s = await observationServer(t);
  const p = await s.create('先记录');
  await s.send(p + '/run', input, 503);
  await s.restart();
  assert.equal((await s.get('/observations')).items[0].question, '先记录');
  assert.deepEqual((await s.get(p)).jobs, []);
});
test('invalid output is never confirmable and a restart permits only one explicit recovery', async (t) => {
  let attempts = 0;
  const s = await observationServer(t, async () => ({
    content: JSON.stringify(++attempts === 1 ? { ...frame, facts: ['invented'] } : frame),
  }));
  const p = await s.create(),
    bad = await s.run(p, input);
  assert.equal(bad.status, 'failed');
  await s.send(p + '/decisions', { jobId: bad.id, decision: 'reject', expectedVersion: 0 }, 400);
  await s.restart();
  assert.equal(attempts, 1);
  const { jobId } = await s.send('/resume', { jobId: bad.id });
  for (let i = 0; i < 100 && (await s.get('/state')).busy; i++) await new Promise((r) => setTimeout(r, 10));
  await s.send('/resume', { jobId: bad.id }, 409);
  const child = (await s.get(p)).jobs[0];
  assert.equal(child.id, jobId);
  assert.equal(child.status, 'completed');
  assert.equal(child.counts.modelRequests, 2);
});
