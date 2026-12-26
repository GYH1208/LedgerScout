import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DiscoveryStore } from '../src/discovery-store.js';
import { newDiscoveryJob } from '../src/discovery-runtime.js';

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
