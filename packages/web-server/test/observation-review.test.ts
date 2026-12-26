import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DiscoveryStore } from '../src/discovery-store.js';
import { newDiscoveryJob } from '../src/discovery-runtime.js';
import { observationServer } from './observation-support.js';
import { observationCases, offlineObservationModel } from './fixtures/observations.js';

const signal = {
  subject: '团队',
  basis: '同一合同',
  period: '下季度',
  supports: '新增付费',
  weakens: '包年覆盖',
  ifMissing: '继续等待',
};
test('duplicate decision is idempotent, stale edits and wrong observations fail, only confirmed versions persist', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'obs-review-'));
  let store = new DiscoveryStore(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const { id, question } = store.observations.create('同一批用户是否付费？');
  const make = () => {
    const job = newDiscoveryJob('explore', {
      question,
      universeVersion: 0,
      members: [],
      companies: [],
      explore: { mode: 'frame', observationId: id, notes: [], expectedVersion: 0 },
    });
    job.status = 'partial';
    job.gaps = ['成本未披露'];
    job.explore = {
      stage: 'done',
      outcome: 'draft',
      passages: [],
      roles: {},
      brief: {
        decision: 'hypothesis',
        focus: '查账单',
        alternative: '赠额',
        rationale: '先验证收费',
        signal,
        pro: [],
        contra: [],
        gaps: [],
      },
    };
    store.saveJob(job);
    return job.id;
  };
  const draft = {
    jobId: make(),
    decision: 'accept' as const,
    expectedVersion: 0,
    edit: { view: '保留问题', signal, nextCheck: '2099-06-30', horizonMonths: 12 as const },
  };
  const stale = make();
  for (const nextCheck of ['2023-11-15', '2099-02-29', '2028-13-21', 'bad'])
    assert.throws(() => store.observations.decide(id, { ...draft, edit: { ...draft.edit, nextCheck } }));
  assert.throws(() => store.observations.decide(store.observations.create('another').id, draft));
  const v = store.observations.decide(id, draft)!;
  assert.deepEqual(v.gaps, ['成本未披露']);
  assert.equal(v.version, 1);
  assert.deepEqual(store.observations.decide(id, draft), v);
  assert.throws(() => store.observations.decide(id, { ...draft, jobId: stale }), /stale/i);
  assert.throws(
    () => store.observations.decide(id, { ...draft, jobId: stale, expectedVersion: 1 }),
    /stale/i
  );
  assert.throws(
    () => store.observations.decide(id, { ...draft, edit: { ...draft.edit, view: 'changed' } }),
    /already/i
  );
  assert.throws(
    () => store.observations.decide(id, { jobId: draft.jobId, decision: 'reject', expectedVersion: 0 }),
    /already/i
  );
  store.close();
  store = new DiscoveryStore(dir);
  assert.deepEqual(store.observations.versions(id), [v]);
});

test('no new evidence, removing the sole objection, scope change and restated quarter are separate review outcomes', async (t) => {
  const calls: string[] = [];
  const server = await observationServer(t, async (r) => {
    const payload = JSON.parse(r.messages[1]!.content);
    calls.push(payload.role);
    if (payload.role !== 'synthesis') assert.equal(payload.prior, undefined);
    else if (calls.length > 4) assert.equal(payload.prior.view, '按原合同跟踪');
    return offlineObservationModel(r);
  });
  const item = observationCases.find((c) => c.id === 'testing-paid')!,
    restated = observationCases.find((c) => c.id === 'quarter-restated')!;
  const p = await server.create(item.question);
  const run = (notes: typeof item.notes, expectedVersion = 1) =>
    server.run(p, { mode: 'verify', notes, expectedVersion });
  const initial = await run(item.notes, 0);
  const edit = {
    view: '按原合同跟踪',
    signal: initial.explore.brief.signal,
    nextCheck: '2099-08-05',
    horizonMonths: 24,
  };
  const first = { jobId: initial.id, expectedVersion: 0, decision: 'accept', edit };
  const v1 = (await server.send(p + '/decisions', first, 200)).version;
  assert.equal(v1.version, 1);
  await server.send(p + '/run', { mode: 'frame', expectedVersion: 0 }, 409);
  const repeat = await run([...item.notes].reverse());
  assert.equal(repeat.explore.outcome, 'unchanged');
  const missing = await run([item.notes[1]!]);
  assert.equal(missing.explore.outcome, 'insufficient');
  assert.equal(missing.explore.change, 'missing');
  assert.equal(calls.length, 4);
  await server.send(p + '/decisions', { ...first, jobId: missing.id, expectedVersion: 1 }, 400);
  const scope = await run([{ title: '最新变动', text: '客户付费统计口径变更，新增客户不可比。' }]);
  assert.equal(scope.explore.change, 'not-comparable');
  const revision = await run(restated.notes);
  assert.equal(revision.explore.change, 'restated');
  const confirm = {
    ...first,
    jobId: revision.id,
    expectedVersion: 1,
    edit: { ...edit, view: '先查重新结算的合同' },
  };
  const [a, b] = await Promise.all([
    server.send(p + '/decisions', confirm, 200),
    server.send(p + '/decisions', confirm, 200),
  ]);
  assert.deepEqual(a, b);
  await server.send(p + '/decisions', { ...confirm, jobId: scope.id }, 409);
  assert.deepEqual((await server.send(p + '/decisions', first, 200)).version, v1);
  await server.restart();
  const { versions, decisions } = await server.get(p);
  assert.deepEqual(versions, [v1, a.version]);
  assert.equal(decisions.length, 2);
  assert.equal(calls.length, 12);
  assert.ok(v1.gaps.every((gap: string) => a.version.gaps.includes(gap)));
});

test('omitting a complete sentence is missing evidence, while edits and additions still trigger review', async (t) => {
  let calls = 0;
  const server = await observationServer(t, (r) => {
    calls++;
    return offlineObservationModel(r);
  });
  const p = await server.create('测试服务商收到额外付款了吗？');
  const paid = '本季同一团队为额外测试分钟实际付费。';
  const refund = '该费用已全额退款。';
  const run = (text: string, expectedVersion = 1) =>
    server.run(p, { mode: 'verify', notes: [{ title: '客户结算', text }], expectedVersion });
  const first = await run(paid + refund, 0);
  await server.send(
    p + '/decisions',
    {
      jobId: first.id,
      expectedVersion: 0,
      decision: 'accept',
      edit: { view: '继续核对退款情况', signal, nextCheck: '2099-06-30', horizonMonths: 12 },
    },
    200
  );
  for (const text of [paid, refund]) {
    const reduced = await run(text);
    assert.equal(reduced.explore.outcome, 'insufficient');
    assert.equal(reduced.explore.change, 'missing');
    assert.equal(reduced.counts.modelRequests, 0);
    assert.equal(reduced.explore.brief, undefined);
  }
  const reflow = await run(paid + '\n' + refund);
  assert.equal(reflow.explore.outcome, 'unchanged');
  assert.equal(calls, 4);
  for (const [text, change] of [
    [paid.replace('实际付费', '未实际付费'), 'new'],
    [paid.replace('。', '，仅限试点。'), 'new'],
    [paid + '次季团队续约。', 'new'],
    [paid + '本季重列了实收费用。', 'restated'],
  ] as const) {
    const revised = await run(text);
    assert.equal(revised.explore.change, change);
    assert.equal(revised.counts.modelRequests, 4);
  }
  assert.equal(calls, 20);
});

test('reordering or removing a full source cannot promote previously unseen lines into new evidence', async (t) => {
  let calls = 0;
  const server = await observationServer(t, (r) => {
    calls++;
    return offlineObservationModel(r);
  });
  const p = await server.create('哪些客户新增付费？');
  const [a, b] = ['甲', '乙'].map((title) => ({
    title,
    text: Array.from({ length: 16 }, (_, i) => title + '客户付费' + i).join('\n'),
  }));
  const run = (notes: unknown[], expectedVersion = 1) =>
    server.run(p, { mode: 'verify', notes, expectedVersion });
  const first = await run([a, b], 0);
  assert.equal(first.counts.modelRequests, 4);
  await server.send(
    p + '/decisions',
    {
      jobId: first.id,
      expectedVersion: 0,
      decision: 'accept',
      edit: {
        view: '继续核对',
        signal: first.explore.brief.signal,
        horizonMonths: 12,
        nextCheck: '2099-06-30',
      },
    },
    200
  );
  for (const notes of [[a], [b], [b, a]]) {
    const current = await run(notes);
    assert.equal(current.counts.modelRequests, 0);
    assert.equal(current.explore.outcome, notes.length === 2 ? 'unchanged' : 'insufficient');
  }
  assert.equal(calls, 4);
});

const paymentLines = Array.from({ length: 12 }, (_, i) => '客户' + i + '支付测试费用。').join('\n');
for (const example of [
  {
    id: 'omitted objection frees a slot in a capped note',
    before: '本季测试服务全部免费，未实际付费。\n' + paymentLines,
    after: paymentLines,
    outcome: 'insufficient',
    calls: 0,
  },
  {
    id: 'swapped customer payment attribution changes the evidence',
    before: '甲客户。已付费。乙客户。未付费。',
    after: '甲客户。未付费。乙客户。已付费。',
    outcome: 'draft',
    calls: 4,
  },
]) {
  test(example.id, async (t) => {
    const server = await observationServer(t, offlineObservationModel);
    const p = await server.create('客户支付的测试费用');
    const run = (text: string, expectedVersion: number) =>
      server.run(p, { mode: 'verify', notes: [{ title: '结算', text }], expectedVersion });
    const first = await run(example.before, 0);
    await server.send(
      p + '/decisions',
      {
        jobId: first.id,
        expectedVersion: 0,
        decision: 'accept',
        edit: { view: '核对已付款客户', signal, nextCheck: '2099-06-30', horizonMonths: 12 },
      },
      200
    );
    const review = await run(example.after, 1);
    assert.equal(review.counts.modelRequests, example.calls);
    assert.equal(review.explore.outcome, example.outcome);
  });
}
