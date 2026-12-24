import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { createTextEvidence } from '@ledgerscout/agent-runtime';
import { validateMaterials } from '../../agent-runtime/src/research/store.js';
import { importMaterials, MaterialError } from '../src/research-files.js';

const upload = (name: string, data: string | Uint8Array) => ({ name, data: Buffer.from(data).toString('base64') });
const archive = (parts: Record<string, string>) =>
  zipSync(Object.fromEntries(Object.entries(parts).map(([name, xml]) => [name, strToU8(xml)])));
const read = (...files: ReturnType<typeof upload>[]) =>
  importMaterials([], files, new AbortController().signal);

test('CSV quoted fields, multiline records, blanks, zeroes and decimal arithmetic retain row/column context', async () => {
  const data = '\ufeff门店,金额,备注\r\n"甲,乙",0.1,"a\r\nb"\r\n丙,0.2,=SUM(123)\r\n丁,,\r\n戊,0,\r\n戊,0,';
  const [csv] = await read(upload('月报.CSV', data));
  assert.equal(csv?.file?.kind, 'csv');
  assert.equal(csv?.file?.fileHash, createHash('sha256').update(data).digest('hex'));
  assert.match(csv!.text, /数据 5 行，重复行 1/);
  assert.match(csv!.text, /B列 "金额"（B2–B6），数值 4，缺失 1，其他 0，合计 0.3，平均值 0.075，最小值 0，最大值 0.2/);
  assert.match(csv!.text, /第2行 A="甲,乙" B="0.1" C="a\\r\\nb"/);
  assert.match(csv!.file!.warnings.join(''), /已跳过公式/);
  assert.doesNotMatch(csv!.text, /SUM/);
  const [precise] = await read(upload('numbers.csv', 'x,y\n9007199254740993,-5\n1,0\n0,文本'));
  assert.match(precise!.text, /合计 9007199254740994，平均值 3002399751580331.33333333/);
  assert.match(precise!.text, /合计 -5，平均值 -2.5/);
});

test('XLSX colors and currencies keep amounts numeric while dates, durations and percentages stay excluded', async () => {
  const formats = ['#,##0.00;[Red](#,##0.00)', '[$USD-409]#,##0', '[h]', '[Red]0%', '[$-409]mmm d', '0" days"'];
  const values = [100, -30, 5, 2, 0.2, 45555, 1];
  const book = archive({
    'xl/workbook.xml': '<workbook><sheets><sheet name="账单" r:id="r1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="r1" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/styles.xml': '<styleSheet><numFmts>' +
      formats.map((code, i) => `<numFmt numFmtId="${164 + i}" formatCode="${code.replaceAll('"', '&quot;')}"/>`).join('') +
      '</numFmts><cellXfs><xf numFmtId="0"/>' +
      formats.map((_, i) => `<xf numFmtId="${164 + i}"/>`).join('') + '</cellXfs></styleSheet>',
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row><c t="inlineStr"><is><t>金额</t></is></c></row>' +
      values.map((value, i) => `<row><c s="${i}"><v>${value}</v></c></row>`).join('') + '</sheetData></worksheet>',
  });
  const [sheet] = await read(upload('账单.xlsx', book));
  assert.match(sheet!.text, /数值 4，缺失 0，其他 3，合计 76，平均值 19，最小值 -30，最大值 100/);
  assert.match(sheet!.text, /日期时间序号 2"/);
  assert.match(sheet!.text, /百分比原值 0\.2"/);
  assert.match(sheet!.text, /日期时间序号 45555"/);
});

test('XLSX selects a numeric section per value and flags unsupported mixed formats', async () => {
  const book = archive({
    'xl/workbook.xml': '<workbook><sheets><sheet name="费用" r:id="r1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="r1" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/styles.xml': '<styleSheet><numFmts>' +
      '<numFmt numFmtId="164" formatCode="[&gt;=1]#,##0.00;[&lt;1]0.00%"/>' +
      '<numFmt numFmtId="165" formatCode="0&quot;;%&quot;;[Red]0%;yyyy;@"/>' +
      '<numFmt numFmtId="166" formatCode="[&gt;bad]0;0%"/>' +
      '</numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="165"/><xf numFmtId="166"/></cellXfs></styleSheet>',
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row><c t="inlineStr"><is><t>金额</t></is></c></row>' +
      '<row><c s="1"><v>1250</v></c><c s="2"><v>5</v></c></row>' +
      '<row><c s="1"><v>0.2</v></c><c s="2"><v>-1</v></c></row>' +
      '<row><c><v>100</v></c><c s="2"><v>0</v></c><c s="3"><v>55</v></c></row></sheetData></worksheet>',
  });
  const [sheet] = await read(upload('混合.xlsx', book));
  assert.match(sheet!.text, /A列 .*数值 2，缺失 0，其他 1，合计 1350/);
  assert.match(sheet!.text, /B列 .*数值 1，缺失 0，其他 2，合计 5/);
  assert.match(sheet!.text, /百分比原值 0.2/);
  assert.match(sheet!.text, /日期时间序号 0/);
  assert.match(sheet!.text, /C列 .*数值 0/);
  assert.match(sheet!.file!.warnings.join(''), /格式/);
});

test('DOCX and XLSX round-trip through the same material hashes as historical snapshots', async () => {
  const doc = archive({
    'word/document.xml': '<w:document xmlns:w="word"><w:body><w:p><w:r><w:t>摘要 &amp; </w:t></w:r>' +
      '<w:r><w:t>价格</w:t></w:r><w:del><w:t>旧版</w:t></w:del></w:p>' +
      '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>表格内容</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>',
    'word/_rels/document.xml.rels': '<Relationships><Relationship TargetMode="External" Target="https://example.invalid/"/></Relationships>',
  });
  const workbook = archive({
    'xl/workbook.xml': '<workbook><sheets><sheet name="收入" r:id="r1"/><sheet name="支出" r:id="r3"/>' +
      '<sheet name="未公开" r:id="r2" state="veryHidden"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="r1" Target="/xl/worksheets/sheet4.xml"/>' +
      '<Relationship Id="r3" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/sharedStrings.xml': '<sst><si><r><t>金</t></r><r><t>额</t></r></si></sst>',
    'xl/styles.xml': '<styleSheet><cellXfs><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>',
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row><c t="inlineStr"><is><t>费用</t></is></c></row>' +
      '<row><c><v>3</v></c></row></sheetData></worksheet>',
    'xl/worksheets/sheet4.xml': '<worksheet><cols><col min="2" max="2" hidden="1"/></cols><sheetData>' +
      '<row r="2"><c r="C2" t="s"><v>0</v></c></row>' +
      '<row r="3"><c r="A3" s="1"><v>45555</v></c><c r="B3"><v>5000</v></c><c r="C3"><v>2.5</v></c></row>' +
      '<row r="4" hidden="1"><c r="C4"><v>9000</v></c></row>' +
      '<row r="6"><c r="C6"><f t="array" ref="C6:C7">WEBSERVICE("https://example.invalid")</f><v>9999</v></c></row>' +
      '<row r="7"><c r="C7"><v>9998</v></c></row>' +
      '<row r="8"><c r="C8"><v>0.5</v></c></row></sheetData></worksheet>',
  });
  const inputs = await read(upload('报告.docx', doc), upload('业绩.xlsx', workbook), upload('a.csv', 'a,b\n1,2'));
  assert.equal(inputs[0]?.text, '摘要 & 价格\n\n表格内容');
  const excel = inputs[1]!;
  assert.match(excel.text, /"收入" C列 "金额"（C3–C8），数值 2，缺失 0，其他 2，合计 3，平均值 1.5/);
  assert.match(excel.text, /"支出" A列 "费用"（A2–A2），数值 1/);
  assert.match(excel.text, /日期时间序号 45555/);
  assert.doesNotMatch(excel.text, /未公开|5000|9000|9998|9999|WEBSERVICE|example/);
  assert.match(excel.file!.warnings.join(''), /隐藏/);
  assert.match(excel.file!.warnings.join(''), /公式/);
  const { sources, evidence } = createTextEvidence('s_import', inputs, new Date());
  assert.deepEqual(sources.map((s) => s.kind), ['docx', 'xlsx', 'csv']);
  validateMaterials(sources, evidence, 's_import');
  evidence[0]!.text = '改动';
  assert.throws(() => validateMaterials(sources, evidence, 's_import'));
});

test('invalid ZIP, DTD, missing text, unsafe paths, excessive expansion and bad CSV are rejected locally', async () => {
  for (const file of [
    upload('binary.docx', 'not a zip'),
    upload('wrong.xlsx', archive({ 'word/document.xml': '<document/>' })),
    upload('empty.docx', archive({ 'word/document.xml': '<document><body/></document>' })),
    upload('unsafe.docx', archive({ 'word/document.xml': '<!DOCTYPE document><document><body><p><t>bad</t></p></body></document>' })),
    upload('escape.docx', archive({ '../entry': 'abc', 'word/document.xml': '<document/>' })),
    upload('broken.csv', 'a,b\n"unclosed,2'),
    upload('binary.csv', Buffer.from([255, 0])),
    upload('empty.csv', ',\n,,'),
  ]) await assert.rejects(read(file), (e) => e instanceof MaterialError && e.status === 422);
  for (const file of [
    upload('wide.csv', ','.repeat(64) + 'end'),
    upload('large.csv', 'a,b\n'.repeat(5001)),
    upload('huge.xlsx', zipSync({ 'xl/workbook.xml': new Uint8Array(8 * 1024 * 1024 + 1) })),
  ]) await assert.rejects(read(file), (e) => e instanceof MaterialError && e.status === 413);
  const controller = new AbortController();
  const task = importMaterials([], [upload('a.csv', '首行\n1')], controller.signal);
  controller.abort();
  await assert.rejects(task, { name: 'AbortError' });
});
