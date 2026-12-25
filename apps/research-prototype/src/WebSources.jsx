import { useEffect, useRef, useState } from 'react';
import { ArrowSquareOut, GlobeHemisphereWest } from '@phosphor-icons/react';
import { searchWeb } from './live-api.js';
import './web-sources.css';

export function WebSources({ materials, setMaterials, files, busy, notify, pending, setPending, web, setWeb }) {
  const [provider,setProvider] = useState('wiki');
  const [query,setQuery] = useState('');
  const [preview,setPreview] = useState(null);
  const [error,setError] = useState('');
  const request = useRef(null);
  const details = useRef(null);
  useEffect(() => () => {
    request.current?.abort();
    request.current = null;
    setPending(false);
  }, [setPending]);
  async function submit(event) {
    event.preventDefault();
    if (!query.trim() || busy || pending) return;
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    setPreview(null);
    setError('');
    try {
      const next = await searchWeb(query.trim(), provider, controller.signal);
      if (!controller.signal.aborted) setPreview(next);
    } catch (e) {
      if (!controller.signal.aborted) setError(e.message);
    } finally {
      if (request.current===controller) { request.current=null;setPending(false); }
    }
  }
  function add(row) {
    const current = materials.filter(m=>m.text.trim());
    if (current.length + files.length >= 4) return setError('材料已满，请先移除一份。');
    const title = Array.from('网页摘录 · ' + row.title).slice(0,49).join('');
    const text = ['来源 '+row.url, '检索时间 '+preview.fetchedAt+'（搜索摘录，非全文）',row.excerpt].join('\n');
    const bytes = new TextEncoder().encode([text,...current.map(m=>m.text)].join('')).length;
    if (bytes>16000) return setError('加入后会超过粘贴文本的 16000 字节上限，请先精简现有材料。');
    const web = { url:row.url, provider:preview.provider, retrievedAt:preview.fetchedAt };
    setMaterials([...current,{title,text,web}]);
    details.current.open = false;
    setError('');
    notify('已加入网页摘录，请核对后提交');
  }
  return <details className="web-sources" ref={details}>
    <summary><GlobeHemisphereWest size={18}/><span>搜索网上资料</span>{web && <strong>本轮已授权</strong>}</summary>
    <p>仅将搜索关键词发给所选服务。预览后可将摘录加入材料，提交研究时随材料发送给模型。请核对来源和日期。</p>
    <form onSubmit={submit}>
      <select aria-label="搜索服务" value={provider} disabled={pending||busy}
        onChange={e=>{setWeb(null);setProvider(e.target.value);setPreview(null);setError('');}}>
        <option value="wiki">中文维基百科</option>
        <option value="brave">Brave 全网</option>
      </select>
      <input aria-label="搜索关键词" placeholder="输入独立关键词" maxLength={200} value={query} disabled={pending||busy}
        onChange={e=>{setWeb(null);setQuery(e.target.value);setPreview(null);}}/>
      {pending ? <button key="abort" type="button" onClick={()=>request.current?.abort()}>取消搜索</button> :
        <button key="query" type="submit" disabled={!query.trim()||busy}>联网搜索</button>}
    </form>
    <label className="web-consent">
      <input type="checkbox" disabled={pending || busy || !query.trim()} checked={!!web}
        onChange={e=>setWeb(e.target.checked?{provider,query:query.trim()}:null)}/>
      <span>允许本轮自动搜索以上关键词，并读取最多 3 个结果页。网页正文片段将发送给模型。更换关键词或服务后需重新勾选。</span>
    </label>
    {provider==='brave' && <p>使用本机 BRAVE_SEARCH_API_KEY，可能产生搜索费用。</p>}
    {error && <p role="alert">{error}</p>}
    {preview && !preview.results.length && <p role="status">未找到可用摘录，可尝试其他关键词。</p>}
    {preview?.results.map(row=><article key={row.url}>
      <a href={row.url} target="_blank" rel="noreferrer noopener">{row.title} <ArrowSquareOut size={13}/></a>
      <small>{new URL(row.url).hostname}</small>
      <p>{row.excerpt}</p>
      <button type="button" onClick={()=>add(row)} disabled={busy||materials.some(m=>m.web?.url===row.url||m.text.includes(row.url))}>加入材料</button>
    </article>)}
  </details>;
}
