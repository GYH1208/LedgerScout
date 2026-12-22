import {writeFileSync} from 'node:fs';import {join} from 'node:path';
import {ResearchStore,runResearch} from '@ledgerscout/agent-runtime';import {textModel} from '../../../agent-runtime/test/research-model.js';
const [dir,sessionId,mode]=process.argv.slice(2) as [string,string,string];
const save=ResearchStore.prototype.saveCheckpoint;
ResearchStore.prototype.saveCheckpoint=async function(cp){await save.call(this,cp);if(mode==='parent'&&cp.resumedBy||mode==='terminal'&&(cp.terminalResult||cp.closed)&&cp.task.status==='completed')process.exit(73);};
const proto=ResearchStore.prototype as any,write=proto.write;
proto.write=async function(runId:string,name:string,value:unknown){await write.call(this,runId,name,value);if(mode==='index'&&name==='run-summary')process.exit(73);};
await runResearch({sessionId,input:mode==='parent'?'':'总结价格',...(mode==='parent'?{resumeRunId:'r_parent'}:{texts:[{title:'甲',text:'甲方案10元。'}]}),request:textModel,outputDirectory:dir,onEvent:e=>{if(e.type==='run_started')writeFileSync(join(dir,'bound-run'),String(e.runId));}});
