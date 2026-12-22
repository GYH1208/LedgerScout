import { defaultLimits } from '../src/limits.js';
import { createTextEvidence } from '../src/research/evidence.js';
import type { ResearchCheckpoint, ResearchResult } from '../src/research/contracts.js';
export function checkpoint(sessionId='s_fixture',runId='r_fixture'):ResearchCheckpoint {
 const material=createTextEvidence(sessionId,[{title:'材料',text:'甲方案费用10元。\n\n乙方案费用20元。'}],new Date('2026-11-20T00:00:00Z'));
 return {version:1,kind:'research',runId,lineage:[runId],task:{version:1,id:'t_fixture',sessionId,goal:'比较费用',sourceIds:material.sources.map(s=>s.id),resourceIds:material.sources.map(s=>s.id),allowedCapabilities:['text'],expectedOutputs:['answer'],steps:[],status:'cancelled',limits:defaultLimits,budget:{models:2,tools:1,http:0,elapsedMs:100,reservedMs:35000}},...material,messages:[],capabilityVersions:{text:1},cache:[],noProgress:[],completedCalls:[],tokenUsage:{source:'provider',inputTokens:20,outputTokens:6,totalTokens:26,reportedRequests:2,unknownRequests:0},closed:false};
}
export function researchResult(sessionId='s_fixture',runId='r_fixture'):ResearchResult {
 const cp=checkpoint(sessionId,runId);return {version:1,kind:'research',sessionId,runId,task:{...cp.task,status:'completed'},sources:cp.sources,evidence:cp.evidence,answer:'甲方案便宜10元。',citedEvidenceIds:cp.evidence.map(e=>e.id),analyses:[],artifacts:[],warnings:[],tokenUsage:cp.tokenUsage,resumable:false};
}
