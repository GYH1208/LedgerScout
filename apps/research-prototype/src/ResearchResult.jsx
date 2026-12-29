import { sourceLabel, researchCitations, analysisRows, operationLabel } from './research-analysis.mjs';
import { ResearchPlan } from './ResearchDepth.jsx';
import { ResearchExport } from './ResearchExport.jsx';
import './research-result.css';

const locationOf = (e) =>
  e.calculation
    ? operationLabel(e)
    : e.locator.page
      ? '第 ' + e.locator.page + ' 页'
      : '段落' + e.locator.start;
const statuses = {
  completed: '研究完成',
  partial: '部分研究结果',
  awaiting_user: '需要补充材料',
  failed: '研究未完成',
  cancelled: '研究已取消',
  exhausted: '预算已用尽',
};
function Citation({ item, row, onEvidence }) {
  const { number, title, evidence } = item;
  const location = locationOf(evidence);
  const label = row ? `第 ${row} 条结论，引用 [${number}]` : `查看引用 ${number}`;
  return (
    <button
      type="button"
      className={row ? 'matrix-citation' : 'citation'}
      aria-label={`${label}，${title}，${location}`}
      title={`${title} · ${location}`}
      onClick={(event) => onEvidence(evidence.id, event.currentTarget)}
    >
      {row ? `引用 [${number}]` : `[${number}]`}
    </button>
  );
}

function CitationMatrix({ cited, claims, onEvidence }) {
  const columns = new Map();
  for (const ref of cited) if (ref.uses) columns.set(ref.sourceKey, ref);
  const sources = [...columns.values()];
  return (
    <details className="research-matrix" open={claims.length <= 6}>
      <summary>结论与来源</summary>
      <p>
        点编号查看依据。“未关联”表示未引用该来源。
        {sources.length > 2 && <span className="matrix-hint">窄屏可左右滑动。</span>}
      </p>
      <div className="matrix-scroll" tabIndex={0} role="region" aria-label="结论与来源对照">
        <table aria-label="结论与来源" style={{ '--sources': sources.length }}>
          <thead>
            <tr>
              <th scope="col">结论</th>
              {sources.map(({ sourceKey, title, origins }) => (
                <th scope="col" key={sourceKey}>{title}{origins.length > 1 && <small>联合分析</small>}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {claims.map(({ text, refs }, i) => (
              <tr key={i}>
                <th scope="row">{text}</th>
                {sources.map(({ sourceKey }) => {
                  const links = refs.filter((ref) => ref.sourceKey === sourceKey);
                  return (
                    <td key={sourceKey}>
                      {links.length ? links.map((ref) => (
                        <Citation key={ref.number} item={ref} row={i + 1} onEvidence={onEvidence} />
                      )) : '未关联'}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

export function ResearchResult({ run, onEvidence, resume, busy }) {
  const { cited, claims, linked, labels, note } = researchCitations(run);
  return (
    <div className="answer live-answer research-result">
      <h1>文本研究结果</h1>
      <div className="research-assessment" role="group" aria-label="研究进度与引用方式">
        <span className="status-badge">{statuses[run.status ?? run.task.status]}</span>
        {labels.map((item) => <span key={item}>{item}</span>)}
      </div>
      {note && <p className="research-citation-note">{note}</p>}
      <ResearchPlan task={run.task} />
      <section className="live-answer-text">
        {claims.length
          ? claims.map(({ text, refs }, i) => (
              <p key={i}>
                {text}
                {!refs.length && <small className="missing-citation">（缺少有效引用）</small>}
                {refs.map((ref) => <Citation key={ref.number} item={ref} onEvidence={onEvidence} />)}
              </p>
            ))
          : run.answer}
      </section>
      {linked > 0 && <CitationMatrix cited={cited} claims={claims} onEvidence={onEvidence} />}
      {cited.length > 0 && (
        <section className="sources">
          <h2>引用材料</h2>
          {cited.map(({ evidence, number, title, source, origins, uses }) => (
            <button
              type="button"
              key={evidence.id}
              className="live-query-link"
              onClick={(event) => onEvidence(evidence.id, event.currentTarget)}
            >
              <span>
                [{number}] {title} · {locationOf(evidence)}
                <small>
                  {origins.length > 1 ? `${origins.length} 份材料联合分析` : `${sourceLabel(source)} · 快照版本${source.revision}`}
                  {uses > 1 && ` · ${uses} 条结论引用了同一份证据`}
                </small>
              </span>
            </button>
          ))}
        </section>
      )}
      {run.warnings.map((w, i) => (
        <p className="result-footnote" key={i}>
          {w}
        </p>
      ))}
      <p className="result-footnote">
        模型 {run.task.budget.models} 次 · 工具 {run.task.budget.tools} 次 · 数据 HTTP {run.task.budget.http} 次
        · {(run.task.budget.elapsedMs / 1000).toFixed(1)} 秒<br />
        供应商已报告 {run.tokenUsage.totalTokens} Token
        {run.tokenUsage.unknownRequests ? `；${run.tokenUsage.unknownRequests} 次用量未知` : ''}
      </p>
      <ResearchExport run={run} />
      {run.resumable && (
        <button className="text-action" disabled={busy} onClick={() => resume(run)}>
          恢复本轮研究
        </button>
      )}
    </div>
  );
}
export function ResearchEvidence({ data }) {
  const rows = analysisRows(data.evidence);
  const joint = data.origins?.length > 1;
  return (
    <div className="evidence-content live-evidence research-evidence">
      <div className="evidence-kicker">
        {joint ? `${data.origins.length} 份材料联合分析` : sourceLabel(data.source)} ·{' '}
        {data.evidence.calculation ? '分析结果' : ['csv', 'xlsx'].includes(data.source.kind) ? '表格快照' : '原始材料快照'}
      </div>
      <h3>{joint ? data.origins.map((s) => s.title).join('、') : data.source.title}</h3>
      {data.source.web && (
        <p className="full-address">
          {joint && `${data.source.title} · `}
          {data.source.web.provider === 'wiki' ? '中文维基百科' : 'Brave'} · 检索时间{' '}
          {data.source.web.retrievedAt}
          <br />
          原始网址 {data.source.web.url}
          <br />
          {data.source.pageSnapshot ? '正文已提取，请核对原网页。' : '摘录可能经过编辑，请核对原网页。'}
        </p>
      )}
      <p>
        {locationOf(data.evidence)} · 字符 {data.evidence.locator.charStart + 1}–{data.evidence.locator.charEnd}{' '}
        {!joint && `· 版本 ${data.source.revision}`}
      </p>
      <p className="muted">
        {joint && `${data.source.title} · `}
        快照保存于 {new Date(data.source.fetchedAt).toLocaleString('zh-CN')}。发布日期请查原文。
      </p>

      {rows.length > 0 ? (
        <>
          <dl className="analysis-rows">
            {rows.map(([key, value, detail], i) => (
              <div key={i}>
                <dt>{key}</dt>
                <dd>{value}</dd>
                {detail && <dd className="muted">{detail}</dd>}
              </div>
            ))}
          </dl>
          <details>
            <summary>查看分析参数与原始结果</summary>
            <blockquote className="research-evidence-text">{data.evidence.text}</blockquote>
          </details>
        </>
      ) : (
        <blockquote className="research-evidence-text">{data.evidence.text}</blockquote>
      )}
      <p className="result-footnote full-address">
        {joint ? (
          data.origins.map((s, i) => (
            <span key={i}>
              {s.title} · 快照哈希 {s.hash}
              <br />
            </span>
          ))
        ) : (
          <>快照哈希 {data.source.hash}</>
        )}
        {data.source.fileHash && (
          <>
            <br />
            {joint && `${data.source.title} · `}文件哈希 {data.source.fileHash}
          </>
        )}
      </p>
    </div>
  );
}
