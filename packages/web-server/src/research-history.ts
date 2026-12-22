import { ResearchStore, type ResearchResult } from '@ledgerscout/agent-runtime';
export async function loadResearchSummary(base:string,sessionId:string,runId:string):Promise<ResearchResult>{return new ResearchStore(base,sessionId).loadSummary(runId);}
