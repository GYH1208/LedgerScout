import { useState } from 'react';
import { ArrowRight, Plus } from '@phosphor-icons/react';
import { noteBytes, observationRun } from './discovery-api.js';
import { observationTime } from './ObservationBrief.jsx';

const blankNote = { title: '', text: '' };

export default function ObservationMaterials({
  companies,
  suggestions,
  busy,
  ready,
  expectedVersion,
  verify,
}) {
  const [notes, setNotes] = useState([blankNote]);
  const [symbols, setSymbols] = useState([]);
  const [provider, setProvider] = useState('wiki');
  const [query, setQuery] = useState('');
  const [webGranted, setWebGranted] = useState(false);
  const available = companies.filter((c) => c.verification === 'verified' && c.documents?.length);
  const bytes = noteBytes(notes);
  const count = notes.filter((n) => n.text.trim()).length;
  const stale = symbols.some((symbol) => !available.some((company) => company.symbol === symbol));
  let body, issue;
  try {
    body = observationRun({ mode: 'verify', expectedVersion, notes, symbols, provider, query, webGranted });
  } catch (error) {
    issue = error.message;
  }

  const updateNote = (index, patch) => setNotes(notes.map((n, i) => (index === i ? { ...n, ...patch } : n)));
  function changeQuery(value) {
    setQuery(value);
    setWebGranted(false);
  }
  function submit(event) {
    event.preventDefault();
    if (busy || !ready || stale || !body) return;
    setWebGranted(false);
    verify(body);
  }
  return (
    <form className="ob-materials" onSubmit={submit} aria-label="验证材料">
      <h2>{expectedVersion ? '补充材料复核' : '用材料验证'}</h2>
      <p className="ob-muted">
        {expectedVersion
          ? '补充新材料即可，旧证据按原版本保留。'
          : '选一种或多种来源。优先找能区分不同解释的原文。'}
      </p>
      {notes.map((note, i) => (
        <div className="ob-note" key={i}>
          <div className="ob-row">
            <input
              aria-label={`材料 ${i + 1} 标题`}
              placeholder={`材料 ${i + 1} 的来源或标题（可选）`}
              value={note.title}
              maxLength={100}
              onChange={(e) => updateNote(i, { title: e.target.value })}
            />
            {i === 1 && (
              <button type="button" className="eq-link" onClick={() => setNotes(notes.slice(0, 1))}>
                移除
              </button>
            )}
          </div>
          <textarea
            rows={4}
            aria-label={`材料 ${i + 1} 正文`}
            value={note.text}
            placeholder="粘贴原文，尽量保留日期和适用范围…"
            onChange={(e) => updateNote(i, { text: e.target.value })}
          />
        </div>
      ))}
      <div className="ob-row">
        {notes.length < 2 && (
          <button type="button" className="eq-link" onClick={() => setNotes([...notes, blankNote])}>
            <Plus size={14} aria-hidden="true" />
            添加第二份材料
          </button>
        )}
        <span className="ob-muted">{bytes} / 16000 字节 · 每份最多 64 段</span>
      </div>
      {available.length > 0 && (
        <fieldset>
          <legend>本机已核验的公司</legend>
          <p className="ob-muted">最多选 3 家，每家最多使用 2 份已有正文，不刷新公司资料。</p>
          <div className="ob-cache">
            {available.map((company) => {
              const checked = symbols.includes(company.symbol);
              return (
                <label key={company.symbol}>
                  <input
                    aria-label={`选择缓存 ${company.symbol}`}
                    type="checkbox"
                    checked={checked}
                    disabled={!checked && symbols.length >= 3}
                    onChange={(e) =>
                      setSymbols(
                        e.target.checked
                          ? [...symbols, company.symbol]
                          : symbols.filter((s) => s !== company.symbol)
                      )
                    }
                  />
                  <span>
                    {company.symbol} · {company.name}
                    <small>
                      {company.documents.length} 份正文 · 快照 {observationTime(company.fetchedAt)}
                    </small>
                  </span>
                </label>
              );
            })}
          </div>
        </fieldset>
      )}
      {stale && (
        <p className="eq-error">
          所选公司缓存已变化。
          <button type="button" className="eq-link" onClick={() => setSymbols([])}>
            清空选择
          </button>
        </p>
      )}
      <fieldset>
        <legend>联网检索</legend>
        {suggestions && (
          <div className="ob-suggestions">
            {Object.entries({ buyer: '买方', seller: '卖方' }).map(
              ([side, label]) =>
                suggestions[side] && (
                  <button
                    key={side}
                    type="button"
                    className="eq-link"
                    onClick={() => changeQuery(suggestions[side])}
                  >
                    {label}建议 · {suggestions[side]}
                  </button>
                )
            )}
          </div>
        )}
        <div className="ob-search">
          <select
            aria-label="检索服务"
            value={provider}
            onChange={(e) => {
              setProvider(e.target.value);
              setWebGranted(false);
            }}
          >
            <option value="wiki">中文维基百科</option>
            <option value="brave">Brave 全网</option>
          </select>
          <input
            aria-label="检索关键词"
            maxLength={200}
            placeholder="独立关键词，最多 200 字符、75 词"
            value={query}
            onChange={(e) => changeQuery(e.target.value)}
          />
        </div>
        <label className="ob-consent">
          <input
            type="checkbox"
            checked={webGranted}
            disabled={!query.trim()}
            onChange={(e) => setWebGranted(e.target.checked)}
          />
          允许本轮联网检索
        </label>
        <p className="ob-muted">
          只向检索服务发送上方关键词。最多 5 条候选，读取 3 页正文，每页最多 15000 字节。摘要不作依据。
          {provider === 'brave' && 'Brave 检索可能产生费用。'}
        </p>
      </fieldset>
      <div className="ob-scope">
        <p>
          发送给模型的内容包括观察原话{expectedVersion > 0 && '、上版判断和检查条件'}
          {count > 0 && `、${count} 份粘贴材料`}
          {symbols.length > 0 && `、${symbols.join('、')} 缓存正文`}
          {webGranted && '、检索所得网页'}。
        </p>
        <p className="ob-muted">
          {webGranted ? '仅本轮联网。' : '不发起网页检索。'}完整验证通常调用模型 4
          次，可能产生费用。没有新增证据时不调用模型。
        </p>
      </div>
      {issue && (
        <p role="status" className={count || webGranted ? 'eq-error' : 'ob-muted'}>
          {issue}
        </p>
      )}
      {!ready && <p className="ob-muted">先在上方填写观察，并确认已配置模型。</p>}
      <button className="eq-primary" disabled={busy || !ready || stale || !body}>
        开始验证
        <ArrowRight size={16} aria-hidden="true" />
      </button>
    </form>
  );
}
