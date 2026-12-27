import { useEffect, useRef, useState } from 'react';
import { discoveryApi, parseDiscoverySymbols, selectedDiscoverySymbols, universePayload, draftThesis, thesisPayload, citationDocumentId, isDiscoveryRunning, DISCOVERY_METRICS } from './discovery-api.js';
import './discovery.css';
import ObservationWorkspace from './ObservationWorkspace.jsx';

const STATUS = { loading:'进行中',completed:'已完成',partial:'部分完成',failed:'失败',cancelled:'已取消',interrupted:'已中断',exhausted:'预算耗尽' };
const IMPACT = { strengthened:'支持增强',weakened:'支持减弱',mixed:'证据混合',unchanged:'无实质变化',insufficient:'证据不足' };
const SCOPE = { company:'总公司',segment:'业务分部','ai-product':'AI 产品',unknown:'暴露程度未知' };
const STAGE = { trial:'产品试用',adoption:'付费采用',revenue:'收入兑现',profit:'利润扩张' };
const CHECK = { checked:'已检查',unchanged:'已检查 · 未变化',partial:'部分覆盖',unavailable:'无法读取','not-checked':'本轮未检查' };
const CHANGE = { 'new-period':'新增报告期',restatement:'同期间重述／纠正',missing:'资料缺失',unchanged:'无变化','not-comparable':'口径不可比' };
const RESULT = { met:'条件满足','not-met':'条件未满足',unknown:'不可判断',manual:'需人工判断' };
const dt = value => /^\d{4}-\d{2}-\d{2}$/.test(value??'') ? `${value}（仅日期）` : value && Number.isFinite(new Date(value).getTime()) ? new Date(value).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false}) : '未取得';
const lines = text => text.split('\n').map(s => s.trim()).filter(Boolean);
const clone = value => structuredClone(value);
const documentSource = doc => doc.sourceKind==='sec'?'SEC 原始披露':doc.sourceKind==='alpha-vantage'?'Alpha Vantage 电话会文字稿':doc.form==='PDF'?'公司官方 PDF':'公司官方披露';
const safeUrl = value => { try { const u=new URL(value);return u.protocol === 'https:' && !u.username && !u.password ? u.href : null; } catch {return null;} };
function SourceLink({ url, children='查看来源 ↗' }) { const href=safeUrl(url);return href ? <a href={href} target="_blank" rel="noreferrer">{children}</a> : <span className="eq-muted">来源链接不可用</span>; }
function TextList({ items=[], empty='尚未列出；不表示风险已排除。' }) {return items.length ? <ul>{items.map((text,i)=><li key={i}>{text}</li>)}</ul> : <p className="eq-muted">{empty}</p>;}
function Citations({ items=[], open }) {return <div className="ds-citations">{items.map((c,i)=><button className="eq-link ds-citation" key={`${c.chunkId}-${i}`} onClick={()=>open(c)}><span>原文引用 · {c.chunkId}</span><q>{c.quote}</q></button>)}</div>;}
function Claims({ claims=[], open, empty }) {return claims.length ? claims.map((claim,i)=><div className="ds-claim" key={i}><div className="ds-tags"><span>{claim.kind === 'issuer-claim' ? '公司披露／公司主张' : '模型分析'}</span><span>{SCOPE[claim.scope] ?? '范围未知'}</span></div><p>{claim.text}</p><Citations items={claim.citations} open={open}/></div>) : <p className="eq-muted">{empty}</p>;}

function CatalogEditor({ universe, themes, busy, save, close }) {
  const [members,setMembers]=useState(()=>clone(universe.members)), [input,setInput]=useState(''), [error,setError]=useState('');
  const update=(index,patch)=>setMembers(old=>old.map((m,i)=>i===index?{...m,...patch}:m));
  const source=(index,sourceIndex,patch)=>update(index,{sources:members[index].sources.map((s,i)=>i===sourceIndex?{...s,...patch}:s)});
  function add() {try {const codes=parseDiscoverySymbols(input);const added=codes.filter(symbol=>!members.some(m=>m.symbol===symbol));if(members.length+added.length>30)throw Error('发现目录最多 30 家。');setMembers([...members,...added.map(symbol=>({symbol,name:'',themes:[themes[0].id],sources:[],verification:'pending'}))]);setInput('');setError('');}catch(e){setError(e.message);}}
  async function submit(event) {event.preventDefault();try {const body=universePayload(universe.version,members);if(await save(body))close();}catch(e){setError(e.message);}}
  return <form className="eq-card ds-editor" onSubmit={submit}><div className="ds-card-heading"><h2>编辑发现目录 · 基于 v{universe.version}</h2><button className="eq-button" type="button" onClick={close}>关闭</button></div><p className="eq-muted">最多 30 家；修改保存为新目录版本。身份与来源归属需重新核验，保存不刷新供应商数据、不调用模型。</p><div className="eq-inline"><input aria-label="添加目录股票代码" value={input} onChange={e=>setInput(e.target.value)} placeholder="输入准确股票代码"/><button className="eq-button" type="button" onClick={add}>添加公司</button></div>
    {members.map((member,index)=><fieldset className="ds-member" key={member.symbol}><legend>{member.symbol} · {member.verification==='verified'?'已核验记录':'待核验'}</legend><div className="eq-inline"><label>公司名称<input value={member.name??''} maxLength={200} onChange={e=>update(index,{name:e.target.value})}/></label><button type="button" className="eq-link" onClick={()=>setMembers(members.filter((_,i)=>i!==index))}>移除 {member.symbol}</button></div><div className="ds-tags">{themes.map(t=><label key={t.id}><input type="checkbox" checked={member.themes.includes(t.id)} onChange={e=>update(index,{themes:e.target.checked?[...member.themes,t.id]:member.themes.filter(x=>x!==t.id)})}/>{t.label}</label>)}</div>
      {member.sources.map((s,si)=><div className="ds-source-editor" key={si}><div className="eq-inline"><label>入口类型<select value={s.kind} onChange={e=>source(index,si,{kind:e.target.value})}><option value="document">固定文档／页面</option><option value="index">官方公告索引</option><option value="pdf">官方 PDF</option></select></label><span className="eq-muted">{s.verification==='verified'?'来源已核验':'来源待核验'}</span><button type="button" className="eq-link" onClick={()=>update(index,{sources:member.sources.filter((_,i)=>i!==si)})}>移除来源</button></div><label>精确 HTTPS URL<input type="url" required value={s.url} onChange={e=>source(index,si,{url:e.target.value,verification:'pending'})}/></label><div className="eq-inline"><label>允许路径前缀<input required value={s.pathPrefix} onChange={e=>source(index,si,{pathPrefix:e.target.value,verification:'pending'})}/></label>{s.kind==='index'&&<label>索引页数上限<select value={s.maxPages??1} onChange={e=>source(index,si,{maxPages:Number(e.target.value)})}><option value={1}>1 页</option><option value={2}>2 页</option></select></label>}</div><p className="eq-muted">允许域名仅由 URL 自动取得；每公司最多 5 个登记来源。变更后由服务端重新核验。</p></div>)}
      <button type="button" className="eq-link" disabled={member.sources.length>=5} onClick={()=>update(index,{sources:[...member.sources,{id:`source-${Date.now()}`,kind:'document',url:'',pathPrefix:'/',maxPages:1,verification:'pending'}]})}>＋ 登记官方来源</button>
    </fieldset>)}
    {error&&<p role="alert" className="eq-error">{error}</p>}<button className="eq-primary" disabled={busy || members.some(m=>!m.themes.length)}>保存目录版本</button>
  </form>;
}

function CitationEditor({ label, items, setItems, open }) {return <fieldset className="ds-member"><legend>{label}</legend>{items.map((c,i)=><div className="ds-citation-edit" key={i}><label>片段 ID<input value={c.chunkId} required onChange={e=>setItems(items.map((x,j)=>j===i?{...x,chunkId:e.target.value}:x))}/></label><label>原文引文<textarea value={c.quote} required onChange={e=>setItems(items.map((x,j)=>j===i?{...x,quote:e.target.value}:x))}/></label><div className="eq-inline"><button type="button" className="eq-link" onClick={()=>open(c)}>核对原文</button><button type="button" className="eq-link" onClick={()=>setItems(items.filter((_,j)=>j!==i))}>移除此引用</button></div></div>)}<button type="button" className="eq-link" onClick={()=>setItems([...items,{chunkId:'',quote:''}])}>＋ 添加已有证据引用</button></fieldset>;}

function ThesisEditor({ initial, expectedVersion=0, proposalId, themes, busy, save, close, open }) {
  const [draft,setDraft]=useState(()=>clone(initial)),[confirmed,setConfirmed]=useState(false),[error,setError]=useState('');
  function patch(change) {setDraft(old=>({...old,...change}));setConfirmed(false);}
  function condition(index,change) {patch({conditions:draft.conditions.map((c,i)=>i===index?{...c,...change}:c)});}
  async function submit(event) {event.preventDefault();try{const body=thesisPayload(draft,confirmed,expectedVersion);if(await save(proposalId ? {decision:'accept',expectedVersion,edited:body.input}:body,proposalId))close();}catch(e){setError(e.message);}}
  return <form className="eq-card ds-editor" onSubmit={submit}><div className="ds-card-heading"><h2>{proposalId?'编辑复核建议':'研究观点草稿'}</h2><button className="eq-button" type="button" onClick={close}>关闭草稿</button></div><p className="eq-muted">草稿尚未确认。支持与反对证据须引用本机已有片段，未知项将随观点版本保留。</p><label>标题<input required value={draft.title} onChange={e=>patch({title:e.target.value})}/></label><label>判断内容<textarea required value={draft.statement} onChange={e=>patch({statement:e.target.value})}/></label><div className="eq-inline"><label>研究主题<select value={draft.theme} onChange={e=>patch({theme:e.target.value})}>{themes.map(t=><option key={t.id} value={t.id}>{t.label}</option>)}</select></label><label>观察区间<select value={draft.horizonMonths} onChange={e=>patch({horizonMonths:Number(e.target.value)})}><option value={12}>12 个月</option><option value={24}>24 个月</option></select></label></div><p className="eq-muted">公司范围：{draft.symbols.join('、')} · 来源任务 {draft.sourceJobId}</p>
    <CitationEditor label="支持证据" items={draft.support} setItems={support=>patch({support})} open={open}/><CitationEditor label="反对证据" items={draft.opposing} setItems={opposing=>patch({opposing})} open={open}/><label>证据缺口（每行一项）<textarea value={draft.gaps.join('\n')} onChange={e=>patch({gaps:lines(e.target.value)})}/></label><label>解除旧缺口的理由（有新增证据或用户判断时填写）<textarea value={draft.gapResolutionReason??''} onChange={e=>patch({gapResolutionReason:e.target.value})}/></label><label>下一检查节点<input required value={draft.nextCheck} onChange={e=>patch({nextCheck:e.target.value})}/></label><label>什么情况会削弱或使判断失效<textarea required value={draft.invalidation} onChange={e=>patch({invalidation:e.target.value})}/></label>
    <fieldset className="ds-member"><legend>验证条件</legend>{draft.conditions.map((c,index)=><div className="ds-condition" key={c.id}><div className="eq-inline"><label>条件类型<select value={c.kind} onChange={e=>condition(index,e.target.value==='manual'?{kind:'manual',field:undefined,op:undefined,value:undefined,period:undefined,symbol:undefined}:{kind:'metric',field:'revenueGrowth',op:'gte',value:0,period:'',symbol:draft.symbols[0]})}><option value="manual">人工判断</option><option value="metric">可计算指标</option></select></label><button type="button" className="eq-link" onClick={()=>patch({conditions:draft.conditions.filter((_,i)=>i!==index)})}>移除条件</button></div><label>检查事项<textarea required value={c.description} onChange={e=>condition(index,{description:e.target.value})}/></label>{c.kind==='metric'&&<><div className="ds-condition-grid"><label>证券<select required value={c.symbol??''} onChange={e=>condition(index,{symbol:e.target.value})}><option value="">明确选择公司</option>{draft.symbols.map(symbol=><option key={symbol}>{symbol}</option>)}</select></label><label>指标<select value={c.field??'revenueGrowth'} onChange={e=>condition(index,{field:e.target.value})}>{Object.entries(DISCOVERY_METRICS).map(([field,label])=><option key={field} value={field}>{label}</option>)}</select></label><label>比较符<select value={c.op??'gte'} onChange={e=>condition(index,{op:e.target.value})}>{[['gt','>'],['gte','≥'],['lt','<'],['lte','≤']].map(([op,label])=><option key={op} value={op}>{label}</option>)}</select></label><label>阈值<input type="number" required step="any" value={Number.isFinite(c.value)?c.value:''} onChange={e=>condition(index,{value:e.target.value===''?null:Number(e.target.value)})}/></label></div><label>准确报告期间／指标期间<input required value={c.period??''} onChange={e=>condition(index,{period:e.target.value})} placeholder="填写与证据指标一致的期间"/></label><p className="eq-muted">阈值使用指标原单位；缺失、证券不明确或期间不匹配时为不可判断。</p></>}</div>)}<button type="button" className="eq-link" onClick={()=>patch({conditions:[...draft.conditions,{id:`condition-${Date.now()}`,kind:'manual',description:''}]})}>＋ 添加检查条件</button></fieldset>
    <label className="ds-confirm"><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/>我已核对观点、证据、观察区间及检查条件，确认保存此版本。</label>{error&&<p className="eq-error" role="alert">{error}</p>}<button className="eq-primary" disabled={busy||!confirmed}>{proposalId?'确认接受修改并保存新版本':'确认保存研究观点'}</button>
  </form>;
}

function JobDetails({ job, busy, cancel, resume }) {return <section className="eq-card ds-job" aria-live={job.status==='loading'?'polite':undefined}><div className="ds-card-heading"><strong>{{refresh:'数据更新',scan:'主题扫描',review:'观点复核',explore:'观察研究'}[job.kind]} · {STATUS[job.status]??job.status}</strong><span className="eq-muted">{dt(job.createdAt)}</span></div><p>本轮范围：{job.symbols?.join('、')||'无'} · 已完成 {job.completed?.join('、')||'尚无'} · 剩余 {job.remaining?.join('、')||'无'}</p><p className="eq-run-counts">模型 {job.counts?.modelRequests??0} · 工具 {job.counts?.toolCalls??0} · 数据请求 {job.counts?.dataHttpRequests??0} · {((job.counts?.elapsedMs??0)/1000).toFixed(1)} 秒 · Token {job.tokenUsage?.totalTokens??0}{job.tokenUsage?.unknownRequests>0&&`（${job.tokenUsage.unknownRequests} 次用量未知）`}</p>{job.errors?.map((e,i)=><p className="eq-error" key={i}>{e.symbol}：{e.code}</p>)}{job.error&&<p className="eq-error">{job.error}</p>}{job.gaps && <TextList items={job.gaps} empty="本轮未额外列出缺口，请结合实际完成范围判断。"/>}{job.checks?.length>0&&<details><summary>实际来源检查 · {job.checks.length} 项</summary>{job.checks.map((c,i)=><div className="ds-source-check" key={`${c.sourceId}-${i}`}><b>{c.symbol} · {CHECK[c.status]??c.status}</b><p>{c.reason}</p><p className="eq-muted">检查时间 {dt(c.checkedAt)} · 文档 {c.documentIds?.length??0} 份</p><SourceLink url={c.url}/></div>)}</details>}<div className="eq-inline">{job.status==='loading'&&<button className="eq-button" disabled={busy} onClick={()=>cancel(job.id)}>取消本轮</button>}{job.resumable&&job.status!=='loading'&&<button className="eq-button" disabled={busy} onClick={()=>resume(job.id)}>显式恢复此任务</button>}</div></section>;}

function OpportunityCard({ opportunity:o, job, theme, open, draft, handoff, busy }) {return <article className="eq-card ds-opportunity"><div className="ds-tags"><span>{theme}</span><span>商业阶段：{STAGE[o.stage]??o.stage}（分析标签）</span></div><h3>{o.title}</h3><h4>变化与传导机制</h4><p>{o.mechanism}</p><h4>为什么现在研究</h4><p>{o.whyNow}</p><h4>支持证据</h4><Claims claims={o.support} open={open} empty="本轮未找到足够支持证据。"/><h4>反对证据</h4><Claims claims={o.opposing} open={open} empty="本轮未找到反对证据，不代表风险已排除。"/><h4>明确未知与缺口</h4><TextList items={o.gaps}/><h4>候选公司及受益机制</h4>{o.candidates.map((c,i)=><div className="ds-candidate" key={`${c.symbol}-${i}`}><div><b>{c.symbol}</b><p>{c.role}</p><small>{SCOPE[c.exposure]}</small></div><button className="eq-button" disabled={busy} onClick={()=>handoff(job.id,o.id,c.symbol)}>进入公司研究</button></div>)}<h4>未来 12–24 个月验证事项</h4><TextList items={o.checks}/><p>下一节点：{o.nextCheck}</p><p>削弱／失效条件：{o.invalidation}</p><p className="eq-muted">本轮授权覆盖：{job.symbols?.join('、')} · 分析版本 {job.id} · {dt(job.createdAt)}。引用的原始发布日期与获取时间可点开查看。</p><button className="eq-button" disabled={busy} onClick={()=>draft(job,o)}>建立观点草稿</button></article>;}

function ThesisDetails({ thesis:t, open }) {return <div className="ds-thesis-details"><p>{t.statement}</p><p className="eq-muted">{t.symbols.join('、')} · {t.horizonMonths} 个月 · 用户已确认 v{t.version} · {dt(t.createdAt)}</p><h4>支持证据</h4><Citations items={t.support} open={open}/><h4>反对证据</h4>{t.opposing.length?<Citations items={t.opposing} open={open}/>:<p className="eq-muted">未列出反对证据，不表示风险已排除。</p>}<h4>保留缺口</h4><TextList items={t.gaps}/><h4>检查条件</h4><TextList items={t.conditions.map(c=>`${c.kind==='manual'?'人工判断':`${c.symbol??'证券未指定'} · ${DISCOVERY_METRICS[c.field]??c.field} ${{gt:'>',gte:'≥',lt:'<',lte:'≤'}[c.op]} ${c.value} · ${c.period}`}：${c.description}`)}/><p>下一节点：{t.nextCheck}</p><p>削弱／失效条件：{t.invalidation}</p>{t.gapResolutionReason&&<p>缺口解除理由：{t.gapResolutionReason}</p>}</div>;}

export default function DiscoveryApp({ onCompany, observationProps, view='discover' }) {
  const scanPanel = useRef(null);
  function prepareScan(original) {
    setQuestion(original);
    setSelected([]);
    setTheme('');
    scanPanel.current.open = true;
    scanPanel.current.scrollIntoView({block:'start'});
  }
  const [state,setState]=useState(null),[error,setError]=useState(''),[notice,setNotice]=useState(''),[pending,setPending]=useState(false);
  const [selected,setSelected]=useState([]),[theme,setTheme]=useState(''),[question,setQuestion]=useState(''),[catalog,setCatalog]=useState(null),[editor,setEditor]=useState(null),[evidence,setEvidence]=useState(null),[history,setHistory]=useState(null);
  const mounted=useRef(false),timer=useRef(),evidenceVersion=useRef(0),historyVersion=useRef(0),inFlight=useRef(false),evidencePanel=useRef(null),editorPanel=useRef(null),historyPanel=useRef(null);
  const busy=pending||isDiscoveryRunning(state), themes=state?.themes??[], members=state?.universe?.members??[];
  const reader = useRef(null);
  async function refresh(previous) {
    clearTimeout(timer.current);
    reader.current?.abort();
    const controller = new AbortController();
    reader.current = controller;
    const { signal } = controller;
    try {
      const value = previous ? await discoveryApi.poll(previous, signal) : await discoveryApi.state(signal);
      if (signal.aborted) return;
      setState(value);
      setError('');
      if (previous?.universe !== value.universe)
        setSelected(old => old.filter(s => value.universe.members.some(m => m.symbol === s)));
      if (isDiscoveryRunning(value)) timer.current = setTimeout(() => refresh(value), 1500);
    } catch (e) {
      if (!signal.aborted) setError(e.message);
    }
  }
  useEffect(() => {
    mounted.current = true;
    refresh();
    return () => {
      mounted.current = false;
      reader.current?.abort();
      clearTimeout(timer.current);
      evidenceVersion.current++;
      historyVersion.current++;
    };
  }, []);
  useEffect(()=>{if(evidence?.loading)evidencePanel.current?.scrollIntoView({block:'start'});},[evidence?.loading,evidence?.id,evidence?.chunkId]);
  useEffect(()=>{if(editor)editorPanel.current?.scrollIntoView({block:'start'});},[editor]);
  useEffect(()=>{if(history?.loading)historyPanel.current?.scrollIntoView({block:'start'});},[history?.loading,history?.id]);
  async function action(fn, message) {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    setNotice('');
    try {
      const result = await fn();
      if (mounted.current) {
        if (message) setNotice(message);
        await refresh(result?.jobId || result?.requested ? state : undefined);
      }
      return result ?? true;
    } catch (e) {
      if (mounted.current) setNotice(e.message);
      return null;
    } finally {
      inFlight.current = false;
      if (mounted.current) setPending(false);
    }
  }
  async function run(kind) {try{const symbols=selectedDiscoverySymbols(selected,kind==='refresh'?5:10);if(kind==='scan'&&symbols.some(symbol=>!state.companies?.some(c=>c.symbol===symbol&&c.documents?.length)))throw Error('主题扫描只能选择已有缓存披露正文的公司；请先显式更新缺失资料。');await action(()=>discoveryApi[kind]({symbols,...(kind==='scan'&&question.trim()?{question:question.trim()}:{})}),kind==='refresh'?'数据更新已提交。下一批需要再次选择并点击。':'主题扫描已提交；仅读取本轮明确选择的缓存公司。');}catch(e){setNotice(e.message);}}
  async function openDocument(id,query='',offset=0,chunkId) {const version=++evidenceVersion.current;setEvidence({id,query,chunkId,loading:true});try{const data=await discoveryApi.document(id,query,offset);if(mounted.current&&version===evidenceVersion.current)setEvidence({id,query,chunkId,...data});}catch(e){if(mounted.current&&version===evidenceVersion.current)setEvidence({id,query,chunkId,error:e.message});}}
  function openCitation(citation) {const id=citationDocumentId(citation.chunkId);if(!id){setNotice('引用缺少有效文档片段定位。');return;}openDocument(id,citation.quote,0,citation.chunkId);}
  async function openHistory(id) {const version=++historyVersion.current;setHistory({id,loading:true});try{const data=await discoveryApi.thesis(id);if(mounted.current&&version===historyVersion.current)setHistory({id,...data});}catch(e){if(mounted.current&&version===historyVersion.current)setHistory({id,error:e.message});}}
  async function handoff(jobId,opportunityId,symbol) {const data=await action(()=>discoveryApi.handoff({jobId,opportunityId,symbol}));if(data&&mounted.current)onCompany?.(data);}
  const active=state?.activeJob, scanJobs=(state?.jobs??[]).filter(j=>j.kind==='scan' && j.id!==active?.id);
  const thesisVersions=state?.theses??[], latest=[...new Map([...thesisVersions].sort((a,b)=>b.version-a.version).map(t=>[t.id,t])).keys()].map(id=>thesisVersions.filter(t=>t.id===id).sort((a,b)=>b.version-a.version)[0]);
  const coverage=state?.coverage;
  const coveragePanel=state&&<><div className="eq-summary-row ds-coverage">{[['目录公司',coverage?.catalog??members.length],['已核验证券',coverage?.verified??0],['有正文证据',coverage?.withEvidence??0],['准备状态',coverage?.prepared?'已准备':'待准备']].map(([label,value])=><div key={label}><span>{label}</span><strong>{value}</strong></div>)}</div><p className="eq-muted">目录 v{state.universe?.version} · {dt(state.universe?.createdAt)} · 当前选中 {selected.length} 家。{coverage?.prepared?'有限范围准备已满足。':'准备要求：至少 5 家已核验证券、3 家有可定位 AI 应用证据、覆盖 2 类主题；实际结果以上方统计与来源为准。'}主题已覆盖：{Array.isArray(coverage?.themesReady)?coverage.themesReady.map(t=>themes.find(x=>x.id===t)?.label??t).join('、')||'尚无':coverage?.themesReady??'尚无'}。</p><p className="eq-muted">浏览与筛选只读本机记录。目录分类不代表已验证受益，不提供收益排名或交易执行。</p>
      {(!state.configured?.fmp||!state.configured?.sec||!state.configured?.deepseek)&&<p className="eq-config-note">尚未配置：{[!state.configured?.fmp&&'FMP 个股',!state.configured?.sec&&'SEC 联系标识',!state.configured?.deepseek&&'DeepSeek 分析'].filter(Boolean).join('、')}。已配置也不代表免费权限与来源已验证；已有记录仍可浏览。</p>}
  </>;
  return <div className="discovery-app">
    {view==='theses'&&<div className="eq-section-heading"><div><p className="eq-eyebrow">有限覆盖 · 本机长期研究</p><h1>研究观点</h1><p className="eq-subtitle">主题 → 候选公司 → 用户确认的观点 → 显式复核</p></div><button className="eq-button" disabled={pending} onClick={()=>action(()=>Promise.resolve(),'已读取本机状态。')}>读取本机状态</button></div>}
    {error&&<p className="eq-error eq-banner" role="alert">{error}</p>}{notice&&<div className="eq-notice" role="status">{notice}<button aria-label="关闭发现提示" onClick={()=>setNotice('')}>×</button></div>}{!state&&!error&&<div className="eq-empty">正在读取本机发现记录…</div>}
    {state&&<>
      {coverage?.warning&&<p className="eq-warning" role="status">{coverage.warning}</p>}
      {active && (active.kind!=='explore' || view!=='discover') && <JobDetails job={active} busy={pending} cancel={id=>action(()=>discoveryApi.cancel(id),'取消请求已提交，已完成资料保留。')} resume={id=>action(()=>discoveryApi.resume(id),'已显式恢复该任务。')}/>}
      {view==='discover' && <>
        <ObservationWorkspace
          {...observationProps}
          api={discoveryApi}
          action={action}
          activeJob={active}
          state={state}
          busy={busy}
          pending={pending}
          onScan={prepareScan}
          clearNotice={()=>setNotice('')}
        />
        <details className="ob-scan" ref={scanPanel}>
          <summary><span>按公司扫描</span><small>从已有目录选择公司</small></summary>
          {coveragePanel}
          <section className="eq-card"><div className="ds-card-heading"><h2>明确本轮研究范围</h2><button className="eq-button" disabled={busy} onClick={()=>setCatalog(clone(state.universe))}>编辑目录与官方来源</button></div><div className="ds-tags"><button aria-pressed={!theme} onClick={()=>setTheme('')}>全部主题</button>{themes.map(t=><button key={t.id} aria-pressed={theme===t.id} onClick={()=>setTheme(theme===t.id?'':t.id)}>{t.label}</button>)}</div><p className="eq-muted">筛选不改变已选范围。更新每次最多 5 家；分析每次最多 10 家，只用已有缓存；不会自动续跑下一批。{state.configured?.alphaVantage&&' 更新可补取已核验财季的电话会正文。'}</p><div className="eq-inline"><button className="eq-link" onClick={()=>setSelected([])}>清空选择</button><span className="eq-muted">已选：{selected.join('、')||'尚无'}</span></div>
        {members.filter(m=>!theme||m.themes.includes(theme)).map(member=>{const company=state.companies?.find(c=>c.symbol===member.symbol);return <details className="ds-company" key={member.symbol}><summary><label onClick={e=>e.stopPropagation()}><input type="checkbox" checked={selected.includes(member.symbol)} onChange={e=>{if(e.target.checked&&selected.length>=10){setNotice('单次最多选择 10 家；请先取消其他公司。');return;}setSelected(e.target.checked?[...selected,member.symbol]:selected.filter(s=>s!==member.symbol));}}/>{member.symbol} {member.name}</label><span>{member.verification==='verified'?'证券已核验':'证券待核验'} · 正文 {company?.documents?.length??0} 份</span></summary><p className="eq-muted">主题：{member.themes.map(id=>themes.find(t=>t.id===id)?.label??id).join('、')} · 快照获取 {dt(company?.fetchedAt)}</p>{member.sources.map(s=><p className="ds-source-check" key={s.id}>{s.kind==='index'?'公告索引':s.kind==='pdf'?'官方 PDF':'固定页面'} · {s.verification==='verified'?'来源已核验':'来源待核验'} · 路径 {s.pathPrefix} · 上限 {s.maxPages??1} 页<br/><SourceLink url={s.url}/></p>)}{company?.documents?.map(d=><button className="eq-link ds-document-link" key={d.id} onClick={()=>openDocument(d.id)}>{d.title} · {documentSource(d)} · 发布 {dt(d.publishedAt)} · 获取 {dt(d.fetchedAt)}</button>)}{!company?.documents?.length&&<p className="eq-muted">尚无可读正文。目录元数据不等于 AI 应用证据。</p>}</details>;})}
        {!members.length&&<div className="eq-empty">发现目录为空。先登记候选公司与允许的官方来源，再明确选择更新。</div>}<label className="ds-question">待验证的问题（可选）<textarea aria-label="待验证的问题（可选）" value={question} onChange={e=>setQuestion(e.target.value)} placeholder="在已选公司的当前资料中，哪些应用方向已有商业兑现依据？"/></label><div className="eq-inline"><button className="eq-button" disabled={busy||!selected.length||selected.length>5} onClick={()=>run('refresh')}>更新所选资料（{selected.length}/5）</button><button className="eq-primary" disabled={busy||!selected.length||selected.length>10} onClick={()=>run('scan')}>分析所选缓存（{selected.length}/10）</button></div></section>
        {catalog&&<CatalogEditor key={catalog.version} universe={catalog} themes={themes} busy={busy} save={body=>action(()=>discoveryApi.universe(body),'目录版本已保存；身份和来源按服务端核验结果显示。')} close={()=>setCatalog(null)}/>}
        <h2 className="ds-section-title">主题机会 · 每轮 0–5 项</h2>{!scanJobs.length&&<div className="eq-empty">尚无主题扫描。资料不足时保持待准备状态，扫描也允许没有可支持的机会。</div>}{scanJobs.map(job=><section className="ds-scan" key={job.id}><details><summary>分析版本 {job.id} · {STATUS[job.status]} · {dt(job.createdAt)} · 范围 {job.symbols?.join('、')}</summary><JobDetails job={job} busy={busy} cancel={id=>action(()=>discoveryApi.cancel(id))} resume={id=>action(()=>discoveryApi.resume(id))}/></details>{themes.filter(t=>!theme||t.id===theme).map(t=><div key={t.id}>{job.opportunities?.filter(o=>o.theme===t.id).map(o=><OpportunityCard key={o.id} opportunity={o} job={job} theme={t.label} open={openCitation} busy={busy} handoff={handoff} draft={(j,op)=>setEditor({initial:draftThesis(j,op)})}/>)}</div>)}{job.status!=='loading'&&!job.opportunities?.length&&<p className="eq-muted">本轮未形成有足够证据支持的机会；请查看覆盖范围、错误与缺口。</p>}</section>)}
        </details>
      </>}
      {view==='theses'&&coveragePanel}
      {view==='theses'&&<><p className="eq-muted">仅展示用户确认的观点版本。更新资料后点击手动复核；建议不会覆盖旧观点。</p>{!latest.length&&<div className="eq-empty">尚无已确认观点。可在 AI 应用发现的机会中建立草稿，核对后明确确认。</div>}{latest.map(t=><article className="eq-card" key={t.id}><div className="ds-card-heading"><h2>{t.title}</h2><span>v{t.version} · 已确认</span></div><ThesisDetails thesis={t} open={openCitation}/><div className="eq-inline"><button className="eq-button" disabled={busy} onClick={()=>action(async()=>{const result=await discoveryApi.review({thesisId:t.id,version:t.version});if(result.unchanged)setNotice('本次已取得的证据与观点版本相同，无需生成新的复核分析。');return result;})}>手动复核当前证据</button><button className="eq-link" onClick={()=>openHistory(t.id)}>查看全部历史版本</button></div></article>)}
        {(state.proposals??[]).map(p=><article className="eq-card ds-proposal" key={p.id}><div className="ds-card-heading"><h2>复核建议 · {IMPACT[p.impact]??p.impact}</h2><span>{{pending:'待用户处理',accepted:'已接受',rejected:'已拒绝'}[p.status]}</span></div><p className="eq-muted">基于观点 v{p.thesisVersion} · {dt(p.createdAt)} · 新正文 {p.newDocumentIds?.length??0} 份</p><p>{p.explanation}</p><h4>确定性指标变化</h4>{p.changes.length?<ul>{p.changes.map((c,i)=><li key={i}>{c.symbol} · {DISCOVERY_METRICS[c.field]??c.field} · {CHANGE[c.kind]??c.kind}<br/><span className="eq-muted">原值 {c.previous?.value??'缺失'}（{c.previous?.period??'期间未知'}） → 新值 {c.next?.value??'缺失'}（{c.next?.period??'期间未知'}） · 差额 {c.delta??'不可比较'}</span></li>)}</ul>:<p className="eq-muted">未列出可计算的指标变化；结合正文证据判断分析变化。</p>}<h4>验证条件结果</h4><TextList items={p.conditionResults.map(c=>`${RESULT[c.status]??c.status} · ${c.id}：${c.reason}`)}/><h4>复核依据</h4><Citations items={p.citations} open={openCitation}/><h4>建议保留的缺口</h4><TextList items={p.draft.gaps}/><details><summary>查看建议观点内容</summary><p>{p.draft.title}</p><p>{p.draft.statement}</p><p>下一节点：{p.draft.nextCheck}</p><p>削弱／失效：{p.draft.invalidation}</p><p>观察 {p.draft.horizonMonths} 个月</p><h4>建议支持引用</h4><Citations items={p.draft.support} open={openCitation}/><h4>建议反对引用</h4><Citations items={p.draft.opposing} open={openCitation}/><TextList items={p.draft.conditions.map(c=>c.description)}/></details>{p.status==='pending'&&<div className="eq-inline"><button className="eq-primary" disabled={busy} onClick={()=>action(()=>discoveryApi.proposal(p.id,{decision:'accept',expectedVersion:p.thesisVersion}),'已确认复核建议；历史版本保留。')}>确认接受并保存新版本</button><button className="eq-button" disabled={busy} onClick={()=>setEditor({initial:p.draft,proposalId:p.id,expectedVersion:p.thesisVersion})}>编辑后确认</button><button className="eq-button" disabled={busy} onClick={()=>action(()=>discoveryApi.proposal(p.id,{decision:'reject',expectedVersion:p.thesisVersion}),'已拒绝建议，原观点保留。')}>拒绝此建议</button></div>}</article>)}</>}
    </>}
    {editor&&<div ref={editorPanel}><ThesisEditor key={`${editor.proposalId??editor.initial.sourceJobId}-${editor.initial.opportunityId}-${editor.expectedVersion??0}`} {...editor} themes={themes} busy={busy} open={openCitation} close={()=>setEditor(null)} save={(body,id)=>action(()=>id?discoveryApi.proposal(id,body):discoveryApi.saveThesis(body),'已保存用户确认的观点版本。')}/></div>}
    {history&&<section ref={historyPanel} className="eq-card ds-history"><div className="ds-card-heading"><h2>观点历史版本</h2><button className="eq-button" onClick={()=>{historyVersion.current++;setHistory(null);}}>关闭历史</button></div>{history.loading&&<p role="status">正在读取本机历史…</p>}{history.error&&<p className="eq-error" role="alert">{history.error}</p>}{history.versions?.map(t=><details key={t.version}><summary>v{t.version} · {dt(t.createdAt)} · {t.title}</summary><ThesisDetails thesis={t} open={openCitation}/></details>)}</section>}
    {evidence&&<section ref={evidencePanel} className="eq-card ds-evidence" aria-label="发现证据原文"><div className="ds-card-heading"><h2>证据原文与定位</h2><button className="eq-button" onClick={()=>{evidenceVersion.current++;setEvidence(null);}}>关闭原文</button></div>{evidence.loading&&<p role="status">正在读取本机正文片段…</p>}{evidence.error&&<p className="eq-error" role="alert">{evidence.error}</p>}{evidence.document&&<><h3>{evidence.document.title}</h3><p>{evidence.document.symbol} · {documentSource(evidence.document)}</p><p className="eq-muted">原始发布／披露时间 {dt(evidence.document.publishedAt)}{evidence.document.period&&` · 财季 ${evidence.document.period}`} · 获取 {dt(evidence.document.fetchedAt)}（北京时间）</p><SourceLink url={evidence.document.url}>{evidence.document.sourceKind==='alpha-vantage'?'查看供应商接口（需 Key）↗':'查看来源 ↗'}</SourceLink><p className="eq-mono">内容哈希 {evidence.document.hash}</p>{evidence.document.warnings?.map((w,i)=><p className="eq-warning" key={i}>{w}</p>)}<form className="eq-inline" onSubmit={e=>{e.preventDefault();const query=new FormData(e.currentTarget).get('query');openDocument(evidence.id,String(query));}}><input name="query" key={evidence.id+evidence.query} defaultValue={evidence.query} aria-label="正文问题检索" placeholder="检索已有正文"/><button className="eq-button">检索本机正文</button></form><p className="eq-muted">本页 {evidence.chunks?.length??0} 个片段 · 匹配共 {evidence.total??0} 个。片段检索不代表已阅读全文；提取或截断缺口以上方警告为准。</p>{evidence.chunkId&&!evidence.chunks?.some(c=>c.id===evidence.chunkId)&&<p className="eq-warning">所引片段未出现在当前检索页；可翻页或清空检索核对，不能视为已核对引文。</p>}{evidence.chunks?.map(c=><div className={`ds-chunk ${c.id===evidence.chunkId?'ds-chunk-selected':''}`} key={c.id}><p className="eq-mono">{c.id} · {c.kind} · 位置 {c.start}–{c.end}</p><pre className="eq-raw-evidence">{c.text}</pre></div>)}{evidence.nextOffset!=null&&<button className="eq-button" onClick={()=>openDocument(evidence.id,evidence.query,evidence.nextOffset,evidence.chunkId)}>读取下一页片段</button>}</>}</section>}
  </div>;
}
