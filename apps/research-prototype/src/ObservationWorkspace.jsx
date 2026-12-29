import { useEffect, useImperativeHandle, useReducer, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowClockwise, ArrowRight, CaretDown, Paperclip, Plus } from '@phosphor-icons/react';
import { observationRun } from './discovery-api.js';
import {
  CHANGES,
  EvidenceComparison,
  Gaps,
  JOB_STATUS,
  JobDetails,
  JobReferences,
  ObservationBrief,
  observationTime,
  RoleResults,
  STAGES,
} from './ObservationBrief.jsx';
import { DraftComparison, DraftDecision, ObservationReview } from './ObservationReview.jsx';
import ObservationMaterials, { blankNote } from './ObservationMaterials.jsx';
import './observation.css';

const filters = {
  all: { label: '全部', empty: '记下的观察会出现在这里。' },
  due: { label: '到期', empty: '暂时没有到期的观察。' },
  pending: { label: '待核对', empty: '暂时没有待核对的观察。' },
  conflict: { label: '有冲突', empty: '暂时没有结算记录冲突。' },
};

function ObservationHistory({ api, refresh, selected, choose, reload, pending }) {
  const [filter, setFilter] = useState('all');
  const [page, setPage] = useState(null);
  const [error, setError] = useState('');
  const [paging, setPaging] = useState(false);
  const request = useRef(null);
  async function load(before) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setPaging(true);
    setError('');
    try {
      const next = await api.observations(before, controller.signal, filter);
      if (!controller.signal.aborted)
        setPage((prev) =>
          before == null ? next : { ...next, items: [...prev.items, ...next.items], due: prev.due }
        );
    } catch (e) {
      if (!controller.signal.aborted) setError(e.message);
    } finally {
      if (!controller.signal.aborted) setPaging(false);
    }
  }
  useEffect(() => {
    load();
    return () => request.current?.abort();
  }, [api, refresh, filter]);
  const due = page?.due ?? [];
  const rows = page?.items.filter((record) => !due.some((d) => d.id === record.id)) ?? [];
  function item(record) {
    return (
      <button
        key={record.id}
        disabled={pending}
        aria-current={selected === record.id ? 'page' : undefined}
        className="ob-history-item"
        onClick={() => choose(record.id)}
      >
        <span>{record.question}</span>
        <small>
          {record.latest
            ? `v${record.version} · ${record.latest.nextCheck} 检查`
            : observationTime(record.createdAt).split(' ')[0]}
        </small>
      </button>
    );
  }
  return (
    <>
      <button className="eq-primary eq-new" disabled={pending} onClick={() => choose(null)}>
        <Plus size={17} aria-hidden="true" />
        新建观察
      </button>
      <div className="ob-row ob-history-title">
        <span>观察历史</span>
        <button aria-label="读取本机状态" title="读取本机状态" disabled={paging || pending} onClick={reload}>
          <ArrowClockwise size={16} aria-hidden="true" />
        </button>
      </div>
      <div className="ob-history-filter" role="group" aria-label="筛选观察历史">
        {Object.entries(filters).map(([value, { label }]) => (
          <button
            type="button" key={value} aria-pressed={value === filter}
            onClick={() => {
              if (filter === value) return;
              request.current?.abort();
              setPage(null);
              setError('');
              setFilter(value);
            }}
          >{label}</button>
        ))}
      </div>
      <nav aria-label="观察历史" aria-busy={paging}>
        {error && (
          <p className="eq-error" role="alert">
            {error}
          </p>
        )}
        {due.length > 0 && (
          <>
            <div className="ob-label">已到检查日</div>
            {due.map(item)}
          </>
        )}
        {due.length > 0 && rows.length > 0 && <div className="ob-label">其他观察</div>}
        {rows.map(item)}
        {page && !rows.length && !due.length && (
          <p className="ob-muted" role="status">{filters[filter].empty}</p>
        )}
        {page?.next != null && (
          <button className="eq-link eq-more-sessions" disabled={paging} onClick={() => load(page.next)}>
            {paging ? '正在读取…' : '更多观察'}
          </button>
        )}
      </nav>
    </>
  );
}

function RunningJob({ job, selected, choose, cancel, pending }) {
  return (
    <section className="ob-running" aria-live="polite">
      <div>
        <strong>观察研究 · {STAGES[job.explore?.stage] ?? '进行中'}</strong>
        <p className="ob-muted">
          模型 {job.counts.modelRequests} 次 · 工具 {job.counts.toolCalls} 次 · 数据请求{' '}
          {job.counts.dataHttpRequests} 次
        </p>
        {job.observationId && job.observationId !== selected && (
          <button className="eq-link" disabled={pending} onClick={() => choose(job.observationId)}>
            查看进行中的观察
          </button>
        )}
      </div>
      <button className="eq-button" disabled={pending} onClick={cancel}>
        取消本轮
      </button>
    </section>
  );
}

const runErrors = {
  INVALID_FRAME: '模型生成的拆解未通过校验，观察原话已保存在本机。',
  INVALID_REFERENCE: '模型返回的引文与本轮原文不符，相关判断未被采用。',
  INVALID_MODEL_TRUNCATED: '模型回复超过本轮长度上限，未采用不完整的结论。已完成的分析可以继续使用。',
  INVALID_MODEL_JSON: '模型没有按要求返回可读取的结果，本阶段未完成。',
  INVALID_ROLE_RESULT: '本阶段的分析未通过校验，已保留之前完成的分析。',
  INVALID_COMPARISON: '新旧材料无法支持模型给出的变化方向，请核对原句与期间。',
  INVALID_BASELINE: '未能核实上版引文，请重新打开观察后选择。',
  INVALID_SYNTHESIS: '综合判断未通过校验，已保留各方分析供核对。',
  INVALID_PRIOR: '上次确认的判断与本轮记录不符，请重新打开观察。',
  INVALID_PASSAGES: '原文片段未通过校验，请检查材料后重新验证。',
  INVALID_PRIVATE_INPUT: '输入含有敏感信息，请移除后重新提交。',
  INVALID_PRIVATE_OUTPUT: '模型回复含有敏感信息，已拦截本次结果。',
  DOCUMENT_UNAVAILABLE: '无法读取原始公司披露，请检查本机缓存。',
  REQUEST_TIMEOUT: '请求超时，已保留完成的阶段。',
  RATE_LIMIT: '服务暂时限制了请求次数，请稍后再试。',
  PERMISSION_DENIED: '服务拒绝访问，请检查密钥和访问权限。',
};

function runError(job) {
  if (job.status === 'cancelled') return '本轮已取消，观察原话和已完成的阶段仍保留在本机。';
  if (job.status === 'interrupted') return '本机服务重启后任务中断，已保存的进度仍然保留。';
  if (job.status === 'exhausted') return '本轮已达到请求次数或时长上限，已保留完成的阶段。';
  if (job.strategy === 'single' && job.error === 'INVALID_SYNTHESIS')
    return '本轮结果未通过校验，观察原话和材料已保存在本机。';
  if (runErrors[job.error]) return runErrors[job.error];
  if (job.error?.startsWith('INVALID_')) return '本阶段的材料或结果未通过校验，请检查原文和授权范围。';
  return '本阶段未能完成，已保留观察原话和现有进度。请检查服务连接后重试。';
}

function RunResult({ detail, job, busy, decide, onOpen, resume, prefill, onScan }) {
  const { brief, change, outcome, localCheck } = job.explore;
  const previous = detail.versions.find((v) => v.version === job.expectedVersion);
  const recorded = detail.decisions.find((d) => d.jobId === job.id);
  const canResume = job.resumable && !job.resumedBy;
  const stopped = ['cancelled', 'interrupted', 'failed', 'exhausted'].includes(job.status);
  const stage = STAGES[job.explore.stage] ?? '观察研究';
  return (
    <section className="ob-result" aria-label="本轮观察研究">
      {recorded && (
        <p className="ob-muted">
          {recorded.decision === 'accept' ? `v${recorded.version} 确认前的建议` : '本轮建议未采纳'}
        </p>
      )}
      {previous && change && (
        <p className="ob-label">
          复核 v{previous.version} · {CHANGES[change]}
        </p>
      )}
      <EvidenceComparison
        previous={previous}
        previousJob={detail.jobs.find((j) => j.id === previous?.jobId)}
        job={job}
        onOpen={onOpen}
      />
      {brief && (
        <>
          <ObservationBrief job={job} onOpen={(ref) => onOpen(job.id, ref)} />
          {job.status === 'partial' && <p className="eq-warning">本轮只完成部分验证，确认前请查看缺口。</p>}
          <DraftComparison
            previous={previous}
            jobs={detail.jobs}
            checks={detail.checks}
            job={job}
            onOpen={onOpen}
          />
          <DraftDecision detail={detail} job={job} busy={busy} decide={decide} />
        </>
      )}
      {(!brief || stopped) && (
        <div role="status" className="ob-outcome">
          <h2>
            {stopped
              ? `${job.explore.stage === 'done' ? '本机保存' : stage} · ${JOB_STATUS[job.status]}`
              : outcome === 'unchanged'
              ? '没有新增证据'
              : outcome === 'insufficient'
              ? localCheck ? '本机核对 · 未生成研究判断' : '可用证据不足'
              : `观察研究 · ${JOB_STATUS[job.status]}`}
          </h2>
          {outcome === 'unchanged' && <p>本轮原文与上次确认时相同，保留原判断。</p>}
          {localCheck && <p>{localCheck}</p>}
          {outcome === 'insufficient' && !job.explore.comparison && job.explore.context?.length > 0 && (
            <div className="ob-review-note">
              <strong>{localCheck ? '相关原文' : '相关披露'}</strong>
              {!localCheck && <p>这些原文仅供了解背景，尚不能直接验证这条判断。</p>}
              <JobReferences job={job} onOpen={onOpen} />
            </div>
          )}
          {outcome === 'insufficient' && !localCheck && <p>请补充带有日期和比较口径的原始披露、合同条款或客户结算记录。</p>}
          {(outcome === 'unchanged' || outcome === 'insufficient') && job.counts.modelRequests === 0 && (
            <p>本轮未调用模型。</p>
          )}
          {stopped && (
            <p role="alert" className="eq-error">
              {runError(job)}
            </p>
          )}
          {canResume && (
            <div className="ob-actions">
              <button className="eq-primary" disabled={busy} onClick={resume}>
                显式恢复此任务
              </button>
              <span className="ob-muted">
                {job.explore.stage === 'done'
                  ? '仅完成本机保存，不会再次调用模型或检索。'
                  : `从「${stage}」继续，沿用原授权、材料和剩余预算，可能产生费用。无需重新粘贴。`}
              </span>
            </div>
          )}
          <Gaps items={job.gaps} />
        </div>
      )}
      <RoleResults job={job} onOpen={onOpen} />
      <JobDetails job={job} />
      {brief && (
        <div className="ob-actions ob-followup">
          {job.candidates?.map((symbol) => (
            <button className="eq-button" key={symbol} disabled={busy} onClick={() => prefill(symbol)}>
              预填 {symbol} 研究问题
            </button>
          ))}
          <button className="eq-link" onClick={() => onScan(detail.observation.question)}>
            将问题带到公司扫描 <ArrowRight size={14} aria-hidden="true" />
          </button>
          {job.candidates?.length > 0 && (
            <p className="ob-muted">
              仅预填问题与缺口，不启动个股研究，也不修改股票池。点击引文可核对证据日期。
            </p>
          )}
        </div>
      )}
    </section>
  );
}

function confirmDiscardMaterials() {
  return window.confirm('离开会清空未提交的材料草稿。确定放弃这些材料吗？');
}

export default function ObservationWorkspace({
  api,
  state,
  action,
  activeJob,
  busy,
  pending,
  sidebar,
  observationId,
  observationQuestion,
  leaveGuard,
  onSelect,
  onOpen,
  onScan,
  onPrefill,
  clearNotice,
}) {
  const [refresh, reload] = useReducer((n) => n + 1, 0);
  const [detail, setDetail] = useState(null);
  const [error, setError] = useState('');
  const [draft, setDraft] = useState(null);
  const [editing, setEditing] = useState(false);
  const [materials, setMaterials] = useState(null);
  // Keep only the typed notes across form resets. Grants stay with the form.
  const [notes, setNotes] = useState([blankNote]);
  const hasNotes = notes.some((note) => note.title || note.text);
  const [reused, setReused] = useState(null);
  const [past, setPast] = useState(null);
  const alive = useRef(false);
  const input = useRef(null);
  const active = activeJob?.kind === 'explore' ? activeJob : null;

  useImperativeHandle(leaveGuard, () => (hasNotes ? confirmDiscardMaterials : null), [hasNotes]);
  useEffect(() => {
    if (!hasNotes) return;
    function warn(event) {
      event.preventDefault();
      event.returnValue = true;
    }
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [hasNotes]);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    setError('');
    if (!observationId) return;
    const controller = new AbortController();
    const { signal } = controller;
    api
      .observation(observationId, signal)
      .then((record) => {
        if (!signal.aborted) setDetail(record);
      })
      .catch((e) => {
        if (!signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [api, observationId, refresh, active?.id]);

  const current = observationId && detail?.observation.id === observationId ? detail : null;
  const original = current?.observation;
  const jobs = current?.jobs ?? [];
  const job = jobs.find((j) => j.id === past) ?? jobs[0];
  const compose = !job || editing || (job.mode === 'frame' && !job.explore.brief && job.status !== 'loading');
  const value = (compose ? draft : null) ?? original?.question ?? '';
  const question = value.trim();
  useImperativeHandle(observationQuestion, () => question, [question]);
  const saved = original && question === original.question;
  const expectedVersion = saved ? original.version : 0;
  const priorJob = expectedVersion ? jobs.find((j) => j.id === current.versions.at(-1)?.jobId) : null;
  const configured = Boolean(state.configured?.deepseek);
  const canRun = Boolean(question) && configured && !busy;
  const initialized = !observationId || current;

  function choose(id) {
    const leaving = !id || id !== observationId || !saved;
    if (leaving && hasNotes && !confirmDiscardMaterials()) return;
    if (leaving) setNotes([blankNote]);
    clearNotice();
    setDraft(null);
    setEditing(false);
    setError('');
    setMaterials(null);
    setReused(null);
    setPast(null);
    if (id !== observationId) setDetail(null);
    else if (id) reload();
    onSelect(id);
    if (!id) requestAnimationFrame(() => input.current?.focus());
  }
  function refreshLocal() {
    reload();
    action(() => Promise.resolve());
  }
  async function submit(body) {
    if (!question || busy) return;
    if (body?.mode !== 'verify') setMaterials(null);
    let record = original;
    const ok = await action(async () => {
      if (!saved) {
        record = await api.createObservation(question);
        if (alive.current) {
          setDetail({ observation: record, jobs: [], versions: [], decisions: [] });
          setDraft(null);
          setEditing(false);
          setPast(null);
          onSelect(record.id);
        }
      }
      return body ? api.runObservation(record.id, body) : record;
    });
    if (ok && alive.current) {
      setDraft(null);
      setEditing(false);
      setMaterials(null);
      if (body?.notes) {
        // A title without text wasn't submitted. Keep it and any edits made in flight.
        const unsent = notes.filter((note) => note.title && !note.text.trim());
        setNotes((current) => (current === notes ? (unsent.length ? unsent : [blankNote]) : current));
      }
      setPast(ok.reused ? ok.jobId : null);
      setReused(ok.reused ? { jobId: ok.jobId, body } : null);
      onSelect(record.id);
    }
    // Creation and a run are separate requests. Even if the second fails,
    // the first has already assigned the durable ID used by a retry.
    if (record && alive.current) reload();
  }
  async function decide(decision, edit) {
    const result = await action(() =>
      api.decideObservation(observationId, {
        jobId: job.id,
        expectedVersion: job.expectedVersion,
        decision,
        ...(edit ? { edit } : {}),
      })
    );
    if (result && alive.current) {
      if (decision === 'accept') setReused(null);
      onSelect(observationId);
    }
    reload();
  }
  async function check(body) {
    const result = await action(() => api.checkObservation(observationId, body), '已记录检查，原判断版本不变。');
    if (result && alive.current) onSelect(observationId);
    reload();
    return result;
  }
  async function prefill(symbol) {
    const data = await action(() => api.prefillObservation(observationId, job.id, symbol));
    if (data && alive.current) onPrefill(data);
  }
  async function resume() {
    if (!saved || busy) return;
    const result = await action(() => api.resume(job.id));
    if (result && alive.current) {
      setDraft(null);
      setEditing(false);
      setMaterials(null);
      setReused(null);
      setPast(null);
      onSelect(observationId);
      reload();
    }
  }
  const verificationToggle = (
    <button
      className="ob-toggle"
      aria-expanded={materials === 'open'}
      onClick={() => {
        setMaterials(materials === 'open' ? 'collapsed' : 'open');
        setReused(null);
      }}
    >
      <Paperclip size={18} aria-hidden="true" />
      用材料验证
      <CaretDown size={14} aria-hidden="true" />
    </button>
  );
  return (
    <div className="ob-workspace">
      {sidebar &&
        createPortal(
          <ObservationHistory
            api={api}
            refresh={refresh}
            selected={observationId}
            choose={choose}
            reload={refreshLocal}
            pending={pending}
          />,
          sidebar
        )}
      {active && (
        <RunningJob
          job={active}
          selected={observationId}
          choose={choose}
          pending={pending}
          cancel={() => action(() => api.cancel(active.id), '正在取消本轮，已完成的阶段会保留。')}
        />
      )}
      {error && (
        <div className="eq-error eq-banner" role="alert">
          {error}
          <button className="eq-link" onClick={refreshLocal}>
            重新读取
          </button>
        </div>
      )}
      {!initialized && !error && <p role="status">正在读取观察…</p>}
      {initialized && (
        <>
          {compose ? (
            <div className={`ob-composer ${materials === 'open' ? 'ob-verifying' : !job ? 'ob-home' : ''}`}>
              <h1>你最近注意到什么变化？</h1>
              <p className="ob-intro">从一句观察出发，看看谁会受益、还有什么解释、下一步查什么。</p>
              <div className="ob-input">
                <textarea
                  rows={materials === 'open' ? 2 : 3}
                  aria-label="我的观察"
                  maxLength={4000}
                  placeholder="写下你看到的变化，不必先选股票…"
                  ref={input}
                  value={value}
                  disabled={pending}
                  onChange={(e) => setDraft(e.target.value)}
                />
                <div className="ob-row">
                  {verificationToggle}
                  <div className="ob-actions">
                    <button
                      className="eq-button"
                      disabled={busy || !question || saved}
                      onClick={() => submit()}
                    >
                      只存原话
                    </button>
                    <button
                      className="eq-primary"
                      disabled={!canRun || expectedVersion > 0}
                      onClick={() => submit(observationRun({ mode: 'frame', expectedVersion }))}
                    >
                      先拆解
                      <ArrowRight size={16} aria-hidden="true" />
                    </button>
                  </div>
                </div>
              </div>
              <div className="ob-row ob-hint">
                <p role="status">
                  {saved ? '原话已保存至本机。' : original ? '改动原话将另存为新观察。' : '保存时只将原话写入本机。'}
                  {!configured
                    ? '尚未配置 DeepSeek，配置后可拆解与验证。'
                    : expectedVersion
                    ? '已确认判断，请补充材料复核。'
                    : '先拆解仅将观察发给模型，调用 1 次，可能产生费用。'}
                </p>
                <span>{value.length} / 4000</span>
                {editing && (
                  <button
                    className="eq-link"
                    onClick={() => {
                      setEditing(false);
                      setMaterials(null);
                      setDraft(null);
                    }}
                  >
                    取消修改
                  </button>
                )}
              </div>
            </div>
          ) : (
            <>
              <div className="ob-original">
                <h1>{original.question}</h1>
                <div className="ob-row">
                  <button
                    className="eq-link"
                    onClick={() => {
                      setEditing(true);
                      setMaterials(null);
                      setReused(null);
                      requestAnimationFrame(() => input.current?.focus());
                    }}
                  >
                    修改问题
                  </button>
                  {verificationToggle}
                </div>
              </div>
            </>
          )}
          {hasNotes && (
            <p className="ob-draft-note" role="status">
              材料草稿未保存或发送，离开或刷新本页会清空。
            </p>
          )}
          {materials && (
            <ObservationMaterials
              key={saved ? `${observationId}:${expectedVersion}` : 'new'}
              open={materials === 'open'}
              notes={notes}
              setNotes={setNotes}
              companies={state.companies ?? []}
              busy={busy}
              ready={Boolean(question) && configured}
              expectedVersion={expectedVersion}
              priorJob={priorJob}
              suggestions={saved ? job?.explore.brief?.suggestedQueries : null}
              verify={submit}
            />
          )}
          {!compose && (
            <ObservationReview
              key={observationId + original.version}
              createdAt={original.createdAt}
              versions={current.versions}
              jobs={jobs}
              checks={current.checks}
              check={check}
              busy={busy}
              onOpen={onOpen}
            />
          )}
          {job && saved && !editing && (
            <>
              {reused?.jobId === job.id && reused.body.expectedVersion === expectedVersion && (
                <div className="ob-reused ob-row" role="status">
                  <div>
                    <strong>相同材料和设置已验证，已打开原结果。</strong>
                    <p className="ob-muted">
                      本次未调用模型。重新验证会再次发送相同内容，预计调用模型
                      {reused.body.strategy === 'roles' ? ' 4 次' : ' 1 次'}，可能产生费用。
                    </p>
                  </div>
                  <button
                    className="eq-button"
                    disabled={!canRun}
                    onClick={() => submit({ ...reused.body, rerun: true })}
                  >
                    重新验证
                  </button>
                </div>
              )}
              {jobs.length > 1 && (
                <div className="ob-job-choice">
                  <label>
                    研究记录
                    <select
                      aria-label="研究记录"
                      disabled={pending}
                      value={job.id}
                      onChange={(e) => {
                        setPast(e.target.value);
                        setMaterials(null);
                        setReused(null);
                        onSelect(observationId);
                      }}
                    >
                      {jobs.map((j, index) => (
                        <option key={j.id} value={j.id}>
                          第 {jobs.length - index} 轮 ·{' '}
                          {j.mode === 'frame' ? '拆解' : j.expectedVersion ? '复核' : '验证'} ·{' '}
                          {JOB_STATUS[j.status]} · {observationTime(j.createdAt)}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              )}
              {job.status !== 'loading' && (
                <RunResult
                  key={job.id}
                  detail={current}
                  job={job}
                  busy={busy}
                  decide={decide}
                  onOpen={onOpen}
                  resume={resume}
                  prefill={prefill}
                  onScan={onScan}
                />
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
