import { useState } from 'react';
import { kinds, outcomes, saveCommand } from './memory-model.js';

const primaryLabels = { create: '保存记忆', edit: '保存记忆', review: '保存复盘', supersede: '确认取代', delete: '确认删除' };

export function MemoryForm({ mode, item, previous, commit, busy, close, error }) {
  const [validation, setValidation] = useState('');
  const editing = mode === 'create' || mode === 'edit';
  const reject = mode === 'delete' && item.status === 'pending';
  const [text, setText] = useState(item?.text || '');
  function submit(event) {
    event.preventDefault();
    if (busy) return;
    const fields = Object.fromEntries(new FormData(event.currentTarget));
    let command;
    try {
      if (editing) command = saveCommand(fields, item);
      else {
        command = { action: mode, id: item.id, revision: item.revision };
        if (mode === 'review') Object.assign(command, { outcome: fields.outcome, note: fields.note.trim() });
        if (mode === 'supersede') command.replaces = previous.id;
      }
    } catch (e) {
      setValidation(e.message);
      return;
    }
    setValidation('');
    commit(command);
  }

  return (
    <form className="mem-form" onSubmit={submit}>
      {editing ? <>
        <label>记忆类型
          <select name="kind" aria-label="记忆类型" defaultValue={item?.kind || 'preference'}>
            {Object.entries(kinds).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select>
        </label>
        <label>记忆内容 <small>{text.length} / 500</small>
          <textarea name="text" aria-label="记忆内容" rows={4} required maxLength={500} data-initial
            value={text} onChange={event => setText(event.target.value)}
            placeholder="写下希望在后续研究中参考的内容" />
        </label>
        <label>标签 <small>可选，最多 8 个</small>
          <input name="tags" aria-label="标签" defaultValue={item?.tags.join('，')} placeholder="主题或股票代码，用逗号分隔" />
        </label>
        <label>到期日 <small>可选，按北京时间当天结束</small>
          <input type="date" aria-label="到期日" name="expiresAt" defaultValue={item?.expiresAt || ''} />
        </label>
        <p className="mem-hint">{item?.status === 'pending'
          ? '编辑后仍需确认，才会在研究时关联。'
          : '保存后，相关内容可能随问题发给模型。请勿填写密钥或敏感信息。'}</p>
      </> : <>
        {previous && <>
          <p className="mem-hint">旧记忆</p>
          <p className="mem-quote">{previous.text}</p>
          <p className="mem-hint">新记忆</p>
        </>}
        <p className="mem-quote">{item.text}</p>
        {mode === 'review' && <>
          <fieldset>
            <legend>新信息对原判断有何影响？</legend>
            <div className="mem-outcomes">
              {Object.entries(outcomes).map(([key, label]) => (
                <label key={key}><input type="radio" name="outcome" value={key} required />{label}</label>
              ))}
            </div>
          </fieldset>
          <label>复盘备注 <small>可选，最多 300 字</small>
            <textarea rows={3} name="note" aria-label="复盘备注" maxLength={300} placeholder="记录你看到的变化或仍需核实的地方" />
          </label>
        </>}
        {mode === 'delete' && <p>{reject
          ? '拒绝后会删除这条待确认记忆及其复盘，原研究记录保留。'
          : '这条记忆和它的复盘记录将被删除，无法恢复。原研究记录保留。'}</p>}
        {mode === 'supersede' && <p>确认后将使用新记忆，旧记忆可在“已被取代”中查看。</p>}
      </>}
      {(validation || error) && <p className="mem-error" role="alert">{validation || error}</p>}
      <div className="mem-actions">
        <button type="button" className="mem-btn" disabled={busy} onClick={close}>取消</button>
        <button className={'mem-btn ' + (mode === 'delete' ? 'mem-delete' : 'mem-primary')}
          disabled={busy || (editing && !text.trim())}>{reject ? '确认拒绝' : primaryLabels[mode]}</button>
      </div>
    </form>
  );
}
