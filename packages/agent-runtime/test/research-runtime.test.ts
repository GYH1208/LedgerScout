import test from 'node:test';import assert from 'node:assert/strict';import {mkdtemp,rm} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {runResearch} from '../src/research/runtime.js';import {ResearchStore} from '../src/research/store.js';import type {RequestModel} from '../src/types.js';
import {textModel} from './research-model.js';

const texts=[{title:'甲',text:'甲方案10元。'},{title:'乙',text:'乙方案20元。'}];
async function withDir(fn:(dir:string)=>Promise<void>){const dir=await mkdtemp(join(tmpdir(),'research-run-'));try{await fn(dir);}finally{await rm(dir,{recursive:true,force:true});}}
for (const kind of ['paste', 'txt'] as const) {
  test(`an unread price correction prevents completion for ${kind}, including after reopening`, () => withDir(async dir => {
    const material = { title: '报价', text: '甲方案10元。\n\n乙方案20元。\n\n更正：甲方案30元。' };
    const input = kind === 'paste' ? material : {
      ...material, file: { kind, fileHash: 'a'.repeat(64), warnings: [] },
    };
    const result = await runResearch({
      input: '比较更正后的价格', texts: [input], request: textModel, outputDirectory: dir,
    });
    assert.equal(result.task.status, 'partial');
    assert.equal(result.resumable, false);
    assert.equal(result.citedEvidenceIds.length, 2);
    const stored = await new ResearchStore(dir, result.sessionId).loadLatest();
    assert.equal(stored?.task.status, 'partial');
    assert.match(stored!.warnings.join(''), /报价.*2\/3.*未读.*3/);
  }));
}

test('reading every paragraph permits completion even when only the correction is cited', () => withDir(async dir => {
  const result = await runResearch({
    input: '核对价格', outputDirectory: dir,
    texts: [{ title: '报价', text: '初报10元。\n\n周一生效。\n\n更正为30元。' }],
    request: async req => {
      const pages = req.messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
      if (pages.length === 2) return { content: JSON.stringify({
        answer: '更正为30元。', evidenceIds: [pages[1].records[0].id], gaps: [],
      }) };
      const sourceId = JSON.parse(req.messages.find(m => m.role === 'user')!.content).sources[0].id;
      const cursor = pages.at(-1)?.nextCursor;
      return { content: '', toolCalls: [{ id: 'read' + pages.length, name: 'research_read_evidence',
        arguments: { sourceId, ...(cursor ? { cursor } : {}) } }] };
    },
  });
  assert.equal(result.task.status, 'completed');
  assert.equal(result.citedEvidenceIds.length, 1);
  assert.deepEqual(result.warnings, []);
}));

test('research compares two directly supplied texts with valid citations and no chain HTTP',()=>withDir(async dir=>{
 const r=await runResearch({input:'比较甲乙价格',texts,request:textModel,outputDirectory:dir});assert.equal(r.task.status,'completed');assert.equal(r.sources.length,2);assert.equal(r.citedEvidenceIds.length,2);assert.equal(r.task.budget.http,0);assert.equal('queries' in r,false);
 const follow=await runResearch({sessionId:r.sessionId,input:'沿用材料再解释',request:textModel,outputDirectory:dir});assert.equal(follow.sources[0]!.id,r.sources[0]!.id);assert.equal(follow.task.status,'completed');
}));
test('missing materials ask for input before invoking the model',()=>withDir(async dir=>{const r=await runResearch({input:'总结资料',request:async()=>{throw Error('must not call');},outputDirectory:dir});assert.equal(r.task.status,'awaiting_user');assert.equal(r.task.budget.models,0);}));
test('foreign or unread citations cannot make a completed report',()=>withDir(async dir=>{const r=await runResearch({input:'总结',texts,request:async()=>({content:JSON.stringify({answer:'伪造',evidenceIds:['e_foreign'],gaps:[]})}),outputDirectory:dir});assert.equal(r.task.status,'partial');assert.deepEqual(r.citedEvidenceIds,[]);}));
test('repeated canonical tool arguments use one read, block second duplicate, and finalize',()=>withDir(async dir=>{
 let calls=0,finalTools=-1;const r=await runResearch({input:'总结',texts:[texts[0]!],outputDirectory:dir,request:async req=>{
 calls++;const sourceId=JSON.parse(req.messages.find(m=>m.role==='user')!.content).sources[0].id;
 if(req.finalOnly){finalTools=req.tools.length;return{content:JSON.stringify({answer:'甲方案10元。',evidenceIds:[],gaps:['尚未完成']})};}
 return{content:'',toolCalls:[{id:`c_${calls}`,name:'research_read_evidence',arguments:calls%2?{sourceId,limit:2}:{limit:2,sourceId}}]};
 }});assert.equal(finalTools,0);assert.equal(calls,4);assert.equal(r.task.budget.tools,3);assert.ok(r.warnings.some(w=>/NO_PROGRESS/.test(w)));
}));
test('last model request cannot execute malicious final-only tools',()=>withDir(async dir=>{let calls=0;const r=await runResearch({input:'总结',texts:[texts[0]!],outputDirectory:dir,limits:{maxModelRequests:1},request:async req=>{calls++;assert.equal(req.tools.length,0);return{content:'',toolCalls:[{id:'malicious',name:'research_read_evidence',arguments:{}}]};}});assert.equal(calls,1);assert.equal(r.task.budget.tools,0);assert.equal(r.task.status,'exhausted');}));
test('cancel after durable evidence resumes without resetting counts or replaying completed call',()=>withDir(async dir=>{
 const ctl=new AbortController();const first=await runResearch({input:'比较甲乙',texts,request:textModel,outputDirectory:dir,signal:ctl.signal,onEvent:e=>{if(e.type==='tool_finished')ctl.abort();}});
 assert.equal(first.task.status,'cancelled');assert.equal(first.resumable,true);
 const resumed=await runResearch({input:'',sessionId:first.sessionId,resumeRunId:first.runId,request:textModel,outputDirectory:dir});assert.equal(resumed.task.status,'completed');assert.equal(resumed.task.budget.tools,2);assert.equal(resumed.task.budget.models,3);assert.ok(resumed.task.budget.elapsedMs>=first.task.budget.elapsedMs);
 await assert.rejects(runResearch({input:'',sessionId:first.sessionId,resumeRunId:first.runId,request:textModel,outputDirectory:dir}));
}));
test('late model response after cancel cannot write a completed answer or leak secrets',()=>withDir(async dir=>{
 const ctl=new AbortController();const r=await runResearch({input:'总结',texts:[texts[0]!],outputDirectory:dir,signal:ctl.signal,secrets:['private-secret'],request:async()=>{ctl.abort();await new Promise(r=>setTimeout(r,20));return{content:'private-secret'};}});assert.equal(r.task.status,'cancelled');assert.ok(!JSON.stringify(r).includes('private-secret'));assert.notEqual(r.answer,'private-secret');
}));
test('context overflow is bounded and does not call upstream',()=>withDir(async dir=>{let calls=0;const r=await runResearch({input:'甲'.repeat(2000),texts:[texts[0]!],outputDirectory:dir,limits:{maxContextBytes:1000},request:async()=>{calls++;return{content:''};}});assert.equal(calls,0);assert.notEqual(r.task.status,'completed');}));
test('malformed usage is tracked as unknown without corrupting durable totals',()=>withDir(async dir=>{
 const r=await runResearch({input:'总结',texts:[texts[0]!],outputDirectory:dir,request:async req=>({...await textModel(req),usage:{} as any})});
 assert.equal(r.task.status,'completed');assert.equal(r.tokenUsage.unknownRequests,2);assert.equal(r.tokenUsage.totalTokens,0);
}));

test('long reads fall back to a bounded final evidence draft with no tools',()=>withDir(async dir=>{
 let requests=0,finalized=false;
 const r=await runResearch({input:'概括材料',texts:[{title:'报告',text:'收入上升。'.repeat(950)}],outputDirectory:dir,limits:{maxContextTokens:12000,reservedOutputTokens:2000},request:async req=>{
   requests++;
   if(req.finalOnly){
     finalized=true;assert.equal(req.tools.length,0);
     const id=JSON.stringify(req.messages).match(/e_[a-f0-9-]{36}/)?.[0];
     return {content:JSON.stringify({answer:'收入上升。',evidenceIds:[id],gaps:[]})};
   }
   const sourceId=JSON.parse(req.messages.find(m=>m.role==='user')!.content).sources[0].id;
   const last=req.messages.filter(m=>m.role==='tool').at(-1);
   const cursor=last?JSON.parse(last.content).nextCursor:undefined;
   return {content:'',toolCalls:[{id:'read'+requests,name:'research_read_evidence',arguments:{sourceId,...(cursor?{cursor}:{})}}]};
 }});
 assert.ok(finalized);assert.equal(r.task.status,'partial');assert.equal(r.answer,'收入上升。');
 assert.equal(r.citedEvidenceIds.length,1);assert.ok(requests<6);assert.match(r.warnings.join(''),/上下文/);
}));

test('a finished excerpt answer offers a follow-up instead of a replay of the completed task',()=>withDir(async dir=>{
 const r=await runResearch({input:'总结',texts:[{title:'报告',text:'甲\n\n乙\n\n丙',file:{kind:'txt',fileHash:'a'.repeat(64),warnings:[]}}],outputDirectory:dir,request:textModel});
 assert.equal(r.task.status,'partial');assert.equal(r.resumable,false);
 const next=await runResearch({input:'继续解释',sessionId:r.sessionId,outputDirectory:dir,request:textModel});
 assert.equal(next.sources[0]!.id,r.sources[0]!.id);
}));

test('research supports larger output budgets while preserving the input allowance and smaller task caps', () => withDir(async dir => {
  const { createDeepSeekRequest } = await import('../src/model.js');
  for (const [configured, reserve, expected] of [[undefined, undefined, 16384], [24576, undefined, 24576], [24576, 2000, 2000]] as const) {
    const wire: number[] = [];
    const request = createDeepSeekRequest({key:'test-key', model:'deepseek-flash', maxOutputTokens:configured}, async (_url, init) => {
      wire.push(JSON.parse(String(init?.body)).max_tokens);
      return Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '{}' } }] });
    });
    const result = await runResearch({ input: '核对价格', texts, request, outputDirectory:dir, depth:'quick',
      limits:{ maxModelRequests: 1, ...(reserve ? {reservedOutputTokens:reserve} : {}) } });
    assert.deepEqual(wire, [expected]);
    assert.equal(result.task.limits.maxContextTokens - result.task.limits.reservedOutputTokens, 32000);
  }
}));

test('a 4000-character Chinese question can be answered with fresh evidence under the default input budget', () => withDir(async dir => {
  const input = '甲'.repeat(3996) + '比较报价';
  const calls: unknown[] = [];
  const result = await runResearch({ input, texts, outputDirectory:dir, request:async r => {
    calls.push(r.inputBudget);
    assert.equal(JSON.parse(r.messages.find(m => m.role === 'user')!.content).goal, input);
    return textModel(r);
  } });
  assert.equal(result.task.status, 'completed');
  assert.equal(result.citedEvidenceIds.length, 2);
  assert.deepEqual(calls, Array(3).fill({ maxInputTokens:32000, maxContextBytes:96000 }));
}));

test('lowering the completion reserve on recovery cannot reclaim input from a frozen budget', () => withDir(async dir => {
  const controller = new AbortController();
  const first = await runResearch({ input:'核对报价', texts, outputDirectory:dir, signal:controller.signal,
    limits:{ maxContextTokens:26384, reservedOutputTokens:16384, maxContextBytes:24000 },
    request:textModel, onEvent:e=>{if(e.type==='tool_finished')controller.abort();} });
  assert.ok(first.resumable);
  const requests: unknown[] = [];
  const resumed = await runResearch({ input:'', sessionId:first.sessionId, resumeRunId:first.runId, outputDirectory:dir,
    request:Object.assign(async (r:Parameters<RequestModel>[0])=>{requests.push(r.inputBudget);return textModel(r);},
      { maxOutputTokens:2000, maxInputTokens:65536, maxContextBytes:131072 }) });
  assert.equal(resumed.task.status,'completed');
  assert.deepEqual(requests, Array(2).fill({ maxInputTokens:10000, maxContextBytes:24000 }));
  assert.equal(resumed.task.limits.maxContextTokens,12000);
}));

test('resuming a small-budget run never upgrades its completion or timeout allowance', () => withDir(async dir => {
  const controller = new AbortController();
  const first = await runResearch({input:'比较甲乙', texts, request:textModel, outputDirectory:dir, signal:controller.signal,
    limits:{ maxContextTokens:12000, reservedOutputTokens:2000, modelTimeoutMs:35000 },
    onEvent:event=>{if(event.type==='tool_finished')controller.abort();} });
  assert.ok(first.resumable);
  const caps: (number | undefined)[] = [];
  const resumed = await runResearch({ input:'', sessionId:first.sessionId, resumeRunId:first.runId, outputDirectory:dir,
    request:async r=>{caps.push(r.maxOutputTokens);return textModel(r);} });
  assert.equal(resumed.task.status,'completed');
  assert.ok(caps.length && caps.every(cap=>cap===2000));
  assert.equal(resumed.task.limits.maxContextTokens,12000);
  assert.equal(resumed.task.limits.modelTimeoutMs,35000);
}));
