import test from 'node:test';import assert from 'node:assert/strict';
import { mkdtemp,rm,readFile,writeFile,symlink } from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';
import { ResearchStore } from '../src/research/store.js';import {checkpoint,researchResult} from './research-support.js';
test('research checkpoint preserves spent counts and rejects altered evidence and unknown capabilities',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'research-cp-'));try{const store=new ResearchStore(dir,'s_fixture');const cp=checkpoint();await store.saveCheckpoint(cp);
 const saved=await store.loadCheckpoint('r_fixture');assert.equal(saved.task.budget.models,2);assert.equal(saved.task.budget.reservedMs,35000);
 const path=join(dir,'research','s_fixture','r_fixture','checkpoint.json');const raw=JSON.parse(await readFile(path,'utf8'));raw.evidence[0].text='篡改';await writeFile(path,JSON.stringify(raw));await assert.rejects(store.loadCheckpoint('r_fixture'));
 await store.saveCheckpoint({...cp,capabilityVersions:{text:2}});await assert.rejects(store.loadCheckpoint('r_fixture'));
 await store.saveCheckpoint({...cp,task:{...cp.task,resourceIds:[]}});await assert.rejects(store.loadCheckpoint('r_fixture'));
 await store.finish(researchResult());assert.equal((await store.loadSummary('r_fixture')).task.status,'completed');
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('research store rejects symlink paths and future checkpoint versions',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'research-safe-'));try{const store=new ResearchStore(dir,'s_fixture');await store.saveCheckpoint(checkpoint());
 const path=join(dir,'research','s_fixture','r_fixture','checkpoint.json');const raw=JSON.parse(await readFile(path,'utf8'));raw.version=2;await writeFile(path,JSON.stringify(raw));await assert.rejects(store.loadCheckpoint('r_fixture'));
 await rm(path);await symlink(join(dir,'outside.json'),path);await writeFile(join(dir,'outside.json'),JSON.stringify(checkpoint()));await assert.rejects(store.loadCheckpoint('r_fixture'));
 await assert.rejects(store.loadCheckpoint('../outside'));
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('tampered cached or conversation evidence cannot bypass snapshot verification',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'research-cache-'));try{const store=new ResearchStore(dir,'s_fixture'),cp=checkpoint();
 cp.cache=[['a'.repeat(64),{records:[{...cp.evidence[0],text:'伪造'}],nextCursor:null,hasMore:false}]];await store.saveCheckpoint(cp);await assert.rejects(store.loadCheckpoint('r_fixture'));
 cp.cache=[];cp.messages=[{role:'tool',name:'research_read_evidence',callId:'c_fake',content:JSON.stringify({records:[{...cp.evidence[0],text:'伪造'}],nextCursor:null,hasMore:false})}];await store.saveCheckpoint(cp);await assert.rejects(store.loadCheckpoint('r_fixture'));
 }finally{await rm(dir,{recursive:true,force:true});}
});
