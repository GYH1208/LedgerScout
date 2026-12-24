import { FileText, X } from '@phosphor-icons/react';

const maxFile = 2 * 1024 * 1024;
export async function encodeUpload(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let raw = '';
  for (let i = 0; i < bytes.length; i += 16384) {
    raw += String.fromCharCode(...bytes.subarray(i, i + 16384));
  }
  return { name: file.name, data: btoa(raw) };
}

export function ResearchMaterials({ materials, setMaterials, files, setFiles, busy, notify }) {
  const count = files.length + materials.filter((m) => m.text.trim()).length;
  const pasted = materials.reduce((n, m) => n + new TextEncoder().encode(m.text).length, 0);
  function pick(event) {
    const next = [...files, ...event.target.files];
    event.target.value = '';
    if (next.length + materials.filter((m) => m.text.trim()).length > 4)
      return notify('文件和粘贴文本合计最多 4 份');
    if (next.some((f) => !/\.(pdf|txt|md|markdown|docx|csv|xlsx)$/i.test(f.name) || !f.size || f.name.length > 100))
      return notify('请选择有效的 PDF、TXT、Markdown、DOCX、CSV 或 XLSX 文件，文件名最多 100 个字符');
    if (next.some((f) => f.size > maxFile) || next.reduce((n, f) => n + f.size, 0) > 2 * maxFile)
      return notify('单个文件最多 2 MiB，合计最多 4 MiB');
    setMaterials((ms) => ms.filter((m) => m.text.trim() || m.title !== '材料1'));
    setFiles(next);
  }
  function update(i, field, value) {
    setMaterials((ms) => ms.map((m, n) => (n === i ? { ...m, [field]: value } : m)));
  }
  return (
    <section className="research-materials" aria-label="研究材料">
      <div className="attachment-heading">
        <strong>研究材料</strong>
        <span>{count} / 4 份</span>
      </div>
      <label className="file-picker">
        <FileText size={21} aria-hidden="true" />
        <span>选择本地文件</span>
        <small>PDF、TXT、Markdown、DOCX、CSV、XLSX · 单份 2 MiB，合计 4 MiB</small>
        <input
          type="file"
          multiple
          disabled={busy || count >= 4}
          aria-label="选择本地文件"
          accept=".pdf,.txt,.md,.markdown,.docx,.csv,.xlsx"
          onChange={pick}
        />
      </label>
      {files.map((file, i) => (
        <div className="attachment-row" key={i}>
          <span>{file.name}</span>
          <small>{Math.ceil(file.size / 1024)} KiB</small>
          <button
            type="button"
            disabled={busy}
            aria-label={'移除 ' + file.name}
            onClick={() => {
              setFiles((fs) => fs.filter((_, n) => n !== i));
              if (files.length === 1 && !materials.length) setMaterials([{ title: '材料1', text: '' }]);
            }}
          >
            <X size={16} />
          </button>
        </div>
      ))}
      {materials.map((m, i) => (
        <div className="research-material" key={i}>
          <label htmlFor={`material-title-${i}`}>材料{i + 1}标题</label>
          <input
            id={`material-title-${i}`}
            disabled={busy}
            maxLength={100}
            value={m.title}
            onChange={(e) => update(i, 'title', e.target.value)}
          />
          <label htmlFor={`material-text-${i}`}>材料{i + 1}正文</label>
          <textarea
            id={`material-text-${i}`}
            disabled={busy}
            rows={3}
            maxLength={16000}
            placeholder="也可以直接粘贴文本"
            value={m.text}
            onChange={(e) => update(i, 'text', e.target.value)}
          />
          {m.web && <div className="material-note full-address">
            报告将保留原始检索来源 {m.web.url}
            <button type="button" className="text-action" disabled={busy}
              onClick={() => update(i, 'web', undefined)}>取消来源关联</button>
          </div>}
          {(materials.length > 1 || files.length > 0) && (
            <button
              className="text-action"
              type="button"
              disabled={busy}
              onClick={() => setMaterials((ms) => ms.filter((_, n) => n !== i))}
            >
              移除材料{i + 1}
            </button>
          )}
        </div>
      ))}
      <div className="attachment-heading">
        <button
          className="text-action"
          type="button"
          disabled={busy || count >= 4 || materials.length >= 4}
          onClick={() => setMaterials((ms) => [...ms, { title: `材料${ms.length + 1}`, text: '' }])}
        >
          添加材料
        </button>
        <span className={pasted > 16000 ? 'over-limit' : ''}>粘贴文本 {pasted} / 16000 字节</span>
      </div>
      <p className="material-note">
        {files.some((file) => /\.(csv|xlsx)$/i.test(file.name)) && (
          <>表格首个非空行用作表头。按列汇总可见数据，跳过公式及其缓存值。CSV 请用 UTF-8 和逗号分隔。<br /></>
        )}
        {files.some((file) => /\.docx$/i.test(file.name)) && <>DOCX 仅读取正文和表格中的文字。<br /></>}
        文件在本机解析并保存文字快照。提交后，问题、材料标题和按需读取的片段会发送给 DeepSeek。扫描件暂不支持
        OCR。
      </p>
    </section>
  );
}
