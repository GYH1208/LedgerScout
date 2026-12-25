import { assessmentLabels, analysisRows, operationLabel, citedSources } from './research-analysis.mjs';
import { strToU8, zipSync } from 'fflate';

const statusLabels = {
  completed: '研究完成',
  partial: '部分研究结果',
  exhausted: '预算已用尽，结果不完整',
};
const types = {
  md: 'text/markdown;charset=utf-8',
  html: 'text/html;charset=utf-8',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

// Only include the current answer, its cited passages and explicit source metadata.
// Keep the on-screen citation numbering in all three formats.
function reportBlocks(run, status) {
  const blocks = [];
  const add = (style, text) => blocks.push({
    style,
    text: String(text).toWellFormed().replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, '\uFFFD'),
  });
  const cited = run.evidence.filter((e) => run.citedEvidenceIds.includes(e.id));
  const refs = new Map(cited.map((e, i) => [e.id, '[' + (i + 1) + ']']));
  add('title', 'LedgerScout 研究报告');
  add('status', statusLabels[status]);
  const checks=assessmentLabels(run.task);
  if(checks.length)add('note',checks.join(' · '));
  add('heading', '研究问题');
  add('body', run.task.goal);
  add('heading', '研究结论');
  if (run.claims?.length) {
    for (const claim of run.claims) {
      const markers = claim.evidenceIds.map((id) => refs.get(id)).filter(Boolean);
      add('body', claim.text + ' ' + (markers.join(' ') || '（缺少有效引用）'));
    }
  } else {
    add('body', run.answer);
    if (cited.length) add('note', '引用仅对应整篇回答，未逐条关联结论。');
  }
  if (run.warnings?.length || status !== 'completed') {
    add('heading', '缺口与限制');
    for (const warning of run.warnings ?? []) add('body', warning);
    if (!run.warnings?.length) add('body', '本轮研究尚未完成，未提供具体缺口。');
  }
  add('heading', '引用与证据');
  if (!cited.length) add('note', '本轮没有可核对的引用。');
  for (const e of cited) {
    const source = run.sources.find((s) => s.id === e.sourceId);
    const { page, start, charStart, charEnd } = e.locator;
    const location = e.calculation ? operationLabel(e) : page ? '第 ' + page + ' 页' : '段落 ' + start;
    add('source', refs.get(e.id) + ' ' + source.title + ' · ' + location + ' · 字符 ' + (charStart + 1) + '–' + charEnd);
    for(const input of citedSources(run,e)){
      if(input.id===source.id)continue;
      add('note','关联来源 '+input.title+' · 快照 SHA-256 '+input.hash);
      if(input.web)add('note','原始网址 '+input.web.url);
    }
    for(const row of analysisRows(e))add('body',row.filter(Boolean).join(' · '));
    add('quote', e.text);
    add('note', '证据 ' + e.id + ' · 快照版本 ' + source.revision + ' · 保存时间 ' + source.fetchedAt);
    if (source.web) {
      const provider = source.web.provider === 'wiki' ? '中文维基百科' : 'Brave';
      add('note', provider + ' · 检索时间 ' + source.web.retrievedAt + (source.pageSnapshot ? ' · 网页正文' : ' · 摘录可能经过编辑'));
      add('note', '原始网址 ' + source.web.url);
    } else if (source.url) add('note', '来源 ' + source.url);
    add('note', '快照 SHA-256 ' + source.hash);
    if (source.fileHash) add('note', '原文件 SHA-256 ' + source.fileHash);
  }
  add('note', '运行 ' + run.runId + ' · 引用已定位，结论仍需核对。快照时间为保存时间。');
  return blocks;
}

const escapeMarkup = (text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

function markdown(blocks) {
  const prefixes = { title: '# ', heading: '## ', source: '### ', quote: '> ' };
  return blocks.map(({ style, text }) => {
    const escaped = escapeMarkup(text).replace(/[\\\x60*_{\}[\]()#+!|~]/g, '\\$&')
      .replace(/\r\n?|\n/g, style === 'quote' ? '  \n> ' : '  \n');
    return (prefixes[style] ?? '') + escaped;
  }).join('\n\n') + '\n';
}

function html(blocks) {
  const tags = { title: 'h1', heading: 'h2', source: 'h3', quote: 'blockquote' };
  const body = blocks.map(({ style, text }) => {
    const tag = tags[style] ?? 'p';
    return '<' + tag + ' class="' + style + '">' + escapeMarkup(text) + '</' + tag + '>';
  });
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1"><title>LedgerScout 研究报告</title>' +
    '<style>body{margin:4vw auto;max-width:45rem;padding:0 5%;font:16px/1.75 system-ui,sans-serif;color:#202631;overflow-wrap:anywhere}' +
    'h1,h2,h3{line-height:1.45;break-after:avoid}h1{font-size:1.9rem}h2{font-size:1.3rem;margin-top:2em;border-top:1px solid #ccd4df;padding-top:.8em}' +
    'h3{font-size:1rem;margin-top:1.8em}.status{font-weight:bold;color:#105eaa}p,blockquote,h3{white-space:pre-wrap}' +
    'blockquote{margin:1em 0;padding-left:1em;border-left:3px solid #2473bd}.note{color:#536174;font-size:.83rem;margin:.3em 0}' +
    '@media print{body{margin:0;padding:0;font-size:11pt}.note{font-size:9pt}}</style></head><body>' +
    body.join('\n') + '</body></html>';
}

const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
function docx(blocks) {
  const sizes = { title: 38, status: 24, heading: 30, source: 23, note: 18 };
  const body = blocks.map(({ style, text }) => {
    const runs = escapeMarkup(text).split(/\r\n?|\n/).join('</w:t><w:br/><w:t xml:space="preserve">');
    const bold = ['title', 'status', 'heading', 'source'].includes(style);
    return '<w:p><w:pPr>' + (bold ? '<w:keepNext/>' : '') +
      '<w:spacing w:before="' + (style === 'heading' ? 320 : 40) + '" w:after="120"/>' +
      (style === 'quote' ? '<w:ind w:left="360"/>' : '') + '</w:pPr>' +
      '<w:r><w:rPr><w:rFonts w:ascii="Calibri" w:eastAsia="Microsoft YaHei"/>' +
      (bold ? '<w:b/>' : '') + '<w:color w:val="' + (style === 'note' ? '536174' : bold ? '105EAA' : '202631') +
      '"/><w:sz w:val="' + (sizes[style] ?? 22) + '"/></w:rPr><w:t xml:space="preserve">' +
      runs + '</w:t></w:r></w:p>';
  }).join('');
  return zipSync({
    '[Content_Types].xml': strToU8(xml + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
    '_rels/.rels': strToU8(xml + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
    'word/document.xml': strToU8(xml + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
      body + '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>'),
  }, { mtime: new Date(2000, 0, 1) });
}

export function makeReport(run, format) {
  const status = run.status ?? run.task.status;
  if (!Object.hasOwn(types, format) || !Object.hasOwn(statusLabels, status) || !run.answer?.trim())
    throw Error('没有可下载的报告');
  const blocks = reportBlocks(run, status);
  const content = { md: markdown, html, docx }[format](blocks);
  const id = run.runId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
  return {
    filename: 'LedgerScout-' + (status === 'completed' ? '' : '部分-') + id + '.' + format,
    blob: new Blob([content], { type: types[format] }),
  };
}
