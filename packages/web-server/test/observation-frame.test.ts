import test from 'node:test';
import assert from 'node:assert/strict';
import { frame, observationServer } from './observation-support.js';
import { newDiscoveryJob } from '../src/discovery-runtime.js';
import { runObservation } from '../src/observation-runtime.js';
const input = { mode: 'frame', expectedVersion: 0 };
test('a bare observation cannot establish exclusive causation or actual revenue', async () => {
  for (const rationale of [
    '回复变快但人手未减，说明节省的时间只转成了复核需求。编制是唯一的硬凭据。',
    '回复提速表明系统未替代人力只是加速响应。回复越快调用越多，供应商收入直接增长。',
  ]) {
    const job = newDiscoveryJob('explore', {
      question: '工单回复更快还在招人，谁受益？', members: [], companies: [], universeVersion: 0,
      explore: { ...input, mode: 'frame', observationId: 'obs_frame', notes: [] },
    });
    const deny = async () => { throw Error('no data calls'); };
    await runObservation({ job, save: () => {}, secrets: [], documents: async () => [],
      reader: { search: deny, read: deny }, signal: new AbortController().signal,
      request: async () => ({ content: JSON.stringify({ ...frame, rationale, gaps: '需要用量清单。' }) }),
    });
    assert.equal(job.explore?.brief?.decision, 'hypothesis');
    assert.doesNotMatch(job.explore.brief.rationale, /唯一|只转成|直接增长/);
    assert.match(job.explore.brief.rationale, /核对|待验证|假设/);
    assert.deepEqual(job.explore.brief.signal, frame.signal);
    assert.deepEqual(job.explore.brief.gaps, ['需要用量清单。']);
    assert.equal(job.counts.modelRequests, 1);
  }
});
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
