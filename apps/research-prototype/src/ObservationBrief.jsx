import { useEffect, useState } from 'react';
import { ArrowSquareOut, Sparkle, X } from '@phosphor-icons/react';
import { Drawer, useNarrow } from './App.jsx';
import { quoteLocation } from './discovery-api.js';

export const STAGES = {
  frame: '拆解观察',
  collect: '读取材料',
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
function citationIndex(roles, brief) {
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
  for (const finding of findings) finding.refs.forEach(numbered);
  return { pro, contra, numbered, all: [...all.values()] };
}

function Citation({ reference, open }) {
  return (
    <button className="ob-citation" onClick={() => open(reference)}>
      <span className="ob-number">[{reference.number}]</span>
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

export function JobReferences({ job, onOpen }) {
  const refs = citationIndex(job?.explore?.roles, job?.explore?.brief).all;
  if (!refs.length)
    return (
      <p className="ob-muted">
        {job?.mode === 'frame' ? '仅有假设，尚未核对原文。' : '本轮没有可核对的引文。'}
      </p>
    );
  return refs.map((reference, i) => (
    <Citation key={i} reference={reference} open={(ref) => onOpen(job.id, ref)} />
  ));
}

export function ObservationBrief({ brief, roles, onOpen }) {
  const { pro, contra } = citationIndex(roles, brief);
  return (
    <article className="ob-brief">
      <div className="ob-label">
        <Sparkle size={18} weight="fill" aria-hidden="true" />
        {DECISIONS[brief.decision]}
      </div>
      <h2>{brief.focus}</h2>
      <p>
        {brief.rationale}
        <SourceLinks refs={pro} open={onOpen} label="支持" />
      </p>
      <h3>最强替代解释</h3>
      <p>
        {brief.alternative}
        <SourceLinks refs={contra} open={onOpen} label="反方" />
      </p>
      <div className="ob-next">
        <h3>下次只追一个信号</h3>
        <p>{brief.signal.subject}</p>
        <p className="ob-muted">
          {brief.signal.basis} · {brief.signal.period}
        </p>
        <details>
          <summary>什么会改变判断</summary>
          <SignalDetails signal={brief.signal} />
        </details>
      </div>
    </article>
  );
}

export function RoleResults({ job, onOpen }) {
  const { roles, brief } = job.explore;
  if (!roles || !Object.keys(roles).length) return null;
  const { numbered } = citationIndex(roles, brief);
  return (
    <details className="ob-disclosure">
      <summary>三方分析与原文</summary>
      <p className="ob-muted">三方使用同一模型。请核对原话和来源，同源引文只算一份依据。</p>
      {Object.entries(ROLE_LABELS).map(([id, label]) => {
        const result = roles[id];
        return (
          <section key={id} className="ob-role">
            <h3>{label}</h3>
            {!result ? (
              <p className="ob-muted">本阶段尚无结果。</p>
            ) : (
              <>
                <p>{result.hypothesis}</p>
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
        [{number}] {KINDS[passage.kind]}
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
