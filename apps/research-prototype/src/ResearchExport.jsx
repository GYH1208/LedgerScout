import { DownloadSimple } from '@phosphor-icons/react';
import { useState } from 'react';
import { makeReport } from './research-report.mjs';
import './research-export.css';

export function ResearchExport({ run }) {
  const [error, setError] = useState('');
  if (!run.answer?.trim() || !['completed', 'partial', 'exhausted'].includes(run.status ?? run.task.status))
    return null;
  function download(format) {
    try {
      setError('');
      const { blob, filename } = makeReport(run, format);
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      document.body.append(link);
      try {
        link.click();
      } finally {
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 30000);
      }
    } catch {
      setError('报告生成失败，请重试。');
    }
  }
  return (
    <div className="research-export" role="group" aria-label="下载研究报告">
      <span><DownloadSimple size={17} aria-hidden="true" />下载报告</span>
      <button type="button" onClick={() => download('md')}>Markdown</button>
      <button type="button" onClick={() => download('docx')}>Word</button>
      <button type="button" onClick={() => download('html')}>HTML（可打印为 PDF）</button>
      {error && <small role="alert">{error}</small>}
    </div>
  );
}
