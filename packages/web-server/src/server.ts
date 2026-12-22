import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { chainCapabilities, isDirectBalanceQuestion, runAgent, runResearch, dispatchTask, ResearchStore, createTextEvidence, loadModelConfig, loadRuntimeConfig, createDeepSeekRequest, type RunResult, type ResearchResult, type TextInput } from '@ledgerscout/agent-runtime';
import { redact } from '@ledgerscout/chain-data';
import { importMaterials, MaterialError } from './research-files.js';
import { WebStore } from './storage.js';
import { publicQuery, validId } from './views.js';
import { initializeHistory, loadEvidence, recovery } from './history.js';
import { createEquityService, EquityHttpError, type EquityServiceOptions } from './equity-service.js';

type Config = ReturnType<typeof loadRuntimeConfig>;
class HttpError extends Error { constructor(readonly status: number, message: string) {super(message);} }
async function readBody(req: IncomingMessage,limit=16384) {
  let size=0;const chunks:Buffer[]=[];
  for await (const chunk of req) {size+=Buffer.byteLength(chunk);if(size>limit)throw new HttpError(413,'请求过大');chunks.push(Buffer.from(chunk));}
  try {const v=JSON.parse(Buffer.concat(chunks).toString('utf8'));if(!v||typeof v!=='object'||Array.isArray(v))throw Error();return {body:v as Record<string,unknown>,bytes:size};}
  catch {throw new HttpError(400,'请求必须为 JSON 对象');}
}
function send(res:ServerResponse,status:number,value:unknown) {res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'});res.end(JSON.stringify(value));}

export function createWebServer(options: {config?:()=>Config;run?:typeof runAgent;runResearch?:typeof runResearch;equity?:Omit<EquityServiceOptions,"directory">}={}) {
  const load=options.config??(()=>({...loadModelConfig(),get chain(){return loadRuntimeConfig().chain;}}));
  let store:WebStore|undefined,base='',initError='',initialized=false,allowWrites=true;
  let equity:ReturnType<typeof createEquityService>|undefined,equityError='';
  let importing:AbortController|undefined;
  let active:{id:string;controller:AbortController;task?:Promise<void>}|undefined;
  let resolveReady:(v:boolean)=>void=()=>{},resolveShutdown:()=>void=()=>{};
  const ready=new Promise<boolean>(resolve=>resolveReady=resolve),shutdown=new Promise<void>(resolve=>resolveShutdown=resolve);
  const secrets=()=>{try{const c=load();let chain:string[]=[];try{chain=[c.chain.alchemyKey,c.chain.etherscanKey];}catch{}return[c.key,...chain].filter(Boolean);}catch{return[];}};
  const clean=(v:unknown)=>redact(v,secrets());
  const configuration=()=>{
    try {
      const c=load();let alchemy=false,etherscan=false,deepseek=false;
      try {createDeepSeekRequest(c);deepseek=true;}catch{}
      try {alchemy=Boolean(c.chain.alchemyKey);etherscan=Boolean(c.chain.etherscanKey);}catch{}
      const ready=deepseek&&(alchemy||etherscan);
      return {ready,configured:{deepseek,alchemy,etherscan},model:c.model,capabilities:{research:{ready:deepseek},ethereum:{ready,...chainCapabilities(alchemy,etherscan)}}};
    } catch {return {ready:false,configured:{deepseek:false,alchemy:false,etherscan:false},model:'deepseek-flash',capabilities:{research:{ready:false},ethereum:{ready:false}},error:'本地配置无法读取，请检查 .env 格式。'};}
  };
  const server=createServer((req,res)=>{void handle(req,res).catch(error=>{
    if(!res.headersSent)send(res,error instanceof HttpError||error instanceof EquityHttpError?error.status:500,{error:error instanceof HttpError||error instanceof EquityHttpError?error.message:'本地记录读取或保存失败，请检查存储目录与服务日志后重试。'});
    else res.end();
  });});
  // Bind first: EADDRINUSE must never mutate the existing service's jobs.
  // The SQLite owner lease additionally guards another listener/port.
  server.once('listening',()=>{void(async()=>{
    try {base=load().outputDirectory;store=new WebStore(join(base,'web.sqlite'));await initializeHistory(base,store,secrets());
      try{equity=createEquityService({directory:base,modelConfig:load,...options.equity});}catch{equityError='美股缓存或额度记录无法打开；请保留本地数据并检查存储目录。';}
      initialized=true;resolveReady(true);}
    catch {initError='本地会话数据库无法打开或已被其他服务占用。请保留原数据，检查目录权限、数据库与重复服务后重启。';store?.close();store=undefined;resolveReady(false);}
  })();});
  server.once('error',()=>resolveReady(false));
  server.once('close',()=>{void(async()=>{
    importing?.abort();active?.controller.abort(new Error('Server closed'));
    let timer:ReturnType<typeof setTimeout>|undefined;
    try {await Promise.race([active?.task??Promise.resolve(),new Promise<void>(r=>{timer=setTimeout(r,6500);})]);}
    finally {if(timer)clearTimeout(timer);await equity?.close();allowWrites=false;store?.close();resolveShutdown();}
  })();});

  async function handle(req:IncomingMessage,res:ServerResponse) {
    if(!/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(req.headers.host??''))throw new HttpError(403,'仅允许本地访问');
    const origin=req.headers.origin;if(origin&&!['http://127.0.0.1:4173','http://localhost:4173'].includes(origin))throw new HttpError(403,'不允许此请求来源');
    if(req.method==='POST'&&(req.headers['x-ledgerscout-client']!=='web'||!/^application\/json(?:;|$)/.test(req.headers['content-type']??'')))throw new HttpError(403,'缺少本地客户端请求标记');
    if(!initialized||!store||initError)throw new HttpError(503,initError||'本地历史记录正在准备，请稍后重试。');
    const db=store,url=new URL(req.url??'/','http://127.0.0.1');
    if(url.pathname.startsWith('/api/equity/')){
      if(!equity||equityError)throw new HttpError(503,equityError||'美股服务尚未就绪');
      const path=url.pathname.slice('/api/equity'.length);
      const body=req.method==='POST'?(await readBody(req,path.startsWith('/discovery/')?2*1024*1024:16384)).body:{};
      if((active||importing)&&req.method==='POST'&&(['/research','/refresh','/resume'].includes(path)||path.startsWith('/discovery/')&&path!=='/discovery/cancel'))throw new HttpError(409,'已有链上研究正在执行，请等待或取消后重试');
      const result=await equity.route(req.method??'GET',path,body,url.searchParams);
      return send(res,result.status,result.value);
    }
    if(req.method==='GET'&&url.pathname==='/api/state') {
      // Keep the running flag consistent with the SQL snapshot while asynchronous
      // checkpoint reads run. A task may finish before this response is sent.
      const snapshot=db.list(),busyAtSnapshot=Boolean(active||importing);
      const sessions=await Promise.all(snapshot.sessions.map(async s=>({...s,turns:await Promise.all(s.turns.map(async job=>{
        const candidate=job.status==='interrupted'||job.research?.resumable||job.run?.resumable||job.status==='failed'&&!job.run&&job.runId;
        const recover=candidate?await recovery(base,job):undefined;
        return{id:job.id,kind:job.kind??'ethereum',question:job.question,status:job.status,progress:job.progress,error:job.error,resumable:Boolean(recover),
          ...(job.run?{run:{...job.run,resumable:Boolean(recover)}}:{}),...(job.kind==='research'&&job.research?{run:{...job.research,status:job.research.task.status,counts:{models:job.research.task.budget.models,tools:job.research.task.budget.tools,http:job.research.task.budget.http},resumable:Boolean(recover)}}:{}),...(!job.run&&recover?{recovery:recover}:{})};
      }))})));
      return send(res,200,clean({...configuration(),busy:busyAtSnapshot,sessions,hasMoreSessions:snapshot.hasMoreSessions,importWarnings:db.importWarnings()}));
    }
    if(req.method==='POST'&&url.pathname==='/api/runs') {
      const {body,bytes}=await readBody(req,6*1024*1024);
      const kind=body.kind??'ethereum';if(kind!=='ethereum'&&kind!=='research')throw new HttpError(400,'不支持的研究类型');
      const attachments=body.files!==undefined;
      const metaBytes=attachments?Buffer.byteLength(JSON.stringify({...body,files:undefined})):bytes;
      if(metaBytes>(kind==='research'&&body.texts!==undefined?24000:16384))throw new HttpError(413,'请求过大');
      if(Object.keys(body).some(k=>!['question','sessionId','resumeRunId','kind','texts','files'].includes(k)))throw new HttpError(400,'不支持的请求字段');
      const {question,sessionId,resumeRunId}=body,resume=resumeRunId!==undefined;
      if(sessionId!==undefined&&!validId(sessionId,'s')||resumeRunId!==undefined&&!validId(resumeRunId,'r'))throw new HttpError(400,'无效的会话或运行 ID');
      if(resume?!sessionId||question!==undefined:typeof question!=='string'||!question.trim()||question.length>4000)throw new HttpError(400,'恢复不能附带新问题；研究问题需为 1–4000 字符');
      if(sessionId&&!db.hasSession(String(sessionId)))throw new HttpError(404,'未找到此 Web 会话');
      if((kind==='ethereum'||resume)&&(attachments||body.texts!==undefined))throw new HttpError(400,'此请求不能附带新材料');
      if(sessionId&&db.sessionKind(String(sessionId))!==kind)throw new HttpError(409,'会话研究类型不可更改，请新建会话');
      let directResume=false;
      if(resume) {
        const source=db.findRun(String(sessionId),String(resumeRunId));if(!source)throw new HttpError(404,'未找到此会话的源运行');
        directResume=kind==='ethereum' && source.run?.counts.models===0 && isDirectBalanceQuestion(source.question);
        if(!await recovery(base,source))throw new HttpError(409,'源运行不可恢复、证据校验失败或已被恢复');
      }
      if(active||importing||equity?.busy)throw new HttpError(409,'已有查询正在执行，请等待或取消后再试');
      const capabilities=configuration();
      const direct=kind==='ethereum' && capabilities.configured.alchemy && (directResume||!resume&&isDirectBalanceQuestion(String(question)));
      if(!direct&&!capabilities.capabilities[kind].ready)throw new HttpError(503,kind==='research'?'请先在本地 .env 配置 DeepSeek 密钥':'链上研究需配置 DeepSeek 和至少一个链上数据源（Alchemy 或 Etherscan）');
      const config=load(),secretValues=secrets();
      let materials:TextInput[]|undefined;
      if(attachments||body.texts!==undefined){
        if(sessionId){
          const previous=await new ResearchStore(base,String(sessionId)).loadLatest();
          if(previous?.sources.length)throw new HttpError(409,'请新建研究以更换已有材料。');
          if(active||importing||equity?.busy)throw new HttpError(409,'已有查询正在执行');
        }
        const reading=new AbortController();importing=reading;
        const abort=()=>reading.abort();
        res.once('close',abort);
        try{
          materials=await importMaterials(body.texts===undefined?[]:body.texts,attachments?body.files:[],reading.signal);
          reading.signal.throwIfAborted();
          createTextEvidence('s_validation',redact(materials,secretValues) as TextInput[],new Date());
        }catch(error){
          if(error instanceof MaterialError)throw new HttpError(error.status,error.message);
          throw new HttpError(400,'请检查标题和内容。粘贴文本合计最多 16000 字节，每份 64 段。全部材料提取后最多 512 KiB、1200 个片段，请拆分后重试。');
        }finally{res.off('close',abort);importing=undefined;}
      }
      const safe=(text:string)=>String(redact(text,secretValues));
      const questionText=resume?'恢复上一次运行':safe(String(question).trim());
      const accepted=db.accept({kind,...(sessionId?{sessionId:String(sessionId)}:{}),title:questionText.slice(0,100),question:questionText,date:new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai'}).format(new Date()),...(resume?{resumeOf:String(resumeRunId)}:{})});
      const controller=new AbortController(),running={id:accepted.jobId,controller,task:undefined as Promise<void>|undefined};active=running;
      send(res,202,accepted);
      running.task=(async()=>{
        try {
          const onEvent=(event:{type:string;[key:string]:unknown})=>{
            if(!allowWrites)throw Error('Service stopped');
            try{if(typeof event.runId==='string')db.bindRun(accepted.jobId,event.runId);db.progress(accepted.jobId,{type:event.type,...(typeof event.name==='string'?{name:safe(event.name).slice(0,100)}:{})});}
            catch(error){controller.abort(new Error('Durable Web recording failed'));throw error;}
          };
          const common={input:resume?'':String(question).trim(),sessionId:accepted.sessionId,...(resume?{resumeRunId:String(resumeRunId)}:{}),outputDirectory:base,signal:controller.signal,secrets:secretValues,onEvent};
          await dispatchTask<void>(kind,{research:async()=>{
            const result=await(options.runResearch??runResearch)({...common,...(materials?{texts:materials}:{}),request:options.runResearch?async()=>{throw Error('Injected runner must provide its own model');}:createDeepSeekRequest(config)});
            if(allowWrites)db.finishResearch(accepted.jobId,redact(result,secretValues) as ResearchResult);
          },ethereum:async()=>{
            const result=await(options.run??runAgent)({...common,fastBalance:!options.run||!capabilities.configured.deepseek,config:config.chain,request:options.run||direct?async()=>{throw Error('Injected runner must provide its own model');}:createDeepSeekRequest(config)});
            if(allowWrites)db.finish(accepted.jobId,redact(result,secretValues) as RunResult);
          }});
        } catch {
          controller.abort();
          if(allowWrites){try{db.fail(accepted.jobId,'本地运行初始化或记录保存失败，请检查配置与证据目录。');}catch{initError='本地会话记录无法保存，查询已停止。请保留数据并检查存储目录后重启服务。';}}
        } finally {if(active===running)active=undefined;}
      })();
      return;
    }
    const cancellation=/^\/api\/runs\/(j_[a-zA-Z0-9_-]+)\/cancel$/.exec(url.pathname);
    if(req.method==='POST'&&cancellation) {
      if(!db.get(cancellation[1]!))throw new HttpError(404,'运行不存在');
      const requested=active?.id===cancellation[1];if(requested)active!.controller.abort(new Error('User cancelled'));return send(res,200,{requested});
    }
    const researchEvidence=/^\/api\/research-evidence\/(j_[a-zA-Z0-9_-]+)\/(e_[a-zA-Z0-9_-]+)$/.exec(url.pathname);
    if(req.method==='GET'&&researchEvidence){
      const job=db.get(researchEvidence[1]!);const ref=db.researchRefs(researchEvidence[1]!).find(e=>e.evidenceId===researchEvidence[2]);
      if(!job||job.kind!=='research'||!job.runId||!ref)throw new HttpError(404,'该研究未引用此证据');
      try{const result=await new ResearchStore(base,job.sessionId).loadSummary(job.runId),evidence=result.evidence.find(e=>e.id===ref.evidenceId);if(!evidence||createHash('sha256').update(JSON.stringify(evidence)).digest('hex')!==ref.hash)throw Error();const source=result.sources.find(s=>s.id===evidence.sourceId);return send(res,200,clean({source,evidence}));}
      catch{throw new HttpError(404,'证据缺失或校验失败，请检查本地原始记录');}
    }
    const evidence=/^\/api\/evidence\/(j_[a-zA-Z0-9_-]+)\/(q_[a-zA-Z0-9_-]+)$/.exec(url.pathname);
    if(req.method==='GET'&&evidence) {
      const job=db.get(evidence[1]!),ref=db.refs(evidence[1]!).find(q=>q.queryId===evidence[2]);if(!job||!ref)throw new HttpError(404,'该运行未引用此证据');
      let q;try{q=await loadEvidence(base,job,ref);}catch{throw new HttpError(404,'此证据缺失、已改变或无法通过校验，请检查本地原始记录。');}
      const rawOffset=url.searchParams.get('offset')??'0';if(!/^\d{1,6}$/.test(rawOffset))throw new HttpError(400,'无效分页');const offset=Number(rawOffset);
      const rows=q.kind==='list_asset_transfers'?[...(q.data.incoming?.transfers??[]),...(q.data.outgoing?.transfers??[])]:q.kind==='list_normal_transactions'?q.data.transactions??[]:[];
      const allowed=['id','hash','blockNumber','timestamp','from','to','direction','category','asset','rawValue','decimalsHex','tokenAddress','valueWei','wei','eth','failed','isError','conflictingDuplicate'];
      const records=rows.slice(offset,offset+10).map((row:Record<string,unknown>)=>Object.fromEntries(allowed.filter(key=>Object.hasOwn(row,key)).map(key=>[key,row[key]])));
      return send(res,200,clean({query:publicQuery(q),records,offset,total:rows.length,nextOffset:offset+records.length<rows.length?offset+records.length:null,ensResolutions:job.run?.ensResolutions??[]}));
    }
    throw new HttpError(404,'接口不存在');
  }
  return Object.assign(server,{ready,shutdown});
}
