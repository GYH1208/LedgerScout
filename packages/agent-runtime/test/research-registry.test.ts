import test from 'node:test';import assert from 'node:assert/strict';
import { createRegistry } from '../src/research/registry.js';
import { defaultLimits } from '../src/limits.js';
import type { Task } from '../src/research/contracts.js';
const task:Task={version:1,id:'t_fixture',sessionId:'s_fixture',goal:'摘要',sourceIds:['src_one'],resourceIds:['src_one'],allowedCapabilities:['text'],expectedOutputs:[],steps:[],status:'running',limits:defaultLimits,budget:{models:0,tools:0,http:0,elapsedMs:0,reservedMs:0}};
const schema={type:'object',properties:{value:{type:'integer',maximum:2}},required:['value'],additionalProperties:false};
const capability={id:'text',version:1,requiredConfig:[],resourceIds:['src_one'],effect:'read' as const,maxResultBytes:100,inputSchema:schema,resultSchema:schema,tools:[{name:'read',description:'read',parameters:schema,execute:async(a:Record<string,unknown>)=>a}]};
test('registry enforces capability, resource and config grants, rejects duplicate tools',()=>{
 assert.equal(createRegistry([capability],{...task,allowedCapabilities:[]},[]).length,0);
 assert.equal(createRegistry([{...capability,resourceIds:['src_other']}],task,[]).length,0);
 assert.equal(createRegistry([{...capability,requiredConfig:['search']}],task,[]).length,0);
 assert.throws(()=>createRegistry([capability,capability],task,[]),/duplicate/i);
});
test('registry validates input and output, not just tool descriptions',async()=>{
 const tool=createRegistry([capability],task,[])[0]!;
 assert.deepEqual(await tool.execute({value:2},'c'),{value:2});
 await assert.rejects(tool.execute({value:3},'c'));
 const bad=createRegistry([{...capability,tools:[{...capability.tools[0]!,execute:async()=>({value:3})}]}],task,[])[0]!;
 await assert.rejects(bad.execute({value:1},'c'));
});
