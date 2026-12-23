import { parentPort, workerData } from 'node:worker_threads';
import { crc32 } from 'node:zlib';
import type { Readable } from 'node:stream';
import { parse } from 'csv-parse/sync';
import { SaxesParser } from 'saxes';
import yauzl from 'yauzl';
import type { Cell, Row, Sheet, ParsedUpload } from './research-table.js';

// Runs once per file in an isolated worker. Only XML parts in this allowlist
// are ever inflated. Neither package paths nor relationships are opened as URLs.
const warnings = new Set<string>();
const utf8 = new TextDecoder('utf-8', { fatal: true });
function check(valid: unknown, code = 'invalid'): asserts valid {
  if (!valid) throw Error(code);
}
function limit(valid: unknown) { check(valid, 'limit'); }

async function readOffice(buffer: Buffer, kind: 'docx' | 'xlsx') {
  check(buffer.readUInt32LE() === 0x04034b50);
  const zip = await new Promise<yauzl.ZipFile>((resolve, reject) =>
    yauzl.fromBuffer(buffer, { lazyEntries: true, strictFileNames: true, validateEntrySizes: true },
      (err, result) => err ? reject(err) : resolve(result)));
  limit(zip.entryCount <= 256);
  const parts = new Map<string, string>();
  const entries = await new Promise<yauzl.Entry[]>((resolve, reject) => {
    const files: yauzl.Entry[] = [];
    zip.on('error', reject);
    zip.on('entry', (entry) => { files.push(entry); zip.readEntry(); });
    zip.on('end', () => resolve(files));
    zip.readEntry();
  });
  const names = new Set<string>();
  let total = 0;
  for (const entry of entries) {
    const path = entry.fileName;
    check(!names.has(path) && !entry.isEncrypted() && !/vbaProject\.bin$/i.test(path));
    check((entry.externalFileAttributes >>> 16 & 0xf000) !== 0xa000);
    names.add(path);
    total += entry.uncompressedSize;
    limit(total <= 8 * 1024 * 1024);
    if (kind === 'docx' ? path !== 'word/document.xml' :
      !/^xl\/(?:workbook\.xml|_rels\/workbook\.xml\.rels|styles\.xml|sharedStrings\.xml|worksheets\/[^/]+\.xml)$/.test(path))
      continue;
    const stream = await new Promise<Readable>((resolve, reject) =>
      zip.openReadStream(entry, (err, result) => err ? reject(err) : resolve(result)));
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of stream) {
      size += chunk.length;
      check(size <= entry.uncompressedSize);
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks);
    check(size === entry.uncompressedSize && crc32(bytes) === entry.crc32);
    parts.set(path, utf8.decode(bytes));
  }
  zip.close();
  return parts;
}

type Attributes = Record<string, string>;
type Reader = {
  open?: (tag: string, attrs: Attributes, parent: string | undefined) => void;
  close?: (tag: string) => void;
  text?: (tag: string | undefined, text: string) => void;
};
function readXml(xml: string | undefined, root: string, reader: Reader) {
  check(xml);
  const parser = new SaxesParser({ xmlns: false });
  const stack: string[] = [];
  const local = (s: string) => s.slice(s.lastIndexOf(':') + 1);
  parser.on('doctype', () => { throw Error('invalid'); });
  parser.on('opentag', (tag) => {
    const name = local(tag.name);
    check(stack.length || name === root);
    limit(stack.length < 64);
    reader.open?.(name, tag.attributes, stack.at(-1));
    stack.push(name);
  });
  parser.on('closetag', () => {
    const tag = stack.pop()!;
    reader.close?.(tag);
  });
  const text = (value: string) => reader.text?.(stack.at(-1), value);
  parser.on('text', text);
  parser.on('cdata', text);
  parser.write(xml).close();
}

function readDocx(parts: Map<string, string>) {
  const paragraphs: string[] = [];
  let body = false, paragraph = '', ignored = 0, size = 0;
  readXml(parts.get('word/document.xml'), 'document', {
    open(tag) {
      if (ignored || ['del', 'moveFrom', 'drawing', 'pict', 'object'].includes(tag)) { ignored++; return; }
      if (tag === 'body') body = true;
      if (tag === 'tab') paragraph += '\t';
      if (tag === 'br' || tag === 'cr') paragraph += '\n';
    },
    text(tag, value) { if (!ignored && body && tag === 't') paragraph += value; },
    close(tag) {
      if (ignored) { ignored--; return; }
      if (tag === 'body') body = false;
      if (tag !== 'p') return;
      if (paragraph.trim()) {
        size += Buffer.byteLength(paragraph) + 2;
        limit(size <= 512 * 1024 && paragraphs.length < 1200);
        paragraphs.push(paragraph.trim());
      }
      paragraph = '';
    },
  });
  check(paragraphs.length, 'empty');
  return paragraphs.join('\n\n');
}

let rowCount = 0, cellCount = 0, byteCount = 0;
const formulaWarning = '表格含公式，已跳过公式和缓存结果，统计不含这些单元格。';
const hiddenWarning = '已跳过隐藏的工作表、行或列，汇总仅覆盖可见数据。';
function addRow(rows: Row[], index: number, cells: Cell[]) {
  if (!cells.some((cell) => cell && (cell.skipped || cell.value.trim()))) return;
  limit(++rowCount <= 5000);
  for (const cell of cells) {
    if (!cell) continue;
    const size = Buffer.byteLength(JSON.stringify(cell.value));
    byteCount += size;
    limit(size <= 1024 && byteCount <= 512 * 1024);
  }
  rows.push({ index, cells });
}
function readCsv(buffer: Buffer): Sheet[] {
  const rows: Row[] = [];
  const input = utf8.decode(buffer);
  check(!/[\x00-\x08\x0b\x0c\x0e-\x1f]|^%PDF-/.test(input));
  let index = 0;
  parse(input, {
    relax_column_count: true, max_record_size: 65536,
    on_record(fields: string[]) {
      index++;
      cellCount += fields.length;
      limit(fields.length <= 64 && cellCount <= 40000);
      addRow(rows, index, fields.map((value) => {
        if (value.trimStart().startsWith('=')) {
          warnings.add(formulaWarning);
          return { value: '', skipped: true };
        }
        return { value, numeric: true };
      }));
      return null;
    },
  });
  return [{ name: 'CSV', rows }];
}

function readStrings(xml?: string) {
  const strings: string[] = [];
  let item = '', phonetic = false;
  if (xml) readXml(xml, 'sst', {
    open(tag) { if (tag === 'rPh') phonetic = true; },
    text(tag, text) { if (tag === 't' && !phonetic) item += text; },
    close(tag) {
      if (tag === 'rPh') phonetic = false;
      if (tag === 'si') { limit(strings.length < 40000); strings.push(item); item = ''; }
    },
  });
  return strings;
}

function readFormats(xml?: string) {
  const custom = new Map<string, string>();
  const formats: string[] = [];
  if (xml) readXml(xml, 'styleSheet', {
    open(tag, a, parent) {
      if (tag === 'numFmt' && a.numFmtId) custom.set(a.numFmtId, a.formatCode ?? '');
      if (tag !== 'xf' || parent !== 'cellXfs') return;
      const id = a.numFmtId ?? '0';
      // Skip literals, spacing/fill characters and directives like [Red] or
      // [$USD-409]. Elapsed-time tokens such as [h] are significant.
      const code = custom.get(id)?.replace(/"[^"]*"|[\\_*].|\[[^\]]*\]/g,
        token => /^\[(?:h{1,2}|m{1,2}|s{1,2})\]$/i.test(token) ? token : '') ?? '';
      if (/^(1[4-9]|2[0-2]|2[7-9]|3[0-6]|4[5-7]|5[0-8])$/.test(id) || /[ymdhs]/i.test(code))
        formats.push('日期时间序号');
      else if (id === '9' || id === '10' || code.includes('%')) formats.push('百分比原值');
      else formats.push('');
    },
  });
  return formats;
}

function coordinates(address: string) {
  const ref = /^([A-Z]{1,3})(\d+)$/.exec(address);
  check(ref && Number(ref[2]) > 0 && Number(ref[2]) <= 1048576);
  const column = [...ref[1]!].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
  limit(column < 64);
  return { row: Number(ref[2]), column };
}

function readSheet(xml: string | undefined, strings: string[], formats: string[]): Row[] {
  const rows: Row[] = [];
  const hidden = new Set<number>();
  const derived = new Set<number>();
  let rangeCells = 0;
  let index = 0, cells: Cell[] = [], skip = false, col = -1;
  let type = '', value = '', formula = false, format = '', phonetic = false;
  readXml(xml, 'worksheet', {
    open(tag, a, parent) {
      if (tag === 'col' && /^(1|true)$/.test(a.hidden ?? '')) {
        warnings.add(hiddenWarning);
        for (let i = 1; i <= 64; i++) if (i >= Number(a.min) && i <= Number(a.max)) hidden.add(i - 1);
      }
      if (tag === 'row') {
        check(parent === 'sheetData');
        const n = a.r ? Number(a.r) : index + 1;
        check(Number.isInteger(n) && n > index && n <= 1048576);
        index = n;
        cells = []; col = -1;
        skip = /^(1|true)$/.test(a.hidden ?? '');
        if (skip) warnings.add(hiddenWarning);
      }
      if (tag === 'c') {
        limit(++cellCount <= 40000);
        check(parent === 'row' && index);
        if (a.r) {
          const next = coordinates(a.r);
          check(next.row === index && next.column > col);
          col = next.column;
        } else col++;
        limit(col < 64);
        value = ''; type = a.t ?? 'n'; formula = derived.has(index * 64 + col);
        format = formats[Number(a.s ?? 0)] ?? '';
      }
      if (tag === 'f') {
        formula = true;
        // Array formulas can cache results in other cells with no <f> node.
        if (a.ref?.includes(':')) {
          const [start, end] = a.ref.split(':').map(coordinates);
          check(start && end && start.row === index && start.column === col &&
            end.row >= index && end.column >= col);
          rangeCells += (end.row - index + 1) * (end.column - col + 1);
          limit(rangeCells <= 40000);
          for (let r = index; r <= end.row; r++)
            for (let c = col; c <= end.column; c++) derived.add(r * 64 + c);
        }
      }
      if (tag === 'rPh') phonetic = true;
    },
    text(tag, text) { if (!phonetic && (tag === 'v' || tag === 't')) value += text; },
    close(tag) {
      if (tag === 'rPh') phonetic = false;
      if (tag === 'row' && !skip) addRow(rows, index, cells);
      if (tag !== 'c' || skip || hidden.has(col)) return;
      if (formula || type === 'e') {
        warnings.add(formula ? formulaWarning : '已跳过包含错误值的单元格。');
        cells[col] = { value: '', skipped: true };
      } else if (type === 's') {
        check(/^\d+$/.test(value) && strings[Number(value)] !== undefined);
        cells[col] = { value: strings[Number(value)]! };
      } else if (type === 'b') cells[col] = { value: value === '1' ? 'TRUE' : 'FALSE' };
      else if (type === 'n' && format && value) cells[col] = { value: format + ' ' + value };
      else cells[col] = { value, numeric: type === 'n' };
    },
  });
  return rows;
}

function readXlsx(parts: Map<string, string>) {
  const targets = new Map<string, string>();
  readXml(parts.get('xl/_rels/workbook.xml.rels'), 'Relationships', {
    open(tag, a) {
      if (tag !== 'Relationship' || !a.Id || !a.Target || a.TargetMode === 'External') return;
      check(!targets.has(a.Id));
      targets.set(a.Id, a.Target.startsWith('/xl/') ? a.Target.slice(1) : 'xl/' + a.Target);
    },
  });
  const strings = readStrings(parts.get('xl/sharedStrings.xml'));
  const formats = readFormats(parts.get('xl/styles.xml'));
  const sheets: Sheet[] = [];
  readXml(parts.get('xl/workbook.xml'), 'workbook', {
    open(tag, a) {
      if (tag !== 'sheet') return;
      if (a.state && a.state !== 'visible') { warnings.add(hiddenWarning); return; }
      const target = targets.get(a['r:id'] ?? '');
      check(a.name && target?.startsWith('xl/worksheets/'));
      limit(sheets.length < 8 && Buffer.byteLength(JSON.stringify(a.name)) <= 160);
      sheets.push({ name: a.name, rows: readSheet(parts.get(target!), strings, formats) });
    },
  });
  return sheets;
}

async function extract(): Promise<ParsedUpload> {
  const { kind, bytes } = workerData;
  const buffer = Buffer.from(bytes);
  if (kind === 'docx') return { text: readDocx(await readOffice(buffer, kind)), warnings: [] };
  const sheets = kind === 'csv' ? readCsv(buffer) : readXlsx(await readOffice(buffer, kind));
  check(sheets.some((s) => s.rows.some((r) => r.cells.some((c) => c?.value.trim()))), 'empty');
  return { sheets, warnings: [...warnings] };
}
extract().then(
  (result) => parentPort!.postMessage({ result }),
  (error) => parentPort!.postMessage({ error: error.message }),
);
