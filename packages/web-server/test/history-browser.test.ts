import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WebStore } from '../src/storage.js';
import { DatabaseSync } from 'node:sqlite';
import { researchResult } from '../../agent-runtime/test/research-support.js';
import { post, start } from './support.js';

test('old answers are indexed once, short and literal queries work, and replacements remove stale matches', async t => {
  const dir = await mkdtemp(join(tmpdir(),'ledger-search-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const path = join(dir,'web.sqlite');
  const seed = new WebStore(path);
  const job = seed.accept({title:'标题', kind:'research', question:'一个问题',date:'2026-12-23'});
  const result = researchResult(job.sessionId,'r_search');
  result.answer = '合同金额 "Q4" 50%_OK 中文检索';
  seed.finishResearch(job.jobId,result);
  seed.close();
  const db = new DatabaseSync(path);
  db.exec('DROP TRIGGER IF EXISTS search_insert; DROP TRIGGER IF EXISTS search_update; DROP TRIGGER IF EXISTS search_delete; DROP TABLE IF EXISTS history_search; PRAGMA user_version=4');
  db.close();
  const upgraded = new WebStore(path);
  try {
    const search = (q:string) => upgraded.history.page(q).sessions.map(s=>s.id);
    for (const q of ['标题','问题','一个问','金额','额','中文检索','"q4"','50%_ok']) assert.deepEqual(search(q),[job.sessionId]);
    assert.deepEqual(search('50_x'),[]);
    assert.deepEqual(search('中文 OR 其他'),[]);
    const reader = new DatabaseSync(path,{readOnly:true});
    try {
      const fts = reader.prepare("SELECT sqlite_compileoption_used('ENABLE_FTS5') AS enabled").get()!.enabled;
      if (fts) assert.equal(reader.prepare("SELECT count(*) n FROM history_search WHERE history_search MATCH '中文检索'").get()!.n,1);
    } finally {reader.close();}
    upgraded.finishResearch(job.jobId,{...result,answer:'已更正'});
    assert.deepEqual(search('中文检索'),[]);
    assert.deepEqual(search('已更正'),[job.sessionId]);
  } finally {upgraded.close();}
});

test('summary, progress and one conversation load independently and page past the legacy caps', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ledger-browse-'));
  t.after(() => rm(dir, {recursive:true,force:true}));
  const db = new WebStore(join(dir, 'web.sqlite'));
  let id = '';
  try {
    for (let i = 0; i < 52; i++) {
      const job = db.accept({kind:'research', title:'记录'+i, question:'问题'+i, date:'2026-12-23',
        ...(i>30 ? {sessionId:id} : {})});
      id = job.sessionId;
      const result = researchResult(id, 'r_test'+i);
      result.answer = 'proof-' + i + 'x'.repeat(2000);
      db.finishResearch(job.jobId, result);
    }
  } finally { db.close(); }
  let app = await start(dir);
  const read = async (params:string) => {
    const res = await fetch(app.base + '/api/state?view=' + params);
    assert.equal(res.status,200);
    return await res.json() as any;
  };
  const edit = async (body:unknown) => post(app.base, '/api/sessions/'+id, body);
  try {
    const summary = await read('summary');
    assert.equal(summary.sessions.length,30);
    assert.equal(summary.hasMoreSessions,true);
    assert.ok(!JSON.stringify(summary).includes('proof-'));
    assert.equal((await read('summary&offset=30')).sessions.length,1);
    assert.equal((await read('summary&q=PROOF-51')).sessions[0].id,id);
    assert.equal((await read('summary&q=missing')).sessions.length,0);
    const progress = await read('progress');
    assert.equal(progress.busy,false);
    assert.equal(progress.sessions,undefined);
    const latest = (await read('session&id='+id)).sessions[0];
    assert.equal(latest.turns.length,20);
    assert.equal(latest.hasMoreTurns,true);
    assert.equal(latest.turns[0].question,'问题32');
    const earlier = (await read('session&id='+id+'&offset=20')).sessions[0];
    assert.deepEqual(earlier.turns.map((v:any)=>v.question), ['问题30','问题31']);
    assert.equal((await edit({action:'rename',title:'   '})).status,400);
    assert.equal((await edit({action:'rename',title:'  财务比较  '})).status,200);
    assert.equal((await edit({action:'star'})).status,200);
    await app.close();
    app = await start(dir);
    const saved = (await read('summary&filter=starred')).sessions;
    assert.equal(saved.length,1);
    assert.equal(saved[0].title,'财务比较');
    assert.equal((await edit({action:'trash'})).status,200);
    assert.equal((await read('summary&q=财务比较')).sessions.length,0);
    assert.equal((await read('summary&filter=trash')).sessions[0].id,id);
    assert.equal((await post(app.base,'/api/runs',{sessionId:id,kind:'research',question:'追问'})).status,409);
    assert.equal((await edit({action:'restore'})).status,200);
    assert.equal((await read('session&id='+id)).sessions[0].turns.at(-1).run.answer.slice(0,8),'proof-51');
    assert.equal((await edit({action:'unstar'})).status,200);
    assert.deepEqual((await read('summary&filter=starred')).sessions,[]);
    assert.equal((await fetch(app.base+'/api/state?view=session&id=../x')).status,400);
    assert.equal((await fetch(app.base+'/api/state?view=summary&offset=-1')).status,400);
  } finally {await app.close();}
});
