import assert from 'node:assert/strict';
import test from 'node:test';
import { newDiscoveryJob } from '../src/discovery-runtime.js';
import { DiscoveryStore } from '../src/discovery-store.js';
import { offlineObservationModel } from './fixtures/observations.js';
import { frame, observationServer } from './observation-support.js';

const notes = [{ title: '客户账单', text: '上季团队为测试分钟实际付费。另有采购记录。' }];
const verify = { mode: 'verify', expectedVersion: 0, notes };
const edit = { view: '跟踪实际支出', signal: frame.signal, nextCheck: '2099-01-01', horizonMonths: 12 };

test('exact pending and rejected note drafts are reused after restart unless the user requests a rerun', async (t) => {
  let calls = 0;
  const s = await observationServer(t, (request) => {
    calls++;
    return offlineObservationModel(request);
  });
  const path = await s.create('测试服务是否有新增支出？');
  const draft = await s.run(path, verify);
  const reused = { jobId: draft.id, reused: true };
  assert.deepEqual(await s.send(path + '/run', verify), reused);
  assert.equal(draft.strategy, 'roles');
  await s.send(path + '/decisions', { jobId: draft.id, expectedVersion: 0, decision: 'reject' }, 200);
  await s.restart();
  assert.deepEqual(await s.send(path + '/run', { ...verify, strategy: 'roles' }), reused);
  const detail = await s.get(path);
  assert.equal(detail.observation.version, 0);
  assert.equal(detail.jobs.length, 1);
  assert.equal(detail.decisions[0].decision, 'reject');
  assert.equal(calls, 4);
  for (const extra of [{ rerun: 'true' }, { strategy: 'bogus' }, { baseline: {} }])
    await s.send(path + '/run', { ...verify, ...extra }, 400);
  const rerun = await s.run(path, { ...verify, rerun: true });
  assert.notEqual(rerun.id, draft.id);
  assert.deepEqual(await s.send(path + '/run', verify), { jobId: rerun.id, reused: true });
  assert.equal(calls, 8);
  const other = await s.create('测试服务是否有新增支出？');
  const separate = await s.run(other, verify);
  assert.notEqual(separate.id, rerun.id);
  assert.equal(calls, 12);
  const renamed = await s.run(path, { ...verify, notes: [{ ...notes[0], title: '另一客户账单' }] });
  assert.notEqual(renamed.id, rerun.id);
  assert.equal(calls, 16);
  const single = await s.run(path, { ...verify, strategy: 'single' });
  assert.equal(single.strategy, 'single');
  assert.notEqual(single.id, rerun.id);
  assert.deepEqual(await s.send(path + '/run', { ...verify, strategy: 'single' }), {
    jobId: single.id,
    reused: true,
  });
  assert.deepEqual(await s.send(path + '/run', verify), { jobId: rerun.id, reused: true });
  assert.equal(calls, 17);
  await s.send(path + '/decisions', { jobId: rerun.id, expectedVersion: 0, decision: 'accept', edit }, 200);
  const repeat = await s.run(path, { ...verify, expectedVersion: 1 });
  assert.notEqual(repeat.id, rerun.id);
  assert.equal(repeat.explore.outcome, 'unchanged');
  assert.equal(calls, 17);
});

test('only an explicit exact citation from the last confirmed job can be used as baseline or match reuse', async (t) => {
  let calls = 0;
  const s = await observationServer(t, (request) => {
    calls++;
    return offlineObservationModel(request);
  });
  const path = await s.create('测试服务是否有新增支出？');
  const initial = await s.run(path, verify);
  const { passageId, quote } = initial.explore.roles.business.findings[0].refs[0];
  const baseline = { passageId, quote };
  await s.send(path + '/run', { ...verify, baseline }, 400);
  await s.send(path + '/decisions', { jobId: initial.id, decision: 'accept', expectedVersion: 0, edit }, 200);
  const review = {
    mode: 'verify',
    expectedVersion: 1,
    notes: [{ title: '客户账单', text: '本季团队为测试分钟实际付费。' }],
  };
  for (const invalid of [
    { ...baseline, quote: '上季团队为测试分钟实际付费。' },
    { ...baseline, quote: '伪造' },
    { ...baseline, passageId: 'p_99' },
    { ...baseline, offset: 0 },
  ])
    await s.send(path + '/run', { ...review, baseline: invalid }, 400);
  assert.equal(calls, 4);
  const unselected = await s.run(path, review);
  const selected = await s.run(path, { ...review, baseline });
  assert.notEqual(unselected.id, selected.id);
  assert.equal(selected.explore.outcome, 'draft');
  for (const job of [selected, await s.get('/jobs/' + selected.id)]) {
    const { previous, current } = job.explore.comparison;
    for (const [id, ref] of [
      [initial.id, previous],
      [selected.id, current],
    ]) {
      const passage = await s.get(path + '/jobs/' + id + '/passages/' + ref.passageId);
      assert.equal(passage.text.slice(ref.offset, ref.offset + ref.quote.length), ref.quote);
    }
  }
  assert.deepEqual(await s.send(path + '/run', { ...review, baseline }), {
    jobId: selected.id,
    reused: true,
  });
  assert.deepEqual(await s.send(path + '/run', review), { jobId: unselected.id, reused: true });
  assert.equal(calls, 12);
  await s.send(
    path + '/decisions',
    { jobId: selected.id, decision: 'accept', expectedVersion: 1, edit },
    200
  );
  await s.send(path + '/run', { ...review, expectedVersion: 2, baseline }, 400);
  assert.equal(calls, 12);
});

test('each calculation quote opens at its own exact offset in the cited passage', async (t) => {
  const money = '本季 AI 视频产品新增实收 120 万元，对应新增推理费用 95 万元、新增人工审核费用 40 万元。';
  const scope = '新增实收无退款，以上三项覆盖相同一批客户。';
  const s = await observationServer(t, async (request) => {
    const result = JSON.parse((await offlineObservationModel(request)).content);
    result.decision = 'investigate';
    result.pro = [1, 2].map((sentence) => ({
      attribution: 'customer',
      inference: '核对结算与成本。',
      refs: [{ passageId: 'p_1', sentence }],
    }));
    return { content: JSON.stringify(result) };
  });
  const path = await s.create('视频产品实收和成本如何？');
  const job = await s.run(path, {
    mode: 'verify',
    strategy: 'single',
    expectedVersion: 0,
    notes: [{ title: '账单', text: money + scope }],
  });
  const { refs } = job.explore.brief.calculation;
  assert.deepEqual(
    refs.map((r: any) => r.offset),
    [0, money.length]
  );
  for (const ref of refs) {
    const passage = await s.get(path + '/jobs/' + job.id + '/passages/' + ref.passageId);
    assert.equal(passage.text.slice(ref.offset, ref.offset + ref.quote.length), ref.quote);
  }
});

test('a historical clipped quote remains readable but cannot be selected for a new review', async (t) => {
  const baseline = { passageId: 'p_1', quote: '月度费用为 20 美元' };
  const note = { title: '账单', text: '账单显示月度费用为 20 美元/人。' };
  let path = '',
    jobId = '';
  const s = await observationServer(t, undefined, async (dir) => {
    const store = new DiscoveryStore(dir);
    try {
      const { id, question } = store.observations.create('月度费用是否上升？');
      path = '/observations/' + id;
      const input = {
        question,
        companies: [],
        members: [],
        universeVersion: 0,
        explore: { mode: 'verify' as const, expectedVersion: 0, observationId: id, notes: [note] },
      };
      const job = newDiscoveryJob('explore', input);
      jobId = job.id;
      job.status = 'completed';
      job.explore = {
        outcome: 'draft',
        stage: 'done',
        passages: [
          {
            ...note,
            id: 'p_1',
            sourceId: 'note_1',
            kind: 'note',
            hash: 'fixture',
            start: 0,
            fetchedAt: job.createdAt,
          },
        ],
        roles: {
          business: {
            role: 'business',
            hypothesis: '',
            gaps: [],
            findings: [
              { id: 'business:0', attribution: 'customer', inference: '复核支出', refs: [baseline] },
            ],
          },
        },
        brief: { ...frame, decision: 'investigate', pro: ['business:0'], contra: [] },
      };
      store.saveJob(job);
      store.observations.decide(id, { jobId, decision: 'accept', expectedVersion: 0, edit });
      const review = newDiscoveryJob('explore', {
        ...input,
        explore: { ...input.explore, expectedVersion: 1, priorJobId: jobId, baseline },
      });
      assert.throws(() => store.saveJob(review), /INVALID_REFERENCE/);
      assert.equal(store.job(review.id), undefined);
    } finally {
      store.close();
    }
  });
  assert.equal((await s.get(path)).jobs[0].explore.roles.business.findings[0].refs[0].offset, 4);
  assert.equal((await s.get(path + '/jobs/' + jobId + '/passages/p_1')).text, note.text);
  await s.send(path + '/run', { ...verify, expectedVersion: 1, baseline }, 400);
  assert.equal((await s.get(path)).jobs.length, 1);
});
