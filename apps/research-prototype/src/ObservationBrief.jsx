import { useEffect, useState } from 'react';
import { ArrowSquareOut, Sparkle, X } from '@phosphor-icons/react';
import { Drawer, useNarrow } from './App.jsx';
import { quoteLocation } from './discovery-api.js';
import { QuarterlyPayments, CostWaterfall } from './ObservationAmounts.jsx';
import { comparisonNotice } from './observation-amounts.mjs';

export const STAGES = {
  frame: '拆解观察',
  collect: '读取材料',
  single: '单次验证',
  industry: '产业研究',
  business: '商业分析',
  challenge: '独立反方',
  synthesis: '综合取舍',
  done: '完成',
};
export const JOB_STATUS = {
  loading: '进行中',
  completed: '已完成',
  partial: '部分完成',
  failed: '失败',
  cancelled: '已取消',
  interrupted: '已中断',
  exhausted: '预算耗尽',
};
export const CHANGES = {
  new: '新增材料',
  restated: '可能涉及同期间重列，请核对原文',
  'not-comparable': '口径可能不可比，请核对范围',
  missing: '材料缺失',
  unchanged: '原文未变化',
};
export const SIGNAL_FIELDS = {
  subject: '检查对象',
  basis: '范围与口径',
  period: '时间范围',
  supports: '何时支持',
  weakens: '何时削弱',
  ifMissing: '数据缺失时',
};
const DECISIONS = { hypothesis: '待验证假设', investigate: '优先调查', defer: '暂缓' };
const ATTRIBUTION = {
  issuer: '公司披露',
  customer: '客户说法',
  other: '其他来源',
  unknown: '来源身份未核实',
};
const KINDS = { note: '粘贴材料', web: '网页正文', filing: '公司缓存' };
const ROLE_LABELS = { industry: '产业研究员', business: '商业分析师', challenge: '独立反方' };
const SINGLE_LABELS = { business: '支持线索', challenge: '反方线索' };
const DIRECTIONS = {
  supports: '新证据支持原判断',
  weakens: '新证据削弱原判断',
  flat: '两期金额持平',
  'not-comparable': '新旧证据不可直接比较',
  insufficient: '证据不足，暂难比较',
};

export function observationTime(value) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  if (!value || !Number.isFinite(Date.parse(value))) return '未知';
  return new Date(value).toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour12: false,
    dateStyle: 'medium',
    timeStyle: 'short',
  });
}

export function Gaps({ items }) {
  if (!items?.length) return null;
  return (
    <ul className="ob-gaps">
      {[...new Set(items)].map((text) => (
        <li key={text}>{text}</li>
      ))}
    </ul>
  );
}

export function SignalDetails({ signal }) {
  return (
    <dl className="ob-signal">
      {Object.entries(SIGNAL_FIELDS).map(([key, label]) => (
        <div key={key}>
          <dt>{label}</dt>
          <dd>{signal[key]}</dd>
        </div>
      ))}
    </dl>
  );
}

// Each job has its own original texts. Repeated quotations share a number
// across the brief, the three analyses and the evidence panel.
function citationIndex(roles, brief, context = []) {
  const findings = Object.keys(ROLE_LABELS).flatMap((role) => roles?.[role]?.findings ?? []);
  const all = new Map();
  function numbered(ref) {
    const key = JSON.stringify([ref.passageId, ref.quote]);
    if (!all.has(key)) all.set(key, { ...ref, number: all.size + 1 });
    return all.get(key);
  }
  function group(ids = []) {
    const refs = ids.flatMap((id) => findings.find((f) => f.id === id)?.refs ?? []);
    return [...new Set(refs.map(numbered))];
  }
  const pro = group(brief?.pro),
    contra = group(brief?.contra);
  // numbered() interns references by passage and literal quote, even across roles.
  const shared = pro.filter((ref) => contra.includes(ref));
  for (const finding of findings) finding.refs.forEach(numbered);
  for (const ref of context) numbered(ref);
  return {
    pro: pro.filter((ref) => !shared.includes(ref)),
    contra: contra.filter((ref) => !shared.includes(ref)),
    shared,
    numbered,
    all: [...all.values()],
  };
}

// Only role citations are authorized as a baseline for a future comparison.
export function baselineReferences(job) {
  const { roles, brief, context = [] } = job?.explore ?? {};
  return citationIndex(roles, brief).all.filter(
    ref => !context.some(item => item.passageId === ref.passageId && item.quote === ref.quote),
  );
}

function jobCitationIndex(job) {
  const { roles, brief, context = [], comparison } = job?.explore ?? {};
  const extra = [...context, ...(brief?.calculation?.refs ?? [])];
  if (comparison?.conflict) extra.push(comparison.conflict);
  return citationIndex(roles, brief, extra);
}

export function jobReferences(job) {
  return jobCitationIndex(job).all;
}

function Citation({ reference, open, origin }) {
  return (
    <button className="ob-citation" onClick={() => open(reference)}>
      <span className="ob-number">{origin && origin + ' '}[{reference.number}]</span>
      <q>{reference.quote}</q>
      <ArrowSquareOut size={15} aria-hidden="true" />
    </button>
  );
}

function SourceLinks({ refs, open, label }) {
  if (!refs.length) return null;
  return (
    <span className="ob-sources">
      {refs.map((ref, i) => (
        <button
          className="ob-ref"
          key={i}
          aria-label={`${label}原文 ${i + 1}`}
          aria-description={`本轮引文 ${ref.number}`}
          title={ref.quote}
          onClick={() => open(ref)}
        >
          [{ref.number}]
        </button>
      ))}
    </span>
  );
}

export function JobReferences({ job, onOpen, origin }) {
  const refs = jobReferences(job);
  if (!refs.length)
    return (
      <p className="ob-muted">
        {job?.mode === 'frame' ? '仅有假设，尚未核对原文。' : '本轮没有可核对的引文。'}
      </p>
    );
  return refs.map((reference, i) => (
    <Citation key={i} reference={reference} origin={origin} open={(ref) => onOpen(job.id, ref)} />
  ));
}

export function EvidenceComparison({ previous, previousJob, job, onOpen }) {
  const { comparison } = job.explore;
  if (!comparison || !previous) return null;
  const conflict = comparison.conflictPeriod || comparison.conflict;
  const current = jobCitationIndex(job);
  const prior = jobCitationIndex(previousJob);
  const version = 'v' + previous.version;
  function entry(index, jobId, reference, label, origin) {
    if (!reference) return null;
    const ref = { ...index.numbered(reference), origin: origin === version ? version + ' ' + label : label };
    return { label, ref, origin, open: () => onOpen(jobId, ref) };
  }
  const before = entry(prior, previous.jobId, comparison.previous, '上期基准', version);
  const after = entry(current, job.id, comparison.current, comparison.conflict ? '本轮记录 A' : '本轮原文', '本轮');
  const other = entry(current, job.id, comparison.conflict, '本轮冲突记录 B', '本轮');
  return (
    <section className="ob-comparison" aria-label="新旧证据对照" data-conflict={Boolean(conflict)}>
      <h2>{conflict ? '结算记录有冲突，暂缓比较' : DIRECTIONS[comparison.direction]}</h2>
      <p>{comparison.reason}</p>
      {before && after && (
        <QuarterlyPayments comparison={comparison} openPrevious={before.open} openCurrent={after.open} />
      )}
      <div className="ob-columns">
        {[before, after, other].filter(Boolean).map(({ label, ref, origin, open }) => (
          <section key={label}>
            <h3>{label}</h3>
            <Citation reference={ref} origin={origin} open={open} />
          </section>
        ))}
      </div>
    </section>
  );
}

// Prefer an intact opening clause. Expand in place to read the original wording.
function excerpt(text, limit) {
  if (text.length <= limit) return text;
  const prefix = Array.from(text).slice(0, limit).join('');
  const complete = prefix.match(/^.{8,}?[。？！]/u);
  if (complete) return complete[0];
  const clause = prefix.match(/^.{8,}?[：；]/u) ?? prefix.match(/^.{8,}，/u);
  return (clause?.[0] ?? prefix).replace(/[：；，]$/, '') + '…';
}

export function ObservationBrief({ job, onOpen }) {
  const [expanded, setExpanded] = useState(false);
  const { brief, comparison } = job.explore;
  const notice = comparisonNotice(comparison);
  const { pro, contra, shared, numbered } = jobCitationIndex(job);
  const background = [...new Set((job.explore.context ?? []).map(numbered))];
  const { signal, calculation } = brief;
  const gap = brief.gaps[0] ?? job.gaps?.[0];
  const preview = (text, limit = 48) => expanded ? text : excerpt(text, limit);
  const heading = !expanded && brief.focus.length > 34 && brief.focus.match(/^(.{8,32})：/u);
  return (
    <article className="ob-brief">
      <div className="ob-label">
        <Sparkle size={18} weight="fill" aria-hidden="true" />
        {DECISIONS[brief.decision]}
        {job.mode === 'verify' && <span className="ob-muted">· {job.strategy === 'single' ? '单次验证' : '三方深查'}</span>}
      </div>
      <h2>{heading ? heading[1] : preview(brief.focus, 34)}</h2>
      {brief.claim && <p><strong>待验证判断</strong> {preview(brief.claim)}</p>}
      <p>
        <strong>{job.mode === 'frame' ? '理由' : '依据'}</strong> {preview(brief.rationale)}
        <SourceLinks refs={pro} open={onOpen} label="支持" />
      </p>
      {calculation && (
        <>
          <CostWaterfall key={job.id} data={calculation.breakdown} />
          <p className="ob-calculation">
            <strong>{calculation.label}</strong> {calculation.expression}
            <SourceLinks refs={calculation.refs.map(numbered)} open={onOpen} label="计算" />
          </p>
        </>
      )}
      <p>
        <strong>替代解释</strong> {preview(brief.alternative, 40)}
        <SourceLinks refs={contra} open={onOpen} label="反方" />
        {notice && (
          <span className="ob-shared ob-hold">
            {notice}
            {comparison.conflict && (
              <SourceLinks refs={[numbered(comparison.conflict)]} open={onOpen} label="冲突" />
            )}
          </span>
        )}
        {job.mode === 'verify' && !notice && !contra.length && !shared.length && (
          <span className="ob-shared">本轮未找到直接反证</span>
        )}
        {shared.length > 0 && (
          <span className="ob-shared">
            共同依据
            <SourceLinks refs={shared} open={onOpen} label="共同依据" />
          </span>
        )}
      </p>
      {background.length > 0 && (
        <p className="ob-review-note">
          <strong>背景原文</strong> 本机核对过以下原句，不计作独立证据。
          <SourceLinks refs={background} open={onOpen} label="背景" />
        </p>
      )}
      {brief.signalWarning && <p role="status" className="eq-warning"><strong>需要核对</strong> {brief.signalWarning}</p>}
      <div className="ob-next">
        <h3>下次检查 <span>· {preview(signal.period, 25)}</span></h3>
        <p>{preview(signal.subject, 48)}</p>
        {gap && <p className="ob-gap"><strong>关键缺口</strong> {preview(gap, 48)}</p>}
        <details onToggle={(e) => setExpanded(e.currentTarget.open)}>
          <summary>{expanded ? '收起详情' : brief.reviewNote ? '展开本机复核、理由与改判条件' : '展开完整理由与改判条件'}</summary>
          {brief.reviewNote && (
            <p className="ob-review-note"><strong>本机复核</strong> {brief.reviewNote}</p>
          )}
          <SignalDetails signal={signal} />
        </details>
      </div>
    </article>
  );
}

function ObservationLinks({ job, onOpen, index }) {
  const { brief, comparison, context = [] } = job.explore;
  if (!brief || !index.all.length) return null;
  const { all, numbered, pro, contra, shared } = index;
  const background = context.map(numbered);
  const inputs = brief.calculation?.refs.map(numbered) ?? [];
  const conflict = comparison?.conflict && numbered(comparison.conflict);
  return (
    <details className="ob-disclosure ob-relations">
      <summary>判断与证据关系 · {all.length} 条引文</summary>
      <p>{brief.claim || brief.focus}</p>
      <p className="ob-muted">按本轮分析的引用位置标记。共同依据只计一次，横线表示未关联。</p>
      <table aria-label="本轮引文与支持、反方分析的关联">
        <thead><tr><th scope="col">原文</th><th scope="col">支持</th><th scope="col">反方</th><th scope="col">用途</th></tr></thead>
        <tbody>
          {all.map(ref => {
            const both = shared.includes(ref);
            const supports = both || pro.includes(ref);
            const challenges = both || contra.includes(ref);
            const usages = [
              conflict === ref && '冲突记录',
              background.includes(ref) && '背景原文',
              inputs.includes(ref) && '核算依据',
              both && '共同依据',
            ].filter(Boolean);
            return (
              <tr key={ref.number}>
                <th scope="row">
                  <button type="button" onClick={() => onOpen(job.id, ref)} aria-label={'核对引文 ' + ref.number + '，' + ref.quote}>
                    [{ref.number}] {excerpt(ref.quote, 42)}
                  </button>
                </th>
                <td>{supports ? '引用' : '—'}</td>
                <td>{challenges ? '引用' : '—'}</td>
                <td>{usages.join('、') || (supports ? '支持线索' : challenges ? '反方线索' : '其他引文')}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </details>
  );
}

export function RoleResults({ job, onOpen }) {
  const { roles, brief } = job.explore;
  if (!roles || !Object.keys(roles).length) return null;
  const index = jobCitationIndex(job);
  const { numbered, shared } = index;
  const single = job.strategy === 'single';
  return (
    <>
      <ObservationLinks job={job} onOpen={onOpen} index={index} />
      <details className="ob-disclosure">
        <summary>{single ? '正反依据与原文' : '三方分析与原文'}</summary>
        <p className="ob-muted">
          {single ? '正反分析来自同一次模型调用。' : '三方使用同一模型。'}请核对原话和来源，同源引文只算一份依据。
        </p>
        {shared.length > 0 && (
          <p className="ob-muted">
            {shared.map((ref) => `[${ref.number}]`).join(' ')} 为共同依据，下方保留对同一原句的不同解读。
          </p>
        )}
        {Object.entries(single ? SINGLE_LABELS : ROLE_LABELS).map(([id, label]) => {
          const result = roles[id];
          return (
            <section key={id} className="ob-role">
              <h3>{label}</h3>
              {!result ? (
                <p className="ob-muted">本阶段尚无结果。</p>
              ) : (
                <>
                  {result.hypothesis && <p>{result.hypothesis}</p>}
                  {!result.findings.length && <p className="ob-muted">未找到可引用的原文。</p>}
                  {result.findings.map((finding) => (
                    <div key={finding.id} className="ob-finding">
                      <div className="ob-label">
                        {ATTRIBUTION[finding.attribution]}
                        {brief?.pro.includes(finding.id) && ' · 支持依据'}
                        {brief?.contra.includes(finding.id) && ' · 反对依据'}
                      </div>
                      {finding.refs.map((ref, i) => (
                        <Citation key={i} reference={numbered(ref)} open={(r) => onOpen(job.id, r)} />
                      ))}
                      <p>
                        <strong>分析推断</strong> {finding.inference}
                      </p>
                    </div>
                  ))}
                  {result.gaps.length > 0 && (
                    <>
                      <h4>未解决的问题</h4>
                      <Gaps items={result.gaps} />
                    </>
                  )}
                </>
              )}
            </section>
          );
        })}
      </details>
    </>
  );
}

export function JobDetails({ job }) {
  const { counts, tokenUsage, explore } = job;
  const gaps = [...new Set([...(job.gaps ?? []), ...(explore.brief?.gaps ?? [])])];
  return (
    <details className="ob-disclosure">
      <summary>来源、缺口与用量{gaps.length > 0 && <span> · {gaps.length} 项缺口</span>}</summary>
      <p>
        {job.mode === 'frame' ? '假设拆解' : job.expectedVersion ? '材料复核' : '材料验证'} ·{' '}
        {JOB_STATUS[job.status]} · {STAGES[explore.stage]}
      </p>
      <p className="ob-muted">
        {observationTime(job.createdAt)} 北京时间 · {job.id}
      </p>
      {job.error && /^[A-Z_]+$/.test(job.error) && <p className="ob-muted">错误代码 {job.error}</p>}
      {job.symbols?.length > 0 && <p>已选缓存公司 {job.symbols.join('、')}</p>}
      {job.checks?.map((check, i) => (
        <p key={i}>
          {check.symbol} · {check.sourceId} · {observationTime(check.checkedAt)}
          <br />
          {check.reason || check.status}
        </p>
      ))}
      {job.errors?.map((error, i) => (
        <p className="eq-error" key={i}>
          {error.symbol} {error.code}
        </p>
      ))}
      {gaps.length ? (
        <Gaps items={gaps} />
      ) : (
        <p className="ob-muted">未列出额外缺口，请结合本轮实际范围判断。</p>
      )}
      <p className="ob-muted">
        模型 {counts.modelRequests} 次 · 工具 {counts.toolCalls} 次 · 数据请求 {counts.dataHttpRequests} 次 ·{' '}
        {(counts.elapsedMs / 1000).toFixed(1)} 秒 · Token {tokenUsage.totalTokens}
        {tokenUsage.unknownRequests > 0 && `（${tokenUsage.unknownRequests} 次用量未知）`}
      </p>
      {job.resumeOf && <p className="ob-muted">恢复自主任务 {job.resumeOf}，用量累计。</p>}
    </details>
  );
}

function verifiedLink(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

function Passage({ passage, reference }) {
  const { number, quote } = reference;
  const index = quoteLocation(passage.text, reference);
  const href = verifiedLink(passage.url);
  return (
    <>
      <p className="ob-label">
        {reference.origin && `${reference.origin} · `}[{number}] {KINDS[passage.kind]}
        {passage.symbol && ` · ${passage.symbol}`}
      </p>
      <h3>{passage.title}</h3>
      <dl className="eq-definition">
        <dt>原始发布</dt>
        <dd>{observationTime(passage.publishedAt)}</dd>
        <dt>获取时间</dt>
        <dd>{observationTime(passage.fetchedAt)}</dd>
        <dt>片段起点</dt>
        <dd>{passage.start}</dd>
        <dt>原始定位</dt>
        <dd>{passage.chunkId ?? passage.id}</dd>
      </dl>
      <p className="ob-muted">时间按北京时间显示，缺少发布日期时保留未知。</p>
      {index < 0 && <p className="eq-warning">未定位到完整引文，请核对本轮只读原文。</p>}
      <blockquote>
        {index < 0 ? (
          passage.text
        ) : (
          <>
            {passage.text.slice(0, index)}
            <mark>{quote}</mark>
            {passage.text.slice(index + quote.length)}
          </>
        )}
      </blockquote>
      {href && (
        <a href={href} target="_blank" rel="noreferrer noopener">
          打开来源网页 ↗
        </a>
      )}
      <details>
        <summary>来源标识与内容哈希</summary>
        <p>{passage.sourceId}</p>
        <p>{passage.hash}</p>
      </details>
    </>
  );
}

export function ObservationEvidence({ api, panel, close }) {
  const [response, setResponse] = useState(null);
  const narrow = useNarrow();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    api
      .observationPassage(panel.observationId, panel.jobId, panel.reference.passageId, signal)
      .then((passage) => {
        if (!signal.aborted) setResponse({ panel, passage });
      })
      .catch((error) => {
        if (!signal.aborted) setResponse({ panel, error: error.message });
      });
    return () => controller.abort();
  }, [api, panel]);
  const content = (
    <div className="eq-evidence-body" key={panel.jobId + panel.reference.passageId}>
      {response?.panel !== panel ? (
        <p role="status">读取本轮原文…</p>
      ) : response.error ? (
        <p role="alert" className="eq-error">
          {response.error}
        </p>
      ) : (
        <Passage passage={response.passage} reference={panel.reference} />
      )}
    </div>
  );
  if (narrow)
    return (
      <Drawer title="观察证据" onClose={close} className="ob-evidence-drawer">
        <aside className="ob-evidence" aria-label="观察证据原文">
          {content}
        </aside>
      </Drawer>
    );
  return (
    <aside className="eq-evidence eq-evidence-open ob-evidence" aria-label="观察证据原文">
      <header>
        <h2>观察证据</h2>
        <button className="eq-button" aria-label="关闭观察证据" onClick={close}>
          <X size={17} />
        </button>
      </header>
      {content}
    </aside>
  );
}
