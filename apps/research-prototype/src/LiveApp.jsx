import { useEffect, useRef, useState } from "react";
import {
  ArrowRight,
  ArrowCounterClockwise,
  Plus,
  List,
  User,
  Sparkle,
  X,
  FileText,
} from "@phosphor-icons/react";
import { Composer, Drawer, CopyAddress, useNarrow } from "./App.jsx";
import { ActivePlan, ResearchDepth } from "./ResearchDepth.jsx";
import { ResearchMaterials, encodeUpload } from "./ResearchMaterials.jsx";
import { ResearchResult, ResearchEvidence } from "./ResearchResult.jsx";
import { SessionBrowser } from "./SessionBrowser.jsx";
import { MemoryEntry } from "./MemoryEntry.jsx";
import { WebSources } from "./WebSources.jsx";
import { useLiveHistory } from "./useLiveHistory.js";
import { startRun, cancelRun, getEvidence, getResearchEvidence } from "./live-api.js";
const statuses = {
  loading: "正在查询",
  completed: "查询完成",
  partial: "部分结果",
  awaiting_user: "需要补充信息",
  failed: "查询失败",
  cancelled: "已取消",
  exhausted: "预算耗尽",
  interrupted: "查询已中断",
};
const short = (v) => (v?.length > 18 ? `${v.slice(0, 8)}…${v.slice(-6)}` : v);
const date = (value) =>
  new Date(value).toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour12: false,
  });
function range(q) {
  const w = q.range.timeWindow ?? q.range.requestedTimeWindow;
  if (w)
    return `${date(w.startTimestamp * 1000)} 至 ${date(
      w.endTimestamp * 1000
    )}（北京时间）`;
  return q.range.blockNumber !== undefined
    ? `区块 ${q.range.blockNumber}`
    : `区块 ${q.range.startBlock ?? "?"}–${q.range.endBlock ?? "?"}`;
}
function QueryInfo({ data, notify, loadMore }) {
  const q = data.query;
  return (
    <div className="evidence-content live-evidence">
      <div className="evidence-kicker">真实查询证据 · Ethereum Mainnet</div>
      <section>
        <h3>查询对象</h3>
        <div className="full-address">
          {q.address}
          <CopyAddress value={q.address} notify={notify} />
        </div>
        {q.contractAddress && (
          <>
            <h3>代币合约</h3>
            <div className="full-address">
              {q.contractAddress}
              <CopyAddress value={q.contractAddress} notify={notify} />
            </div>
          </>
        )}
        {data.ensResolutions.map((e) => (
          <p key={e.resolutionId} className="muted">
            {e.name} → {e.address ?? e.status}
            <br />
            解析区块 {e.blockNumber} · 当前快照绑定
          </p>
        ))}
      </section>
      <section>
        <h3>范围与完整性</h3>
        <p>{range(q)}</p>
        <p className="muted">获取时间：{date(q.fetchedAt)} · Asia/Shanghai</p>
        <p>
          {q.status === "error" ? "未取得数据，请检查下方的失败原因。" : q.kind === "get_erc20_balance"
            ? q.completeness.complete ? "该区块余额查询完成" : "已取得原始余额，代币精度未知"
            : q.completeness.complete ? "该查询声明范围已遍历完成" : "部分数据，仅覆盖已取得记录"}
        </p>
        <p className="muted">停止原因：{q.completeness.stopReason}</p>
        {q.error && (
          <p className="live-error">
            {q.error.code}：{q.error.message}
          </p>
        )}
      </section>
      {q.balance && (
        <section>
          <h3>精确余额</h3>
          <p className="full-address">{q.balance.eth} ETH</p>
          <p className="muted full-address">{q.balance.wei} wei</p>
        </section>
      )}
      {q.tokenBalance && (
        <section>
          <h3>精确代币余额</h3>
          {q.tokenBalance.decimals === null ? (
            <p>精度未知，无法换算代币数量。</p>
          ) : (
            <>
              <p className="full-address">{q.tokenBalance.amount} 代币单位</p>
              <p className="muted">精度：{q.tokenBalance.decimals}</p>
            </>
          )}
          <p className="muted full-address">{q.tokenBalance.rawBalance} 原始单位</p>
        </section>
      )}
      <section>
        <h3>来源与引用</h3>
        <p className="full-address">{q.queryId}</p>
        {q.evidenceRefs.map((ref) => (
          <p key={ref.id} className="muted full-address">
            {ref.provider} · {ref.method}
            <br />
            {ref.id}
          </p>
        ))}
      </section>
      {!!data.total && (
        <section>
          <h3>
            已取得明细（{data.records.length}/{data.total}）
          </h3>
          {data.records.map((record, i) => (
            <div
              className="live-record"
              key={`${record.id ?? record.hash}-${i}`}
            >
              {Object.entries(record).map(([key, value]) => (
                <div key={key}>
                  <span>{key}</span>
                  <p>{String(value)}</p>
                </div>
              ))}
              {typeof record.hash === "string" &&
                /^0x[0-9a-fA-F]{64}$/.test(record.hash) && (
                  <a
                    href={`https://etherscan.io/tx/${record.hash}`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    在 Etherscan 查看
                    <ArrowRight size={12} />
                  </a>
                )}
            </div>
          ))}
          {data.nextOffset !== null && (
            <button
              className="text-action"
              disabled={data.loadingMore}
              onClick={loadMore}
            >
              {data.loadingMore ? "正在读取…" : "加载更多已取得明细"}
            </button>
          )}
        </section>
      )}
      <p className="evidence-note">
        金额保留原始精度。明细以源记录为准；分页仅浏览已取得证据，不会额外查询链上历史。
      </p>
    </div>
  );
}
function LiveAnswer({ turn, open, resume, busy }) {
  if (turn.status === "loading")
    return (
      <div className="run-message" role="status">
        <div className="loading-indicator" />
        <div>
          <strong>{turn.kind === "research" ? "正在研究材料" : "正在查询真实数据"}</strong>
          <ActivePlan progress={turn.progress} />
          <p>
            {turn.progress?.some((p) => p.type === "tool_started")
              ? "正在调用只读数据工具并保存证据"
              : "正在准备查询或等待模型响应"}
          </p>
          {turn.progress
            ?.filter((p) => p.type === "tool_started")
            .slice(-3)
            .map((p, i) => (
              <p className="muted" key={i}>
                {p.name}
              </p>
            ))}
        </div>
      </div>
    );
  const r = turn.run;
  if (!r)
    return (
      <div className="state-message" role="status">
        <h2>{statuses[turn.status] ?? "连接异常"}</h2>
        <p>{turn.error ?? "未取得运行结果。"}</p>
        {turn.recovery && (
          <button className="text-action" disabled={busy} onClick={() => resume(turn.recovery)}>
            <ArrowCounterClockwise size={16} />
            恢复本轮查询
          </button>
        )}
        {turn.status === "interrupted" && !turn.recovery && (
          <p>没有通过校验的恢复检查点。你可以重新提交问题；系统不会自动重试。</p>
        )}
      </div>
    );
  if(r.kind==="research")return <ResearchResult run={r} onEvidence={(id,element)=>open(turn.id,id,element,true)} resume={resume} busy={busy}/>;
  const ids = new Map(r.queries.map((q) => [q.queryId, q]));
  return (
    <div className="answer live-answer">
      <h1>
        {r.ensResolutions?.find((e) => e.status === "resolved")?.name ??
          short(r.queries[0]?.address) ??
          "链上研究"}{" "}
        · {r.queries[0]?.kind === "get_eth_balance" ? "ETH 余额" : r.queries[0]?.kind === "get_erc20_balance" ? "ERC20 余额" : "研究结果"}
      </h1>
      <div className="coverage">
        <span className="status-badge">{statuses[r.status]}</span>
        <span>真实查询 · 以各条证据的取得时间与区块为准</span>
      </div>
      <section className="live-answer-text">
        {r.answer.split(/(q_[A-Za-z0-9_-]+)/g).map((part, i) =>
          ids.has(part) ? (
            <button
              className="citation"
              key={i}
              onClick={(e) => open(turn.id, part, e.currentTarget)}
            >
              {part}
            </button>
          ) : (
            <span key={i}>{part}</span>
          )
        )}
      </section>
      {r.queries.length > 0 && (
        <section className="sources">
          <h2>相关证据</h2>
          {r.queries.map((q, i) => (
            <button
              className="live-query-link"
              key={q.queryId}
              onClick={(e) => open(turn.id, q.queryId, e.currentTarget)}
            >
              <FileText size={16} />
              <span>
                [{i + 1}]{" "}
                {q.kind === "get_eth_balance"
                  ? "ETH 余额"
                  : q.kind === "get_erc20_balance"
                  ? "ERC20 余额"
                  : q.kind === "list_asset_transfers"
                  ? "双向转账"
                  : "普通交易"}{" "}
                · {q.status==="error"?"未取得数据":q.completeness.complete ? "范围完成" : "部分数据"}
                <small>{q.queryId}</small>
              </span>
              <ArrowRight size={16} />
            </button>
          ))}
        </section>
      )}
      {r.warnings?.map((warning, i) => (
        <p className="result-footnote" key={i}>
          {warning}
        </p>
      ))}
      <p className="result-footnote full-address">
        运行 {r.runId}
        <br />
        模型 {r.counts.models} 次 · 工具 {r.counts.tools} 次 · 数据 HTTP{" "}
        {r.counts.http} 次{r.elapsedMs!==undefined && ` · ${(r.elapsedMs/1000).toFixed(1)} 秒`}<br />
        供应商已报告 {r.tokenUsage.totalTokens} Token
        {r.tokenUsage.unknownRequests
          ? `；${r.tokenUsage.unknownRequests} 次请求用量未知`
          : ""}
      </p>
      {r.resumable && (
        <button
          className="text-action"
          disabled={busy}
          onClick={() => resume(r)}
        >
          <ArrowCounterClockwise size={16} />
          恢复本轮查询
        </button>
      )}
    </div>
  );
}
export function LiveApp({ onEquity, onDiscover, initialKind="ethereum" }) {
  const [active, setActive] = useState(null),
    [question, setQuestion] = useState(""),
    [depth,setDepth]=useState("standard"),
    [draftKind,setDraftKind]=useState(initialKind),
    [files,setFiles]=useState([]),
    [materials,setMaterials]=useState([{title:"材料1",text:""}]),
    [web,setWeb]=useState(null),
    [searching,setSearching]=useState(false),
    [sending, setSending] = useState(false),
    [nav, setNav] = useState(false),
    [panel, setPanel] = useState(null),
    [notice, setNotice] = useState("");
  const narrow = useNarrow(),
    inputRef = useRef(null),
    scroll = useRef(null),
    trigger = useRef(null),
    sequence = useRef(0),
    noticeTimer = useRef(null),
    previous = useRef({ id: null, last: null });
  const history = useLiveHistory(active);
  const { state, session, refresh, error } = history;
  useEffect(() => () => clearTimeout(noticeTimer.current), []);
  useEffect(() => {
    if (!narrow) setNav(false);
  }, [narrow]);
  const turns = session?.turns ?? [],
    loading = turns.some((t) => t.status === "loading"),
    home = !active;
  const kind=session?.kind??draftKind;
  const directOnly=kind==="ethereum" && state.configured?.alchemy && !state.configured.deepseek;
  const ready=directOnly || (state.capabilities?.[kind]?.ready??state.ready);
  const needsMaterials=kind==="research"&&!turns.at(-1)?.run?.sources?.length;
  useEffect(() => {
    if (scroll.current) {
      if (previous.current.id !== active) scroll.current.scrollTop = 0;
      else if (turns.length && turns.at(-1).id !== previous.current.last)
        scroll.current
          .querySelector(".turn:last-child")
          ?.scrollIntoView({ block: "start" });
    }
    previous.current = { id: active, last: turns.at(-1)?.id };
  }, [active, turns.length]);
  function notify(text) {
    setNotice(text);
    clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(""), 3000);
  }
  function close() {
    sequence.current++;
    setPanel(null);
    requestAnimationFrame(() => {
      if (trigger.current?.isConnected) trigger.current.focus();
    });
  }
  useEffect(() => {
    if (!panel || narrow) return;
    const fn = (e) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("keydown", fn);
    return () => window.removeEventListener("keydown", fn);
  }, [panel, narrow]);
  function choose(id) {
    setActive(id);
    setDepth("standard");
    setWeb(null);
    setMaterials([{title:"材料1",text:""}]);
    setFiles([]);
    setQuestion("");
    setNav(false);
    sequence.current++;
    setPanel(null);
  }
  function newResearch() {
    choose(null);
    requestAnimationFrame(() => inputRef.current?.focus());
  }
  async function submit() {
    if (!question.trim() || sending || state.busy || !ready || error) return;
    setSending(true);
    try {
      const attach=kind==="research"&&(home||needsMaterials);
      const texts=materials.filter(m=>m.text.trim());
      if (attach && (texts.length+files.length>4 || texts.some(m=>!m.title.trim()) ||
        texts.reduce((n,m)=>n+new TextEncoder().encode(m.text).length,0)>16000)) {
        notify("请检查材料标题、份数和粘贴文本长度");
        return;
      }
      const next = await startRun({
        question: question.trim(),
        kind,
        ...(kind==="research"?{depth}:{}),
        ...(attach && web ? {web} : {}),
        ...(attach?{texts,...(files.length?{files:await Promise.all(files.map(encodeUpload))}:{})}:{}),
        ...(active ? { sessionId: active } : {}),
      });
      setActive(next.sessionId);
      setDepth("standard");
      setWeb(null);
      history.setFilter("all");
      history.setQuery("");
      setMaterials([{title:"材料1",text:""}]);
      setFiles([]);
      setQuestion("");
      sequence.current++;
      setPanel(null);
      refresh();
    } catch (e) {
      notify(e.message);
    } finally {
      setSending(false);
    }
  }
  async function cancel() {
    const running = turns.find((t) => t.status === "loading");
    if (!running) return;
    try {
      await cancelRun(running.id);
      notify("取消请求已提交，等待证据保存完成");
      refresh();
    } catch (e) {
      notify(e.message);
    }
  }
  async function resume(run) {
    if (state.busy || sending) return;
    setSending(true);
    try {
      await startRun({ kind, sessionId: run.sessionId, resumeRunId: run.runId });
      refresh();
    } catch (e) {
      notify(e.message);
    } finally {
      setSending(false);
    }
  }
  async function open(jobId, queryId, element, research=false) {
    trigger.current = element;
    const seq = ++sequence.current;
    setPanel({ jobId, queryId, loading: true });
    try {
      const data = research?await getResearchEvidence(jobId,queryId):await getEvidence(jobId, queryId);
      if (seq === sequence.current) setPanel({ jobId, queryId, ...data });
    } catch (e) {
      if (seq === sequence.current)
        setPanel({ jobId, queryId, error: e.message });
    }
  }
  async function loadMore() {
    if (!panel || panel.nextOffset === null || panel.loadingMore) return;
    const seq = sequence.current,
      current = panel;
    setPanel({ ...current, loadingMore: true });
    try {
      const data = await getEvidence(
        current.jobId,
        current.queryId,
        current.nextOffset
      );
      if (seq === sequence.current)
        setPanel({
          ...current,
          ...data,
          records: [...current.records, ...data.records],
          loadingMore: false,
        });
    } catch (e) {
      if (seq === sequence.current)
        setPanel({ ...current, loadingMore: false });
      notify(e.message);
    }
  }
  const depthPicker = <ResearchDepth value={depth} onChange={setDepth} disabled={state.busy||sending}/>;
  const materialForm = <>
    <WebSources key={active ?? 'new'} {...{ materials, setMaterials, files, notify, web, setWeb }}
      busy={state.busy||sending} pending={searching} setPending={setSearching}/>
    <ResearchMaterials {...{materials,setMaterials,files,setFiles,notify}} busy={state.busy||sending}/>
  </>;
  const chain=state.capabilities?.ethereum;
  const sidebar = (
    <>
      <a
        href="?mode=live"
        className="wordmark"
        onClick={(e) => {
          e.preventDefault();
          newResearch();
        }}
      >
        LedgerScout
      </a>
      <p className="sidebar-caption">通用研究 · Ethereum Mainnet</p>
      {onEquity && <button className="text-action" onClick={onEquity}>美股研究 →</button>}
      {onDiscover && <button className="text-action" onClick={onDiscover}>AI 应用发现<ArrowRight size={13}/></button>}
      <button className="primary new-research" onClick={newResearch}>
        <Plus size={17} />
        新建研究
      </button>
      <SessionBrowser {...{ history, active, choose, notify }} />
      <div className="sidebar-bottom">
        <MemoryEntry getContext={() => ({
          domain: kind, id: active, label: session?.title,
          question: question.trim() || turns.at(-1)?.question || "",
        })} />
        <p className="live-mode-label">
          真实数据 · {state.model ?? "DeepSeek"}
        </p>
        <p>
          <span>会话与证据保存在本机</span>
          <br />
          重启后可继续研究
        </p>
        <a className="text-action" href="?mode=demo">
          查看演示界面
          <ArrowRight size={13} />
        </a>
      </div>
    </>
  );
  const panelContent = panel?.loading ? (
    <p className="muted panel-message" role="status">
      正在读取真实证据…
    </p>
  ) : panel?.error ? (
    <p className="live-error panel-message">{panel.error}</p>
  ) : panel?.evidence ? (
    <ResearchEvidence data={panel}/>
  ) : panel ? (
    <QueryInfo data={panel} notify={notify} loadMore={loadMore} />
  ) : null;
  return (
    <div className={`app ${panel && !narrow ? "with-evidence" : ""}`}>
      <aside className="sidebar">
        <div className="sidebar-inner">{sidebar}</div>
      </aside>
      <main className={`workspace ${home ? "is-home" : ""}`}>
        <header className="mobile-header">
          <button
            className="icon-button"
            aria-label="打开研究会话"
            onClick={() => setNav(true)}
          >
            <List size={23} />
          </button>
          <span className="wordmark">LedgerScout</span>
          <span className="mobile-demo">真实</span>
        </header>
        {(error || !ready) && (
          <div className="live-banner" role="status">
            {error ||
              (kind==="research"?"文本研究需要本机配置 DeepSeek 密钥。":"链上研究需配置 DeepSeek 和 Alchemy 或 Etherscan。也可切换到通用研究，直接分析本地文件。")}
          </div>
        )}
        {directOnly && <div className="live-banner" role="status">未配置 DeepSeek。可直接输入“查询 0x完整地址 当前 ETH 余额”，无需模型调用。</div>}
        {state.busy && !loading && (
          <div className="live-banner" role="status">
            其他研究或资料更新正在运行，可切换到对应工作区查看进度或取消。
          </div>
        )}
        {state.importWarnings > 0 && <div className="live-banner" role="status">部分旧记录无法读取，原文件已保留；当前展示可读取的历史记录。</div>}
        {active && !session ? <p className="muted panel-message" role="status">{error ? "请刷新会话或新建研究" : "正在读取会话…"}</p> : home ? (
          <div className="home-content">
            <div className="welcome">
              <h1>{kind==="research"?"从材料中，找到清晰的结论。":"看清链上资金的来龙去脉。"}</h1>
              <p>{kind==="research"?"上传文件或粘贴文本，提出你的研究问题。":"从一个地址、一个问题开始。"}</p>
            </div>
            <div className="research-mode"><label htmlFor="research-kind">研究类型</label><select id="research-kind" value={draftKind} onChange={e=>{setDraftKind(e.target.value);setWeb(null);setDepth("standard");}} disabled={state.busy||sending}><option value="ethereum">链上研究</option><option value="research">通用研究</option></select></div>
            {kind==="ethereum" && chain?.ready && !chain.dateWindow &&
              <p className="material-note">{chain.explicitBlocksOnly
                ? "仅配置了 Etherscan。请指定普通交易的区块范围，例如“区块 100 到 200”。"
                : "仅配置了 Alchemy。可查余额、ENS 和区块范围内的转账。普通交易与按日期查询需要 Etherscan。"}</p>}
            {kind==="research"&&depthPicker}
            {kind==="research"&&materialForm}
            <Composer
              research={kind==="research"}
              live
              value={question}
              setValue={setQuestion}
              submit={submit}
              home
              loading={false}
              submitDisabled={searching}
              blocked={!ready || state.busy || sending || Boolean(error)}
              inputRef={inputRef}
            />
            {kind==="ethereum"&&!directOnly&&!chain?.explicitBlocksOnly&&<div className="suggestions">
              <p>你也可以尝试：</p>
              {[
                [
                  "查询 vitalik.eth 当前 ETH 余额",
                  "查看 vitalik.eth 的当前 ETH 余额",
                ],
                [
                  "分析 vitalik.eth 最近七天的资金流",
                  "分析 vitalik.eth 最近七天的资金流",
                ],
              ].filter((_,i)=>!chain || (i===0?chain.balance:chain.dateWindow)).map(([value, label]) => (
                <button
                  key={value}
                  onClick={() => {
                    setQuestion(value);
                    inputRef.current?.focus();
                  }}
                >
                  <span>{label}</span>
                  <ArrowRight size={18} />
                </button>
              ))}
            </div>
            }
            <p className="home-disclaimer">
              {kind==="research"?"文本研究 · 材料快照":"真实查询 · Ethereum Mainnet"}
              <span>{kind==="research"?"材料按任务需要发送给模型处理":"余额以快照为准，历史以查询范围为准"}</span>
            </p>
          </div>
        ) : (
          <>
            <div className="conversation-scroll" ref={scroll}>
              <div className="conversation">
                {session?.hasMoreTurns && (
                  <button className="text-action history-earlier" disabled={history.paging}
                    onClick={() => history.more(true)}>加载更早的对话</button>
                )}
                {turns.map((t) => (
                  <article className="turn" key={t.id}>
                    <div className="user-question">
                      <span className="user-avatar">
                        <User size={19} weight="fill" />
                      </span>
                      <p>{t.question}</p>
                    </div>
                    <div className="assistant-response">
                      <span className="assistant-avatar">
                        <Sparkle size={20} weight="fill" />
                      </span>
                      <LiveAnswer
                        turn={t}
                        open={open}
                        resume={resume}
                        busy={state.busy || sending}
                      />
                    </div>
                  </article>
                ))}
              </div>
            </div>
            <div className="composer-dock">
              {kind==="research"&&!loading&&depthPicker}
              {needsMaterials&&materialForm}
              <Composer
                research={kind==="research"}
                live
                value={question}
                setValue={setQuestion}
                submit={submit}
                loading={loading}
                submitDisabled={searching}
                blocked={
                  sending ||
                  (!loading && state.busy) ||
                  !ready ||
                  Boolean(error)
                }
                cancel={cancel}
                inputRef={inputRef}
              />
              <p>
                {kind==="research"?"沿用本会话材料快照":"真实查询 · 只读数据"}<span>{kind==="research"?"新材料请新建研究":"部分结果不代表完整历史"}</span>
              </p>
            </div>
          </>
        )}
      </main>
      {panel &&
        (narrow ? (
          <Drawer title="真实证据" onClose={close} className="evidence-drawer">
            {panelContent}
          </Drawer>
        ) : (
          <aside className="evidence-panel" aria-label="真实证据">
            <div className="drawer-head">
              <h2>证据</h2>
              <button
                className="icon-button"
                aria-label="关闭证据"
                onClick={close}
              >
                <X size={20} />
              </button>
            </div>
            {panelContent}
          </aside>
        ))}
      {nav && narrow && (
        <Drawer
          title="研究会话"
          onClose={() => setNav(false)}
          className="nav-drawer"
        >
          <div className="sidebar-inner">{sidebar}</div>
        </Drawer>
      )}
      <div
        className={`toast ${notice ? "visible" : ""}`}
        role="status"
        aria-live="polite"
      >
        {notice}
      </div>
    </div>
  );
}
