import test from 'node:test';import assert from 'node:assert/strict';import {readFile,mkdtemp,rm} from 'node:fs/promises';import {join} from 'node:path';import {tmpdir} from 'node:os';
import {runResearch} from '../src/research/runtime.js';import type {RequestModel} from '../src/types.js';import type {TextInput} from '../src/research/contracts.js';
type Case={id:string;goal:string;texts:TextInput[];answer:string;gaps?:string[];expectedStatus:string;facts:string[];citations:number;models?:number;tools?:number};
const fixture=JSON.parse(await readFile(new URL('./fixtures/research/text-cases.json',import.meta.url),'utf8')) as {version:number;cases:Case[]};
assert.equal(fixture.version,1);assert.equal(fixture.cases.length,8);
for(const c of fixture.cases)test(`fixed text task ${c.id}: ${c.expectedStatus}`,async()=>{
 const dir=await mkdtemp(join(tmpdir(),'research-eval-'));let requests=0;const ctl=new AbortController();
 const request:RequestModel=async r=>{
  requests++;const sources=JSON.parse(r.messages.find(m=>m.role==='user')!.content).sources as {id:string}[];
  const records=r.messages.filter(m=>m.role==='tool').flatMap(m=>JSON.parse(m.content).records??[]);
  const missing=sources.find(s=>!records.some(e=>e.sourceId===s.id));
  if(!r.finalOnly&&(missing||c.id==='repeat'))return{content:'',toolCalls:[{id:`c_${requests}`,name:'research_read_evidence',arguments:{sourceId:missing?.id??sources[0]!.id}}],usage:{inputTokens:10,outputTokens:5,totalTokens:15}};
  if(c.id==='budget')return{content:'',usage:{inputTokens:10,outputTokens:5,totalTokens:15}};
  return{content:JSON.stringify({answer:c.answer,evidenceIds:[...new Set(records.map(e=>e.id))],gaps:c.gaps??[]}),usage:{inputTokens:10,outputTokens:5,totalTokens:15}};
 };
 try{
  let result=await runResearch({input:c.goal,texts:c.texts,request,outputDirectory:dir,now:()=>new Date('2026-11-21T00:00:00Z'),...(c.id==='budget'?{limits:{maxModelRequests:2}}:{}),...(c.id==='resume'?{signal:ctl.signal,onEvent:e=>{if(e.type==='tool_finished')ctl.abort();}}:{})});
  if(c.id==='resume'){assert.equal(result.task.status,'cancelled');result=await runResearch({input:'',sessionId:result.sessionId,resumeRunId:result.runId,request,outputDirectory:dir});}
  assert.equal(result.task.status,c.expectedStatus);for(const fact of c.facts)assert.ok(result.answer.includes(fact),`missing fact: ${fact}`);
  assert.equal(result.citedEvidenceIds.length,c.citations);assert.equal(result.task.budget.http,0);if(c.models!==undefined)assert.equal(result.task.budget.models,c.models);if(c.tools!==undefined)assert.equal(result.task.budget.tools,c.tools);
  for(const id of result.citedEvidenceIds)assert.ok(result.evidence.some(e=>e.id===id&&result.sources.some(s=>s.id===e.sourceId&&s.hash===e.sourceHash)));
 }finally{await rm(dir,{recursive:true,force:true});}
});
