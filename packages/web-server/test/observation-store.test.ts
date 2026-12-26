import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DiscoveryStore } from '../src/discovery-store.js';
import { newDiscoveryJob } from '../src/discovery-runtime.js';
import { parseExplore } from '../../equity-data/src/observation-types.js';

function directory(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'observation-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
test('empty library, no invented securities, full history past 20 jobs and immutable identity', (t) => {
  const dir = directory(t);
  let store = new DiscoveryStore(dir);
  try {
    const item = store.observations.create('一个人能同时指挥多个 AI');
    assert.equal(item.version, 0);
    for (const q of ['', '  ', 'x'.repeat(4001)]) assert.throws(() => store.observations.create(q));
    const input = {
      universeVersion: 0,
      members: [],
      companies: [],
      question: item.question,
      explore: parseExplore({ observationId: item.id, expectedVersion: 0, mode: 'frame', notes: [] }),
    };
    for (const extra of [
      { notes: [{ text: 'a', title: 'b' }] },
      { web: { provider: 'wiki', query: 'secret' } },
      { symbols: ['MSFT'] },
      { expectedVersion: -1 },
    ])
      assert.throws(() => parseExplore({ ...input.explore, ...extra }));
    const scan = newDiscoveryJob('scan', {
      question: '既有公司扫描',
      universeVersion: 0,
      members: [],
      companies: [],
    });
    store.saveJob({ ...scan, status: 'completed' });
    const job = newDiscoveryJob('explore', input);
    assert.deepEqual(job.symbols, []);
    for (let i = 0; i < 22; i++) store.saveJob({ ...job, id: 'j_' + i, status: 'completed' });
    assert.throws(() => store.saveJob({ ...job, input: { ...input, question: '其他问题' } }));
    assert.throws(() =>
      store.saveJob({ ...job, input: { ...input, explore: { ...input.explore, expectedVersion: 2 } } })
    );
    assert.throws(() => store.saveJob({ ...job, kind: 'scan' }));
    for (let i = 0; i < 20; i++) store.observations.create('其他' + i);
    store.close();
    store = new DiscoveryStore(dir);
    assert.deepEqual(store.observations.get(item.id), item);
    assert.equal(store.observations.jobsFor(item.id).at(-1), 'j_0');
    assert.equal(store.jobs({ companiesOnly: true })[0]?.id, scan.id);
    const page = store.observations.list();
    assert.equal(page.items.length, 20);
    assert.equal(store.observations.list(page.next).items[0]?.id, item.id);
  } finally {
    store.close();
  }
});
test('upgrade v1 backs up a readable database and rolls back conflicts', (t) => {
  for (const conflict of [false, true]) {
    const dir = directory(t);
    const path = join(dir, 'discovery.sqlite');
    const initial = new DiscoveryStore(dir);
    initial.setUniverse([], 0);
    const thesis = initial.confirmThesis(
      {
        title: '旧公司观点',
        statement: '等待下次披露',
        theme: 'workflow',
        symbols: ['MSFT'],
        sourceJobId: 'j_original',
        support: [],
        opposing: [],
        gaps: ['缺少收入分项'],
        conditions: [],
        invalidation: '停止续费',
        nextCheck: '2099-01-01',
        horizonMonths: 12,
      },
      0,
      []
    );
    initial.close();
    const db = new DatabaseSync(path);
    db.exec(
      'DROP TABLE observation_decisions; DROP TABLE observation_versions; DROP TABLE observation_jobs; DROP TABLE observations; PRAGMA user_version=1;'
    );
    if (conflict) db.exec('CREATE TABLE observations(foo TEXT)');
    db.close();
    if (conflict) assert.throws(() => new DiscoveryStore(dir));
    else {
      const upgraded = new DiscoveryStore(dir);
      assert.equal(upgraded.universe().version, 1);
      assert.deepEqual(upgraded.thesis(thesis.id), thesis);
      upgraded.close();
    }
    const backup = readdirSync(dir).find((p) => /^discovery-before-v2-.*\.sqlite$/.test(p));
    assert.ok(backup);
    const restored = new DatabaseSync(join(dir, backup), { readOnly: true });
    assert.equal(restored.prepare('SELECT version FROM discovery_universes').get()?.version, 1);
    assert.deepEqual(
      JSON.parse(
        String(restored.prepare('SELECT body FROM discovery_theses WHERE id=?').get(thesis.id)?.body)
      ),
      thesis
    );
    restored.close();
    const after = new DatabaseSync(path, { readOnly: true });
    assert.equal(after.prepare('PRAGMA user_version').get()?.user_version, conflict ? 1 : 2);
    after.close();
  }
});
