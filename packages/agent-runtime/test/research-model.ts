import type { RequestModel } from '../src/types.js';
export const textModel:RequestModel=async r=>{
 const sources=JSON.parse(r.messages.find(m=>m.role==='user')!.content).sources as {id:string}[];
 const records=r.messages.filter(m=>m.role==='tool').flatMap(m=>JSON.parse(m.content).records??[]);
 const missing=sources.find(s=>!records.some(e=>e.sourceId===s.id));
 if(missing&&!r.finalOnly)return{content:'',toolCalls:[{id:`c_${r.messages.length}`,name:'research_read_evidence',arguments:{sourceId:missing.id}}],usage:{inputTokens:10,outputTokens:5,totalTokens:15}};
 return{content:JSON.stringify({answer:'甲方案10元，乙方案20元，甲便宜10元。',evidenceIds:records.map(e=>e.id),gaps:[]}),usage:{inputTokens:10,outputTokens:5,totalTokens:15}};
};
