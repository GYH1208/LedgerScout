import assert from 'node:assert/strict';
import test from 'node:test';
import { strFromU8, unzipSync } from 'fflate';
import { makeReport } from '../src/research-report.mjs';

const run = {
  runId: 'r_test',
  task: { goal: '金额 & <script>bad()</script>', status: 'partial' },
  answer: '合计 3 元\n\n缺少依据',
  claims: [{ text: '合计 3 元', evidenceIds: ['e_1'] }, { text: '缺少依据', evidenceIds: [] }],
  warnings: ['未读材料 <iframe src="https://example.invalid">'],
  citedEvidenceIds: ['e_1'],
  evidence: [
    { id: 'e_other', text: 'PRIVATE UNREAD' },
    { id: 'e_1', sourceId: 's1', text: '表格 A1–A3\n![x](https://example.invalid/image)', locator: { start: 3, charStart: 5, charEnd: 30 } },
  ],
  sources: [{ id: 's1', title: '报价.xlsx', hash: 'hash123', revision: 1, fileHash: 'file246', fetchedAt: '2026-09-01' }],
  recentResearch: ['PRIVATE HISTORY'],
};

test('multi-source reports retain review outcomes, coverage and all provenance',async()=>{
 const sample=structuredClone(run);
 sample.task.assessment={resolved:true,sufficient:true,checks:['冲突'],scope:'targeted'};
 sample.task.progress={read:0,total:4,computed:1};
 sample.sources.push({...sample.sources[0],title:'复核记录',id:'s2',hash:'hash456'});
 sample.evidence[1].calculation={name:'find_contradictions',inputs:[{id:'s1',hash:'hash123'},{id:'s2',hash:'hash456'}]};
 const content=await makeReport(sample,'html').blob.text();
 for(const term of ['已读 0/4 个原文片段','1 项分析结果','部分引用（1/2 条结论）','字段核对','冲突','复核记录','hash456','矛盾核对'])assert.ok(content.includes(term),term);
 assert.doesNotMatch(content, /PRIVATE|问题已解决|引用依据齐全/);
});
test('reports keep reading, attribution and outstanding checks distinct in every format', async () => {
  const task = {
    ...run.task,
    progress: { read: 2, total: 2 },
    assessment: { resolved: true, sufficient: true, checks: [] },
  };
  for (const format of ['md', 'html', 'docx']) {
    async function report(changes) {
      const { blob } = makeReport({ ...run, task, ...changes }, format);
      const text = format === 'docx'
        ? strFromU8(unzipSync(new Uint8Array(await blob.arrayBuffer()))['word/document.xml'])
        : await blob.text();
      assert.match(text, /已读 2\/2 个原文片段/);
      assert.doesNotMatch(text, /引用依据齐全|问题已解决/);
      return text;
    }
    assert.match(await report({}), /部分引用（1\/2 条结论）/);
    const legacy = await report({ claims: undefined });
    assert.match(legacy, /整篇引用[\s\S]*引用仅对应整篇回答/);
    assert.doesNotMatch(legacy, /逐条引用|部分引用/);
    const complete = await report({ claims: [run.claims[0]], answer: run.claims[0].text });
    assert.match(complete, /逐条引用（1\/1 条结论）/);
    assert.match(complete, /结论仍需核对/);
    const empty = await report({ citedEvidenceIds: [], claims: undefined });
    assert.match(empty, /无有效引用/);
    assert.doesNotMatch(empty, /引用已定位|整篇引用|报价\.xlsx/);
  }
});
test('exports preserve partial status, linked findings, provenance and omissions without active markup', async () => {
  for (const format of ['md', 'html', 'docx']) {
    const { filename, blob } = makeReport(run, format);
    assert.equal(filename, 'LedgerScout-部分-r_test.' + format);
    let text;
    if (format === 'docx') {
      const parts = unzipSync(new Uint8Array(await blob.arrayBuffer()));
      assert.deepEqual(Object.keys(parts).sort(), ['[Content_Types].xml', '_rels/.rels', 'word/document.xml']);
      text = strFromU8(parts['word/document.xml']);
      assert.match(text, /<w:document/);
      assert.match(text, /<w:br\/>/);
      assert.equal(blob.type, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    } else text = await blob.text();
    for (const term of ['部分研究结果', '合计 3 元', '缺少有效引用', '未读材料', '段落 3', '字符 6–30', '报价.xlsx', 'hash123', 'file246', 'A1–A3']) {
      assert.ok(text.includes(term), format + ' missing ' + term);
    }
    assert.doesNotMatch(text, /PRIVATE|<script|<iframe|<img/i);
    assert.match(text, /&lt;script&gt;/);
    if (format === 'md') assert.doesNotMatch(text, /!\[x\]\(/);
    else assert.match(text, /合计 3 元 \[1\]/);
    if (format === 'html') assert.match(text, /default-src 'none'/);
  }
});

test('exports distinguish program calculations and fetched pages from typed excerpts', async()=>{
 const table={...run,evidence:run.evidence.map(e=>({...e,calculation:{name:'query_table',args:{column:'B'}}}))};
 const page={...run,sources:[{...run.sources[0],pageSnapshot:true,web:{url:'https://example.org/',provider:'brave',retrievedAt:'2026-09-01T10:00:00.000Z'}}]};
 assert.match(await makeReport(table,'md').blob.text(),/表格计算/);
 assert.match(await makeReport(page,'md').blob.text(),/网页正文/);
 assert.doesNotMatch(await makeReport(page,'md').blob.text(),/摘录可能经过编辑/);
});
test('a later web citation keeps the original URL and retrieval time across formats', async () => {
  const web = { url:'https://example.org/report', provider:'brave', retrievedAt:'2026-09-01T10:00:00.000Z' };
  const report = {...run,sources:[{...run.sources[0], title:'报告', web}]};
  for (const format of ['md','html','docx']) {
    const {blob} = makeReport(report, format);
    const text = format === 'docx'
      ? strFromU8(unzipSync(new Uint8Array(await blob.arrayBuffer()))['word/document.xml'])
      : await blob.text();
    assert.ok(text.includes(web.url));
    assert.ok(text.includes(web.retrievedAt));
    assert.match(text,/Brave/);
  }
});

test('legacy answers, PDF references, download names and incomplete runs remain explicit', async () => {
  const legacy = {
    ...run, claims: undefined, runId: 'r_/../draft', status: 'completed', warnings: [],
    evidence: [{ ...run.evidence[1], locator: { page: 2, charStart: 0, charEnd: 20 } }],
  };
  const { blob, filename } = makeReport(legacy, 'md');
  const text = await blob.text();
  assert.match(text, /引用仅对应整篇回答/);
  assert.match(text, /第 2 页/);
  assert.equal(filename, 'LedgerScout-r_draft.md');
  assert.throws(() => makeReport(legacy, 'exe'));
  assert.throws(() => makeReport({ ...run, status: 'running' }, 'md'));
  assert.throws(() => makeReport({ ...run, answer: ' ' }, 'html'));
});
