import assert from 'node:assert/strict';
import test from 'node:test';
import type { Comparison } from '../../equity-data/src/observation-types.js';
import { newDiscoveryJob } from '../src/discovery-runtime.js';
import { DiscoveryStore } from '../src/discovery-store.js';
import { frame, observationServer } from './observation-support.js';

test('local history filters apply before paging and only use current, recorded evidence', async (t) => {
  const conflicts: string[] = [];
  let unresolved = '', draft = '', rejected = '', superseded = '';
  const s = await observationServer(t, undefined, async (dir) => {
    const store = new DiscoveryStore(dir);
    try {
      const records = store.observations;
      function seed(question: string, review?: Comparison, reject = false) {
        const { id } = records.create(question);
        const root = { question, universeVersion: 0, members: [], companies: [] };
        const job = newDiscoveryJob('explore', {
          ...root,
          explore: { mode: 'frame', expectedVersion: 0, observationId: id, notes: [] },
        });
        job.status = 'completed';
        job.explore = {
          stage: 'done', outcome: 'draft', passages: [], roles: {},
          brief: { ...frame, decision: 'hypothesis', pro: [], contra: [], gaps: [] },
        };
        store.saveJob(job);
        if (reject) records.decide(id, { jobId: job.id, decision: 'reject', expectedVersion: 0 });
        if (review) {
          records.decide(id, {
            jobId: job.id, decision: 'accept', expectedVersion: 0,
            edit: { view: '原判断', signal: frame.signal, nextCheck: '2099-01-01', horizonMonths: 12 },
          });
          function compare(comparison: Comparison) {
            const next = newDiscoveryJob('explore', {
              ...root,
              explore: {
                mode: 'verify', observationId: id, expectedVersion: 1, priorJobId: job.id,
                notes: [{ title: '客户', text: '私有材料正文' }],
              },
            });
            next.status = 'completed';
            next.explore = { ...job.explore!, comparison };
            store.saveJob(next);
            records.decide(id, { jobId: next.id, decision: 'reject', expectedVersion: 1 });
          }
          compare(review);
          if (question === '复核后已能比较') compare({ direction: 'flat', reason: '持平' });
        }
        return id;
      }
      const legacy: Comparison = {
        direction: 'insufficient', reason: '无法比较',
        conflict: { passageId: 'p_1', quote: '私有材料正文' },
      };
      const blocked = { direction: 'insufficient', reason: '需核实原始记录', conflictPeriod: 'previous' } as const;
      for (let n = 0; n < 21; n++) {
        conflicts.unshift(seed('冲突 ' + n, n % 2 ? blocked : legacy));
        records.create('仅保存 ' + n);
      }
      unresolved = seed('范围不一致', { direction: 'not-comparable', reason: '口径变化' });
      superseded = seed('复核后已能比较', legacy);
      draft = seed('待确认的拆解');
      rejected = seed('已拒绝的拆解', undefined, true);
      for (let n = 0; n < 21; n++) records.create('新观察 ' + n);
    } finally {
      store.close();
    }
  });
  const ids = (page: { items: { id: string }[] }) => page.items.map((item) => item.id);
  const page = await s.get('/observations?filter=conflict');
  assert.deepEqual(ids(page), conflicts.slice(0, 20));
  assert.doesNotMatch(JSON.stringify(page), /私有材料正文/);
  assert.ok(page.next);
  const last = await s.get('/observations?filter=conflict&before=' + page.next);
  assert.deepEqual(ids(last), conflicts.slice(20));
  assert.equal(last.next, undefined);
  const pending = ids(await s.get('/observations?filter=pending'));
  assert.deepEqual(pending.slice(0, 3), [draft, unresolved, conflicts[0]]);
  assert.ok(!pending.includes(superseded) && !pending.includes(rejected));
  assert.deepEqual((await s.get('/observations?filter=due')).items, []);
  await s.get('/observations?filter=arbitrary', 400);
});
