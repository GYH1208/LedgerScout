import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { validWebOrigin, type TextInput } from '@ledgerscout/agent-runtime';
import { extractOfficialPdfText } from '../../equity-data/src/pdf-text.js';
import { summarizeTables, type ParsedUpload } from './research-table.js';

const maxFile = 2 * 1024 * 1024;
export class MaterialError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

async function parseOffice(kind: string, bytes: Buffer, signal: AbortSignal) {
  signal.throwIfAborted();
  const worker = new Worker(new URL('./research-office-worker.ts', import.meta.url), {
    workerData: { kind, bytes }, execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: 96, maxYoungGenerationSizeMb: 16 },
  });
  const stop = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
  let onAbort = () => {};
  try {
    const parsed = await new Promise<ParsedUpload>((resolve, reject) => {
      onAbort = () => reject(Error('timeout'));
      stop.addEventListener('abort', onAbort, { once: true });
      worker.once('message', ({ result, error }) => result ? resolve(result) : reject(Error(error)));
      worker.once('error', reject);
      worker.once('exit', () => reject(Error('invalid')));
      if (stop.aborted) onAbort();
    });
    return { text: parsed.text ?? summarizeTables(parsed.sheets!), sheets: parsed.sheets, warnings: parsed.warnings };
  } catch (error) {
    signal.throwIfAborted();
    const code = error instanceof Error ? error.message : '';
    if (code === 'timeout') throw new MaterialError('文件解析超时，请拆分文件。', 422);
    if (code === 'limit') throw new MaterialError(
      '文件展开最多 8 MiB、256 个条目。表格限 8 张可见表、5000 行、64 列、4 万个单元格，每格最多约 1 KiB。提取内容最多 512 KiB，请拆分文件。', 413);
    throw new MaterialError(code === 'empty' ? '没有可读取的正文或表格内容。' :
      kind === 'csv' ? 'CSV 无法读取，请检查 UTF-8 编码、逗号分隔和引号。' :
        kind.toUpperCase() + ' 无法读取，请检查文件是否损坏、加密或格式不符。', 422);
  } finally {
    stop.removeEventListener('abort', onAbort);
    await worker.terminate();
  }
}

/** Only explicit browser uploads. Never interpret a file name as a path or URL. */
export async function importMaterials(
  texts: unknown,
  files: unknown,
  signal: AbortSignal,
): Promise<TextInput[]> {
  if (!Array.isArray(texts) || !Array.isArray(files) || texts.length + files.length > 4)
    throw new MaterialError('文本与文件合计最多 4 份。');
  const result: TextInput[] = [];
  for (const item of texts) {
    if (
      !item ||
      typeof item.title !== 'string' ||
      typeof item.text !== 'string' ||
      (item.web !== undefined && !validWebOrigin(item.web)) ||
      Object.keys(item).some((k) => k !== 'title' && k !== 'text' && k !== 'web')
    )
      throw new MaterialError('文本材料格式无效。');
    result.push({ title: item.title, text: item.text, ...(item.web ? {web:item.web} : {}) });
  }
  let total = 0;
  for (const item of files) {
    if (
      !item ||
      typeof item.name !== 'string' ||
      typeof item.data !== 'string' ||
      Object.keys(item).some((k) => k !== 'name' && k !== 'data') ||
      item.name.length > 100 ||
      /[\\/\x00-\x1f\x7f]/.test(item.name) ||
      !/^.+\.(?:md|markdown|txt|pdf|docx|csv|xlsx)$/i.test(item.name)
    )
      throw new MaterialError('请选择 PDF、TXT、Markdown、DOCX、CSV 或 XLSX 文件，文件名最多 100 个字符。');
    const bytes = Buffer.from(item.data, 'base64');
    if (!bytes.length || bytes.toString('base64') !== item.data)
      throw new MaterialError('文件为空或传输不完整。');
    total += bytes.length;
    if (bytes.length > maxFile || total > 2 * maxFile)
      throw new MaterialError('单个文件最多 2 MiB，合计最多 4 MiB。', 413);
    const title = item.name,
      fileHash = createHash('sha256').update(bytes).digest('hex');
    const kind = title.split('.').at(-1).toLowerCase();
    if (kind === 'docx' || kind === 'csv' || kind === 'xlsx') {
      const { text, warnings, sheets } = await parseOffice(kind, bytes, signal);
      result.push({ title, text, file: { kind, fileHash, warnings, ...(sheets ? { sheets } : {}) } });
    } else if (/\.pdf$/i.test(title)) {
      if (!bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw new MaterialError('文件缺少 PDF 标识。');
      try {
        const { pages, warnings } = await extractOfficialPdfText(bytes, signal);
        result.push({
          title,
          text: '',
          file: {
            kind: 'pdf',
            fileHash,
            pages,
            warnings: warnings.map((w) =>
              w.includes('truncated')
                ? '已达到 PDF 解析上限，仅索引前 100 页或 50 万字符内的可读文字。'
                : '部分页面无可提取的文字，已跳过，未运行 OCR。',
            ),
          },
        });
      } catch (error) {
        if (signal.aborted) throw signal.reason;
        const code = error instanceof Error ? error.message : '';
        throw new MaterialError(
          code === 'NO_EXTRACTABLE_TEXT'
            ? 'PDF 没有可提取的文本，暂不支持扫描件 OCR。'
            : code === 'DOCUMENT_PDF_TIMEOUT'
              ? 'PDF 解析超时，请拆分文件。'
              : 'PDF 无法读取，请检查文件是否损坏、加密或仅含图片。',
          422,
        );
      }
    } else {
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        throw new MaterialError('请将文本另存为 UTF-8 编码。');
      }
      if (!text.trim() || /[\x00-\x08\x0b\x0e-\x1f]|^%PDF-/.test(text))
        throw new MaterialError('文本文件为空或含二进制数据。');
      result.push({
        title,
        text,
        file: { kind: /\.txt$/i.test(title) ? 'txt' : 'markdown', fileHash, warnings: [] },
      });
    }
  }
  return result;
}
