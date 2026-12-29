import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { newDiscoveryJob } from '../src/discovery-runtime.js';
import { DiscoveryStore } from '../src/discovery-store.js';
import { offlineObservationModel } from './fixtures/observations.js';
import { frame, observationServer } from './observation-support.js';

const edit = {
  view: '继续核查结算',
  signal: frame.signal,
  nextCheck: '2099-01-02',
  horizonMonths: 12,
};

test('local checks reschedule the latest version at Beijing midnight and keep the original decision', async (t) => {
  let now = Date.parse('2099-01-01T15:59:59Z');
  t.mock.method(Date, 'now', () => now);
  const gaps = ['客户账单', '费用减免', '续约价格'];
  let id = '',
    jobId = '';
  // Seed a v2 library, then use it without model credentials.
  const s = await observationServer(t, undefined, async (dir) => {
    const store = new DiscoveryStore(dir);
    try {
      const observation = store.observations.create('谁支付了费用？');
      id = observation.id;
      const job = newDiscoveryJob('explore', {
        question: observation.question,
        companies: [],
        members: [],
        universeVersion: 0,
        explore: { mode: 'frame', expectedVersion: 0, observationId: id, notes: [] },
      });
      jobId = job.id;
      job.status = 'completed';
      job.explore = {
        outcome: 'draft',
        stage: 'done',
        passages: [],
        roles: {},
        brief: { ...frame, decision: 'hypothesis', pro: [], contra: [], gaps },
      };
      store.saveJob(job);
      store.observations.decide(id, { jobId, decision: 'accept', expectedVersion: 0, edit });
    } finally {
      store.close();
    }
    const db = new DatabaseSync(join(dir, 'discovery.sqlite'));
    db.exec('DROP TABLE IF EXISTS observation_checks');
    db.close();
  });
  const path = '/observations/' + id;
  const initial = await s.get(path);
  assert.deepEqual(initial.checks, []);
  assert.equal((await s.get('/observations')).due.length, 0);
  assert.deepEqual((await s.get('/observations?filter=due')).items, []);
  assert.equal((await s.get('/observations?filter=pending')).items[0].id, id);
  now += 1000;
  assert.equal((await s.get('/observations')).due[0].id, id);
  const first = { expectedVersion: 1, nextCheck: '2099-01-03', resolvedGaps: [gaps[0]] };
  const unsaved = await s.create();
  await s.send(unsaved + '/checks', { expectedVersion: 0, nextCheck: first.nextCheck }, 400);
  for (const expectedVersion of [0, 2]) await s.send(path + '/checks', { ...first, expectedVersion }, 409);
  for (const invalid of [
    { expectedVersion: '1' },
    { nextCheck: '2099-01-02' },
    { nextCheck: '2099-02-29' },
    { nextCheck: '2099-01-05T01:00:00Z' },
    { resolvedGaps: ['未知问题'] },
    { resolvedGaps: 1 },
    { resolvedGaps: [gaps[0], gaps[0]] },
    { checkedAt: '2099-01-03' },
    { view: '篡改判断' },
  ])
    await s.send(path + '/checks', { ...first, ...invalid }, 400);
  const one = await s.send(path + '/checks', first, 200);
  assert.deepEqual(one.check, {
    version: 1,
    checkedAt: new Date(now).toISOString(),
    nextCheck: first.nextCheck,
    resolvedGaps: [gaps[0]],
  });
  assert.deepEqual(await s.send(path + '/checks', first, 200), one);
  const second = { expectedVersion: 1, nextCheck: '2099-01-04', resolvedGaps: [gaps[1]] };
  await s.send(path + '/checks', { ...second, resolvedGaps: [gaps[0]] }, 400);
  const two = await s.send(path + '/checks', second, 200);
  const page = await s.get('/observations');
  assert.deepEqual(page.due, []);
  assert.deepEqual((await s.get('/observations?filter=due')).items, []);
  assert.deepEqual(page.items[1].latest, {
    ...initial.versions[0],
    nextCheck: second.nextCheck,
    gaps: [gaps[2]],
  });
  for (let i = 0; i < 21; i++) await s.create('其他观察' + i);
  await s.restart();
  now += 86400000;
  assert.deepEqual((await s.get('/observations')).due, []);
  now += 86400000;
  assert.deepEqual((await s.get('/observations')).due[0].latest, page.items[1].latest);
  assert.deepEqual((await s.get('/observations?filter=due')).items, [page.items[1]]);
  assert.deepEqual((await s.get('/observations?filter=pending')).items, [page.items[1]]);
  const three = await s.send(path + '/checks', { expectedVersion: 1, nextCheck: '2099-03-01' }, 200);
  assert.deepEqual(three.check.resolvedGaps, []);
  assert.deepEqual((await s.get('/observations')).due, []);
  const repeated = await s.send(
    path + '/decisions',
    { jobId, decision: 'accept', expectedVersion: 0, edit },
    200
  );
  assert.deepEqual(repeated.version, initial.versions[0]);
  assert.deepEqual(await s.get(path), { ...initial, checks: [one.check, two.check, three.check] });
  await s.send(path + '/checks', { expectedVersion: 1, nextCheck: '2099-03-02', resolvedGaps: [gaps[2]] }, 200);
  assert.deepEqual((await s.get('/observations?filter=pending')).items, []);
});

test('checks filter inherited gaps from both new reviews and drafts created before a check', async (t) => {
  const oldGap = '需要早期对账单。';
  let calls = 0;
  const s = await observationServer(t, async (request) => {
    const reply = await offlineObservationModel(request);
    if (++calls !== 4) return reply;
    const brief = JSON.parse(reply.content);
    brief.gaps.push(oldGap);
    return { content: JSON.stringify(brief) };
  });
  const path = await s.create('谁为测试实际付费？');
  const run = (expectedVersion: number, period: string) =>
    s.run(path, {
      mode: 'verify',
      expectedVersion,
      notes: [{ title: '客户', text: period + '团队为额外测试实际付费。' }],
    });
  const accept = async (job: any) =>
    (
      await s.send(
        path + '/decisions',
        {
          jobId: job.id,
          expectedVersion: job.expectedVersion,
          decision: 'accept',
          edit,
        },
        200
      )
    ).version;
  const original = await accept(await run(0, '早期'));
  const pending = await run(1, '本季');
  assert.ok(pending.explore.brief.gaps.includes(oldGap));
  await s.send(
    path + '/checks',
    {
      expectedVersion: 1,
      nextCheck: '2099-05-01',
      resolvedGaps: [oldGap, '需核查续约价格。'],
    },
    200
  );
  assert.equal(calls, 8);
  const later = await run(1, '下季');
  assert.ok(!later.explore.brief.gaps.includes(oldGap));
  const accepted = await accept(pending);
  assert.ok(!accepted.gaps.includes(oldGap));
  assert.ok(!accepted.gaps.includes('需核查续约价格。'));
  assert.ok(accepted.gaps.length);
  assert.deepEqual((await s.get('/observations')).items[0].latest, accepted);
  assert.deepEqual((await s.get(path)).versions, [original, accepted]);
  await s.send(path + '/checks', { expectedVersion: 1, nextCheck: '2099-05-01' }, 409);
  assert.equal(calls, 12);
});
