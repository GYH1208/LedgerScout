import { useLayoutEffect, useRef, useState } from 'react';
import { needsSignalEdit } from './discovery-api.js';
import { comparisonNotice } from './observation-amounts.mjs';
import { CalendarBlank, PencilSimple } from '@phosphor-icons/react';
import {
  CHANGES,
  Gaps,
  jobReferences,
  JobReferences,
  observationTime,
  SIGNAL_FIELDS,
  SignalDetails,
} from './ObservationBrief.jsx';
import './observation-review.css';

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
    <form className="ob-check" aria-label="登记检查" onSubmit={save}>
      <p>本次检查维持 v{version} 原判。</p>
      <p className="ob-muted">只在本机登记，不新增版本，也不调用模型。</p>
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

const VERSION_FIELDS = {
  view: '我的判断',
  ...SIGNAL_FIELDS,
  rationale: '当时的理由',
  alternative: '替代解释',
  gaps: '当时的缺口',
  horizonMonths: '观察周期',
  nextCheck: '原定检查日',
};

// Compare exactly what was confirmed. Later check-ins only affect the current schedule and open gaps.
function snapshot(version, jobs) {
  const job = jobs.find((j) => j.id === version.jobId);
  const brief = job?.explore?.brief;
  return {
    version: version.version,
    job,
    values: {
      view: version.view,
      ...version.signal,
      rationale: brief?.rationale,
      alternative: brief?.alternative,
      gaps: version.gaps,
      horizonMonths: version.horizonMonths + ' 个月',
      nextCheck: version.nextCheck,
    },
    suggested: { view: brief?.claim ?? brief?.focus, ...brief?.signal },
  };
}

function VersionValue({ field, record }) {
  const value = record.values[field];
  const suggestion = record.suggested[field];
  return (
    <dd>
      <span className="ob-version-id">v{record.version}</span>
      <div>
        {Array.isArray(value) ? (
          value.length ? <Gaps items={value} /> : <span className="ob-muted">未列出缺口</span>
        ) : (
          <p className="ob-prose">{value ?? '未记录'}</p>
        )}
        {suggestion && value !== suggestion.trim() && <small>确认时改写</small>}
      </div>
    </dd>
  );
}

function VersionSources({ record: { version, job }, onOpen }) {
  const count = jobReferences(job).length;
  const change = CHANGES[job?.explore?.change];
  const label = 'v' + version + ' 原文';
  return (
    <div>
      {count ? (
        <details>
          <summary>{label} · {count} 条引文</summary>
          <JobReferences
            job={job}
            origin={'v' + version}
            onOpen={(id, ref) => onOpen(id, { ...ref, origin: label })}
          />
        </details>
      ) : (
        <p className="ob-muted">{label} · {job ? '暂无可核对的引文' : '未找到研究记录'}</p>
      )}
      {change && job.expectedVersion > 0 && (
        <p className="ob-muted">与 v{job.expectedVersion} 的材料对照 · {change}</p>
      )}
    </div>
  );
}

function VersionComparison({ versions, jobs, onOpen }) {
  const [selected, setSelected] = useState([versions.length - 2, versions.length - 1]);
  const [changesOnly, setChangesOnly] = useState(true);
  const pair = selected.map((i) => snapshot(versions[i], jobs));
  const sameVersion = selected[0] === selected[1];
  const changes = Object.keys(VERSION_FIELDS).filter((field) => {
    const [a, b] = pair.map((record) => record.values[field]);
    if (field === 'gaps') return a.length !== b.length || a.some((gap) => !b.includes(gap));
    return a !== b;
  });
  return (
    <details className="ob-versions">
      <summary>对照历史版本 · {versions.length} 版</summary>
      <div className="ob-version-options ob-row">
        <p role="status">
          {sameVersion ? '已选择同一版本' : changes.length ? changes.length + ' 项有变化' : '已记录的字段没有变化'}
        </p>
        <label>
          <input type="checkbox" checked={changesOnly} disabled={sameVersion} onChange={(e) => setChangesOnly(e.target.checked)} />
          只看变化
        </label>
      </div>
      <div className="ob-version-grid ob-version-pickers">
        <span>确认时间</span>
        {selected.map((index, side) => (
          <select
            key={side}
            value={index}
            aria-label={side ? '对照版本 B' : '对照版本 A'}
            onChange={(e) => setSelected(selected.map((n, i) => i === side ? Number(e.target.value) : n))}
          >
            {versions.map((v, i) => (
              <option key={v.version} value={i}>v{v.version} · {observationTime(v.confirmedAt)}</option>
            ))}
          </select>
        ))}
      </div>
      {!sameVersion && (
        <dl className="ob-version-fields">
          {Object.entries(VERSION_FIELDS).map(([field, label]) => {
            const changed = changes.includes(field);
            if (changesOnly && !changed) return null;
            return (
              <div key={field} className="ob-version-grid" data-field={field} data-changed={changed}>
                <dt>{label}<small>{changed ? '有变化' : '未变化'}</small></dt>
                {pair.map((record) => <VersionValue key={record.version} field={field} record={record} />)}
              </div>
            );
          })}
        </dl>
      )}
      <div className="ob-version-grid ob-version-sources">
        <span>依据原文</span>
        {(sameVersion ? pair.slice(0, 1) : pair).map((record) => (
          <VersionSources key={record.version} record={record} onOpen={onOpen} />
        ))}
      </div>
      <p className="ob-muted">日期与缺口按确认时的记录对照。引文编号只在各自版本内有效。</p>
    </details>
  );
}

function researchEvent(job, round) {
  if (job.mode !== 'verify' || !job.createdAt || !['completed', 'partial'].includes(job.status)) return;
  const { comparison, roles, brief, stage } = job.explore;
  if (stage !== 'done') return;
  const conflict = comparison?.conflictPeriod || comparison?.conflict;
  const weakened = comparison?.direction === 'weakens';
  const challenge = Object.values(roles ?? {}).some((role) =>
    role.findings.some((finding) => brief?.contra?.includes(finding.id) && finding.refs.length)
  );
  if (!conflict && !weakened && !challenge) return;
  const action = job.expectedVersion ? `复核 v${job.expectedVersion}` : '验证';
  return {
    job,
    version: job.expectedVersion,
    title: `第 ${round} 轮${action}`,
    time: job.createdAt,
    view: conflict
      ? comparisonNotice(comparison)
      : weakened
      ? '新证据削弱原判断。' + comparison.reason
      : '反方解释 · ' + brief.alternative,
  };
}

function ReviewTimeline({ createdAt, jobs, versions, checks, nextCheck, due, onOpen }) {
  // Jobs store their start time only. Keep it distinct from a confirmation or an actual check.
  const events = [
    ...(createdAt ? [{ version: 0, time: createdAt, title: '保存观察' }] : []),
    ...versions.map((v) => ({ version: v.version, time: v.confirmedAt, title: '确认判断 v' + v.version, view: v.view })),
    ...checks.map((c) => ({ version: c.version, time: c.checkedAt, title: '维持 v' + c.version + ' 原判', check: c })),
    ...jobs.map((job, i) => researchEvent(job, jobs.length - i)).filter(Boolean),
  ].sort((a, b) => Date.parse(a.time) - Date.parse(b.time) || a.version - b.version);
  return (
    <details className="ob-checks">
      <summary>判断与检查时间线 · {versions.length} 版 · {checks.length} 次检查</summary>
      <ol className="ob-timeline">
        {events.map(({ title, time, view, check, job }, index) => (
          <li key={job?.id ?? index} className={job ? 'ob-research-event' : undefined}>
            <div className="ob-row">
              <strong>{title}</strong>
              <time dateTime={time}>{job && '发起于 '}{observationTime(time)}</time>
            </div>
            {view && <p className="ob-prose">{view}</p>}
            {job && jobReferences(job).length > 0 && (
              <details>
                <summary>查看本轮引文</summary>
                <JobReferences job={job} onOpen={(id, ref) => onOpen(id, { ...ref, origin: title })} />
              </details>
            )}
            {check && (
              <>
                {check.resolvedGaps.length > 0 && (
                  <>
                    <p>已标记解决 {check.resolvedGaps.length} 项缺口</p>
                    <Gaps items={check.resolvedGaps} />
                  </>
                )}
                {check.nextCheck !== nextCheck && <p className="ob-muted">当时约定 {check.nextCheck} 再检查</p>}
              </>
            )}
          </li>
        ))}
        <li className="ob-row ob-scheduled">
          <strong>{due ? '已到检查日' : '下次检查'}</strong>
          <time dateTime={nextCheck}>{nextCheck}（北京）</time>
        </li>
      </ol>
    </details>
  );
}

export function ObservationReview({ createdAt, versions, jobs, checks = [], busy, check, onOpen }) {
  const [checking, setChecking] = useState(false);
  const latest = versions.at(-1);
  if (!latest) return null;
  const recent = checks.findLast((c) => c.version === latest.version);
  const nextCheck = recent?.nextCheck ?? latest.nextCheck;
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
          登记检查
        </button>
      </div>
      <p className="ob-check-result">
        {recent
          ? `最近检查 · ${observationTime(recent.checkedAt)} · 维持 v${recent.version} 原判`
          : `v${latest.version} 尚未登记检查`}
      </p>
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
        <JobReferences
          job={recorded}
          origin={'v' + latest.version}
          onOpen={(id, ref) => onOpen(id, { ...ref, origin: `v${latest.version} 原文` })}
        />
        <Gaps items={gaps} />
      </details>
      <ReviewTimeline
        createdAt={createdAt}
        jobs={jobs}
        versions={versions}
        checks={checks}
        nextCheck={nextCheck}
        due={due}
        onOpen={onOpen}
      />
      {versions.length > 1 && <VersionComparison versions={versions} jobs={jobs} onOpen={onOpen} />}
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
          <JobReferences
            job={previousJob}
            origin={'v' + previous.version}
            onOpen={(id, ref) => onOpen(id, { ...ref, origin: `v${previous.version} 原文` })}
          />
        </section>
        <section>
          <h3>本轮建议</h3>
          <p>{brief.claim ?? brief.focus}</p>
          <p className="ob-muted">{brief.rationale}</p>
          <JobReferences job={job} origin="本轮" onOpen={(id, ref) => onOpen(id, { ...ref, origin: '本轮原文' })} />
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
