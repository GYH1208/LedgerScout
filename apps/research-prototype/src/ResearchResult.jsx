import { ResearchPlan } from './ResearchDepth.jsx';
import { ResearchExport } from './ResearchExport.jsx';
import './research-result.css';

const label = {
  user_text: '用户提供文本', pdf: 'PDF', txt: 'TXT', markdown: 'Markdown',
  docx: 'DOCX', csv: 'CSV', xlsx: 'XLSX',
};
const locationOf = (e) => e.calculation ? '表格计算' : (e.locator.page ? '第 ' + e.locator.page + ' 页' : '段落' + e.locator.start);
const statuses = {
  completed: '研究完成',
  partial: '部分研究结果',
  awaiting_user: '需要补充材料',
  failed: '研究未完成',
  cancelled: '研究已取消',
  exhausted: '预算已用尽',
};
export function ResearchResult({ run, onEvidence, resume, busy }) {
  const cited = run.evidence.filter((e) => run.citedEvidenceIds.includes(e.id));
  const citations = new Map(cited.map((e, i) => [e.id, {
    number: i + 1,
    title: run.sources.find((s) => s.id === e.sourceId)?.title,
    location: locationOf(e),
  }]));
  return (
    <div className="answer live-answer research-result">
      <h1>文本研究结果</h1>
      <div className="coverage">
        <span className="status-badge">{statuses[run.status ?? run.task.status]}</span>
        {cited.length > 0 && (
          <span>{run.claims?.length
            ? '点击结论后的编号核对依据，引用是否支持结论仍需判断。'
            : '引用仅对应整篇回答，未逐条关联结论。'}</span>
        )}
      </div>
      <ResearchPlan task={run.task}/>
      <section className="live-answer-text">
        {run.claims?.length ? run.claims.map((claim, i) => {
          const ids = claim.evidenceIds.filter((id) => citations.has(id));
          return (
            <p key={i}>
              {claim.text}
              {!ids.length && <small className="missing-citation">（缺少有效引用）</small>}
              {ids.map((id) => {
                const { number, title, location } = citations.get(id);
                return (
                  <button
                    key={id}
                    className="citation"
                    aria-label={`查看引用 ${number}，${title}，${location}`}
                    title={`${title} · ${location}`}
                    onClick={(event) => onEvidence(id, event.currentTarget)}
                  >[{number}]</button>
                );
              })}
            </p>
          );
        }) : run.answer}
      </section>
      {cited.length > 0 && (
        <section className="sources">
          <h2>引用材料</h2>
          {cited.map((e, i) => {
            const source = run.sources.find((s) => s.id === e.sourceId);
            return (
              <button
                key={e.id}
                className="live-query-link"
                onClick={(event) => onEvidence(e.id, event.currentTarget)}
              >
                <span>
                  [{i + 1}] {source?.title} · {locationOf(e)}
                  <small>
                    {source?.pageSnapshot ? '网页正文' : label[source?.kind]} · 快照版本{source?.revision}
                  </small>
                </span>
              </button>
            );
          })}
        </section>
      )}
      {run.warnings.map((w, i) => (
        <p className="result-footnote" key={i}>
          {w}
        </p>
      ))}
      <p className="result-footnote">
        模型 {run.task.budget.models} 次 · 工具 {run.task.budget.tools} 次 · 数据 HTTP {run.task.budget.http}{' '}
        次 · {(run.task.budget.elapsedMs / 1000).toFixed(1)} 秒<br />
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
  return (
    <div className="evidence-content live-evidence">
      <div className="evidence-kicker">
        {data.source.pageSnapshot ? '网页正文' : data.source.web ? '网页摘录' : label[data.source.kind]} · {['csv', 'xlsx'].includes(data.source.kind) ? '表格快照' : '原始材料快照'}
      </div>
      <h3>{data.source.title}</h3>
      {data.source.web && <p className="full-address">
        {data.source.web.provider === 'wiki' ? '中文维基百科' : 'Brave'} · 检索时间 {data.source.web.retrievedAt}
        <br />原始网址 {data.source.web.url}<br />{data.source.pageSnapshot ? '正文已提取，请核对原网页。' : '摘录可能经过编辑，请核对原网页。'}
      </p>}
      <p>
        {locationOf(data.evidence)} · 字符 {data.evidence.locator.charStart + 1}–
        {data.evidence.locator.charEnd} · 版本 {data.source.revision}
      </p>
      <p className="muted">
        保存于 {new Date(data.source.fetchedAt).toLocaleString('zh-CN')}；该时间不是内容发布时间。
      </p>
      <blockquote className="research-evidence-text">{data.evidence.text}</blockquote>
      <p className="result-footnote full-address">
        快照哈希 {data.source.hash}
        {data.source.fileHash && (
          <>
            <br />
            文件哈希 {data.source.fileHash}
          </>
        )}
      </p>
    </div>
  );
}
