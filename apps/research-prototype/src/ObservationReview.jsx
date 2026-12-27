import { useLayoutEffect, useRef, useState } from 'react';
import { needsSignalEdit } from './discovery-api.js';
import { CalendarBlank, PencilSimple } from '@phosphor-icons/react';
import {
  CHANGES,
  Gaps,
  JobReferences,
  observationTime,
  SIGNAL_FIELDS,
  SignalDetails,
} from './ObservationBrief.jsx';

function beijingDay(daysFromToday = 0) {
  return new Date(Date.now() + (daysFromToday * 24 + 8) * 3600000).toISOString().slice(0, 10);
}

function openGaps(version, checks, items = version.gaps) {
  const resolved = new Set(checks.filter((c) => c.version === version.version).flatMap((c) => c.resolvedGaps));
  return items.filter((gap) => !resolved.has(gap));
}

function useEditorFocus() {
  const field = useRef(null);
  useLayoutEffect(() => {
    field.current.focus({ preventScroll: true });
    field.current.form.scrollIntoView({ block: 'start', behavior: 'instant' });
  }, []);
  return field;
}

function CheckEditor({ version, gaps, busy, check, cancel }) {
  const [nextCheck, setNextCheck] = useState(() => beijingDay(90));
  const [resolved, setResolved] = useState([]);
  const field = useEditorFocus();
  async function save(event) {
    event.preventDefault();
    if (busy) return;
    const result = await check({ expectedVersion: version, nextCheck, resolvedGaps: resolved });
    if (result) cancel();
  }
  return (
    <form className="ob-check" aria-label="维持原判" onSubmit={save}>
      <p className="ob-muted">只在本机登记检查结果，保留 v{version} 原判断与引文，不调用模型。</p>
      <label className="ob-date">
        下次检查日期
        <input
          type="date"
          ref={field}
          required
          min={beijingDay(1)}
          value={nextCheck}
          onChange={(e) => setNextCheck(e.target.value)}
        />
      </label>
      {gaps.length > 0 && (
        <details>
          <summary>标记已解决的缺口（可选） · {resolved.length} / {gaps.length}</summary>
          {gaps.map((gap) => (
            <label key={gap} className="ob-consent">
              <input
                type="checkbox"
                checked={resolved.includes(gap)}
                onChange={(e) => setResolved(e.target.checked ? [...resolved, gap] : resolved.filter((g) => g !== gap))}
              />
              {gap}
            </label>
          ))}
        </details>
      )}
      <div className="ob-actions">
        <button className="eq-primary" disabled={busy}>确认登记</button>
        <button className="eq-button" type="button" disabled={busy} onClick={cancel}>取消</button>
      </div>
    </form>
  );
}

function BoundVersion({ version, jobs, onOpen }) {
  const job = jobs.find((j) => j.id === version.jobId);
  const brief = job?.explore?.brief;
  return (
    <>
      <p className="ob-muted">
        v{version.version} · {observationTime(version.confirmedAt)} 确认
      </p>
      <p className="ob-prose">{version.view}</p>
      <SignalDetails signal={version.signal} />
      <p className="ob-muted">
        观察 {version.horizonMonths} 个月 · {version.nextCheck} 检查
      </p>
      {brief && (
        <>
          <h4>当时的理由</h4>
          <p>{brief.rationale}</p>
          <h4>当时的替代解释</h4>
          <p>{brief.alternative}</p>
        </>
      )}
      <JobReferences job={job} onOpen={onOpen} />
      {version.gaps.length > 0 && (
        <>
          <h4>未解缺口</h4>
          <Gaps items={version.gaps} />
        </>
      )}
    </>
  );
}

function VersionPicker({ versions, jobs, onOpen, index, label }) {
  const [selected, setSelected] = useState(index);
  return (
    <section>
      <select value={selected} aria-label={label} onChange={(e) => setSelected(Number(e.target.value))}>
        {versions.map((v, i) => (
          <option key={v.version} value={i}>
            v{v.version} · {observationTime(v.confirmedAt)}
          </option>
        ))}
      </select>
      <BoundVersion version={versions[selected]} jobs={jobs} onOpen={onOpen} />
    </section>
  );
}

export function ObservationReview({ versions, jobs, checks = [], busy, check, onOpen }) {
  const [checking, setChecking] = useState(false);
  const latest = versions.at(-1);
  if (!latest) return null;
  const nextCheck = checks.findLast((c) => c.version === latest.version)?.nextCheck ?? latest.nextCheck;
  const gaps = openGaps(latest, checks);
  const due = nextCheck <= beijingDay();
  const recorded = jobs.find((j) => j.id === latest.jobId);
  return (
    <section className="ob-saved" aria-label="我的最新判断">
      <div className="ob-row">
        <span className="ob-label">我的判断 · 已确认 v{latest.version}</span>
        <span className="ob-muted">{latest.horizonMonths} 个月</span>
      </div>
      <h2 className="ob-prose">{latest.view}</h2>
      <div className="ob-row">
        <div className="ob-date">
          <CalendarBlank size={17} aria-hidden="true" />
          {due ? '已到检查日' : '下次检查'} · {nextCheck}（北京）
        </div>
        <button className="eq-link" disabled={busy} aria-expanded={checking} onClick={() => setChecking(!checking)}>
          已检查，维持原判
        </button>
      </div>
      <p>
        {latest.signal.subject} · {latest.signal.period}
      </p>
      {checking && (
        <CheckEditor
          version={latest.version}
          gaps={gaps}
          busy={busy}
          check={check}
          cancel={() => setChecking(false)}
        />
      )}
      <details>
        <summary>检查条件与当时依据 · {gaps.length} 项未解缺口</summary>
        <SignalDetails signal={latest.signal} />
        <h4>当时依据</h4>
        <p>{recorded?.explore?.brief?.rationale}</p>
        <JobReferences job={recorded} onOpen={onOpen} />
        <Gaps items={gaps} />
      </details>
      {checks.length > 0 && (
        <details className="ob-checks">
          <summary>检查记录 · {checks.length} 次</summary>
          {checks.map((item, index) => (
            <section key={index}>
              <p>{observationTime(item.checkedAt)} · 维持 v{item.version} · 下次检查 {item.nextCheck}</p>
              {item.resolvedGaps.length > 0 && (
                <>
                  <p className="ob-muted">本次已解决</p>
                  <Gaps items={item.resolvedGaps} />
                </>
              )}
            </section>
          ))}
        </details>
      )}
      {versions.length > 1 && (
        <details className="ob-versions">
          <summary>对照历史版本 · {versions.length} 版</summary>
          <div className="ob-columns">
            <VersionPicker
              versions={versions}
              jobs={jobs}
              onOpen={onOpen}
              index={versions.length - 2}
              label="左侧版本"
            />
            <VersionPicker
              versions={versions}
              jobs={jobs}
              onOpen={onOpen}
              index={versions.length - 1}
              label="右侧版本"
            />
          </div>
        </details>
      )}
    </section>
  );
}

export function DraftComparison({ previous, jobs, checks = [], job, onOpen }) {
  if (!previous) return null;
  const { brief, change } = job.explore;
  const previousJob = jobs.find((j) => j.id === previous.jobId);
  return (
    <details className="ob-disclosure">
      <summary>对照判断与原文 · {CHANGES[change] ?? '复核证据'}</summary>
      <div className="ob-columns">
        <section>
          <h3>原判断 · v{previous.version}</h3>
          <p className="ob-prose">{previous.view}</p>
          <p className="ob-muted">
            {previous.signal.subject} · {previous.signal.basis} · {previous.signal.period}
          </p>
          <JobReferences job={previousJob} onOpen={onOpen} />
        </section>
        <section>
          <h3>本轮建议</h3>
          <p>{brief.claim ?? brief.focus}</p>
          <p className="ob-muted">{brief.rationale}</p>
          <JobReferences job={job} onOpen={onOpen} />
        </section>
      </div>
      <h4>仍需解决的问题</h4>
      <Gaps items={[...openGaps(previous, checks, [...previous.gaps, ...brief.gaps]), ...(job.gaps ?? [])]} />
      <p className="ob-muted">保存时沿用尚未解决的旧缺口。引文编号仅在各自轮次内有效。</p>
    </details>
  );
}

function DecisionEditor({ brief, previous, busy, decide, cancel }) {
  const field = useEditorFocus();
  const [view, setView] = useState(brief.claim ?? brief.focus);
  const [signal, setSignal] = useState(brief.signal);
  const [nextCheck, setNextCheck] = useState(() => beijingDay(90));
  const [horizonMonths, setHorizonMonths] = useState(previous?.horizonMonths ?? 12);
  const needsEdit = needsSignalEdit(brief, view, signal);
  function confirm(event) {
    event.preventDefault();
    if (needsEdit) return;
    decide('accept', { view, signal, nextCheck, horizonMonths });
  }
  function signalField(key) {
    return (
      <label key={key}>
        {SIGNAL_FIELDS[key]}
        <textarea
          aria-label={SIGNAL_FIELDS[key]}
          required
          rows={2}
          maxLength={500}
          value={signal[key]}
          onChange={(e) => setSignal({ ...signal, [key]: e.target.value })}
        />
      </label>
    );
  }
  return (
    <form className="ob-editor" onSubmit={confirm}>
      <h3>确认我的判断</h3>
      {needsEdit && <p role="alert" className="eq-warning">{brief.signalWarning} 请先修订判断或核对条件，再确认保存。</p>}
      <p className="ob-muted">写下你认为会发生的变化。调查方向、引文和缺口会随版本保留。</p>
      <label>
        我的判断
        <textarea
          ref={field}
          aria-label="我的判断"
          required
          maxLength={4000}
          value={view}
          rows={2}
          onChange={(e) => setView(e.target.value)}
        />
      </label>
      {signalField('weakens')}
      <div className="ob-fields">
        <label>
          下次检查日期
          <input
            aria-label="下次检查日期"
            type="date"
            required
            min={beijingDay(1)}
            value={nextCheck}
            onChange={(e) => setNextCheck(e.target.value)}
          />
        </label>
        <label>
          观察周期
          <select
            aria-label="观察周期"
            value={horizonMonths}
            onChange={(e) => setHorizonMonths(Number(e.target.value))}
          >
            <option value={12}>12 个月</option>
            <option value={24}>24 个月</option>
          </select>
        </label>
      </div>
      <details open={brief.signalWarning ? true : undefined}>
        <summary>核对其余检查条件 · 已预填 5 项</summary>
        <div className="ob-fields">
          {Object.keys(SIGNAL_FIELDS).filter((key) => key !== 'weakens').map(signalField)}
        </div>
      </details>
      <p className="ob-muted">检查日按北京时间记录，到期排在列表前面。保存不调用模型。</p>
      <div className="ob-actions">
        <button
          className="eq-primary"
          disabled={busy || needsEdit || !view.trim() || Object.values(signal).some((value) => !value.trim())}
        >
          确认保存
        </button>
        <button type="button" className="eq-button" disabled={busy} onClick={cancel}>
          取消编辑
        </button>
      </div>
    </form>
  );
}

export function DraftDecision({ detail, job, decide, busy }) {
  const [editing, setEditing] = useState(false);
  const decision = detail.decisions.find((d) => d.jobId === job.id);
  if (decision)
    return (
      <p className="ob-muted" role="status">
        {decision.decision === 'accept'
          ? `已保存为我的判断 v${decision.version}`
          : '已拒绝建议，原记录已保留。'}
      </p>
    );
  if (job.expectedVersion !== detail.observation.version)
    return <p className="ob-muted">此建议基于更早的版本。请回到最新判断，补充材料再复核。</p>;
  if (job.explore.outcome !== 'draft' || !['completed', 'partial'].includes(job.status)) return null;
  if (editing)
    return (
      <DecisionEditor
        brief={job.explore.brief}
        previous={detail.versions.at(-1)}
        busy={busy}
        decide={decide}
        cancel={() => setEditing(false)}
      />
    );
  return (
    <div className="ob-actions">
      <button className="eq-primary" disabled={busy} onClick={() => setEditing(true)}>
        <PencilSimple size={16} aria-hidden="true" />
        编辑并确认
      </button>
      <button className="eq-button" disabled={busy} onClick={() => decide('reject')}>
        拒绝建议
      </button>
    </div>
  );
}
