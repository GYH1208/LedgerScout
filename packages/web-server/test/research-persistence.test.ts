import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir, writeFile, readFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { WebStore } from '../src/storage.js';
import { ResearchStore } from '@ledgerscout/agent-runtime';
import { researchResult } from '../../agent-runtime/test/research-support.js';
import { initializeHistory } from '../src/history.js';
function legacy(path: string, broken = false) {
  const db = new DatabaseSync(path);
  db.exec(
    `PRAGMA journal_mode=WAL;CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);CREATE TABLE sessions(id TEXT PRIMARY KEY,title TEXT NOT NULL,date TEXT NOT NULL);CREATE TABLE jobs(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT UNIQUE NOT NULL,session_id TEXT NOT NULL,question TEXT NOT NULL,status TEXT NOT NULL,run_id TEXT,resume_of TEXT,progress_json TEXT DEFAULT '[]',error TEXT,result_json TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);CREATE UNIQUE INDEX one_running_job ON jobs((1)) WHERE status='loading';CREATE TABLE evidence_refs(job_id TEXT NOT NULL,query_id TEXT NOT NULL,source_run_id TEXT NOT NULL,hash TEXT NOT NULL DEFAULT '',PRIMARY KEY(job_id,query_id));INSERT INTO sessions VALUES('s_old','old','2026-11-15');PRAGMA user_version=2;`,
  );
  if (broken) db.exec('CREATE TABLE research_sources(unexpected TEXT)');
  return db;
}
test('SQLite migrates legacy WAL with backup and keeps research tasks distinct after restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'research-sql-'));
  let store: WebStore | undefined;
  try {
    const db = legacy(join(dir, 'web.sqlite'));
    db.prepare('INSERT INTO meta VALUES(?,?)').run('fixture', 'WAL committed');
    await mkdir(join(dir, 's_old', 'r_old'), { recursive: true });
    await writeFile(join(dir, 's_old', 'r_old', 'query.json'), 'abc');
    db.prepare(
      "INSERT INTO jobs(id,session_id,question,status,created_at,updated_at) VALUES('j_old','s_old','old','failed','2026-11-15','2026-11-15')",
    ).run();
    store = new WebStore(join(dir, 'web.sqlite'));
    db.close();
    assert.equal(store.sessionKind('s_old'), 'ethereum');
    const dirs = await readdir(join(dir, 'backups'));
    assert.equal(dirs.length, 1);
    const backup = new DatabaseSync(join(dir, 'backups', dirs[0]!, 'web.sqlite'));
    assert.equal(backup.prepare("SELECT value FROM meta WHERE key='fixture'").get()!.value, 'WAL committed');
    backup.close();
    assert.equal(
      await readFile(join(dir, 'backups', dirs[0]!, 's_old', 'r_old', 'query.json'), 'utf8'),
      'abc',
    );
    const manifest = JSON.parse(await readFile(join(dir, 'backups', dirs[0]!, 'manifest.json'), 'utf8'));
    assert.equal(manifest.files[0].hash, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    const job = store.accept({ kind: 'research', title: '比较', question: '比较', date: '2026-11-21' });
    const result = researchResult(job.sessionId);
    await new ResearchStore(dir, job.sessionId).finish(result);
    store.bindRun(job.jobId, result.runId);
    store.finishResearch(job.jobId, result);
    store.finishResearch(job.jobId, result);
    assert.throws(() =>
      store!.accept({ sessionId: job.sessionId, title: 'bad', question: 'bad', date: '2026-11-21' }),
    );
    store.close();
    store = new WebStore(join(dir, 'web.sqlite'));
    assert.equal(store.get(job.jobId)!.research!.answer, '甲方案便宜10元。');
    assert.equal(store.get(job.jobId)!.run, undefined);
    assert.equal(store.researchRefs(job.jobId).length, 2);
  } finally {
    store?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
test('failed migration rolls back schema and preserves snapshot', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'research-migrate-'));
  try {
    legacy(join(dir, 'web.sqlite'), true).close();
    assert.throws(() => new WebStore(join(dir, 'web.sqlite')));
    const db = new DatabaseSync(join(dir, 'web.sqlite'));
    assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, 2);
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM pragma_table_info('sessions') WHERE name='kind'").get()!.n,
      0,
    );
    db.close();
    assert.equal((await readdir(join(dir, 'backups'))).length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test('startup reconciles research summary saved before SQLite commit without upstream calls', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'research-reconcile-'));
  let store: WebStore | undefined;
  try {
    store = new WebStore(join(dir, 'web.sqlite'));
    const job = store.accept({ kind: 'research', title: '比较', question: '比较', date: '2026-11-21' });
    const result = researchResult(job.sessionId);
    await new ResearchStore(dir, job.sessionId).finish(result);
    store.bindRun(job.jobId, result.runId);
    await initializeHistory(dir, store, []);
    assert.equal(store.get(job.jobId)!.status, 'completed');
  } finally {
    store?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

for (const layout of ['ethereum', 'research'])
  test('upgrades v3 ' + layout + ' layout and preserves session types', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'research-v3-'));
    const path = join(dir, 'web.sqlite');
    try {
      const db = legacy(path);
      if (layout === 'ethereum')
        db.exec(
          "ALTER TABLE sessions ADD COLUMN research_domain TEXT NOT NULL DEFAULT 'ethereum' CHECK(research_domain='ethereum')",
        );
      else
        db.exec(`ALTER TABLE sessions ADD COLUMN kind TEXT NOT NULL DEFAULT 'ethereum';
      ALTER TABLE jobs ADD COLUMN kind TEXT NOT NULL DEFAULT 'ethereum';
      CREATE TABLE research_sources(session_id TEXT,source_id TEXT,hash TEXT,PRIMARY KEY(session_id,source_id));
      CREATE TABLE research_evidence_refs(job_id TEXT,evidence_id TEXT,source_id TEXT,hash TEXT,PRIMARY KEY(job_id,evidence_id));
      UPDATE sessions SET kind='research'`);
      db.exec('PRAGMA user_version=3');
      db.close();
      const store = new WebStore(path);
      try {
        assert.equal(store.sessionKind('s_old'), layout);
        store.accept({ kind: 'research', title: '测试', question: '测试', date: '2026-12-22' });
        assert.equal(store.list().sessions[0]!.researchDomain, 'research');
      } finally {
        store.close();
      }
      const upgraded = new DatabaseSync(path);
      try {
        assert.equal(upgraded.prepare('PRAGMA user_version').get()!.user_version, 4);
      } finally {
        upgraded.close();
      }
      assert.equal((await readdir(join(dir, 'backups'))).length, 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
