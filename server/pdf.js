import { Worker } from 'node:worker_threads';
import { TutorError } from './tutor.js';
import { PDF_BYTES, PDF_PAGES, PDF_CHARS } from '../public/pdf-limits.js';

export { PDF_BYTES, PDF_PAGES, PDF_CHARS };
const problems = {
  pdf_empty: '빈 파일이에요. 내용이 있는 PDF를 골라 주세요.',
  pdf_format: 'PDF 파일이 아니에요. 강의 PDF를 골라 주세요.',
  pdf_size: 'PDF가 50MB를 넘어요. 더 작은 파일을 골라 주세요.',
  pdf_pages: 'PDF가 100쪽을 넘어요. 필요한 부분만 담은 파일을 골라 주세요.',
  pdf_text: '추출한 글자가 200,000자를 넘어요. 분량을 줄인 PDF를 골라 주세요.',
  pdf_scan: '스캔본 또는 이미지 위주의 PDF라 글자를 읽을 수 없어요. 로컬 OCR을 켜고 다시 읽어 주세요.',
  pdf_ocr: '로컬 OCR에 실패했어요. 다시 시도하거나 OCR을 꺼 주세요.',
  pdf_ocr_empty: 'OCR로 읽을 글자가 없어요. 더 선명한 자료를 선택해 주세요.',
  pdf_password: '암호가 걸린 PDF예요. 암호를 해제한 파일을 올려 주세요.',
  pdf_damaged: 'PDF가 손상되었거나 형식을 읽을 수 없어요. 다시 저장한 파일을 올려 주세요.',
  pdf_timeout: 'PDF를 읽는 데 시간이 너무 오래 걸려요. 더 작은 파일로 다시 시도해 주세요.',
};

export function pdfError(code) {
  return new TutorError(code === 'pdf_size' ? 413 : 422, code, problems[code]);
}

export function extractPdf(buffer, signal, onProgress) {
  if (!buffer?.length) throw pdfError('pdf_empty');
  if (buffer.length > PDF_BYTES) throw pdfError('pdf_size');
  if (!/%PDF-\d\.\d/.test(buffer.subarray(0, 1024).toString('latin1'))) throw pdfError('pdf_format');
  if (!buffer.subarray(-4096).includes('%%EOF')) throw pdfError('pdf_damaged');
  return new Promise((resolve, reject) => {
    const bytes = Uint8Array.from(buffer);
    const worker = new Worker(new URL('./pdf-worker.js', import.meta.url), {
      workerData: { bytes, maxPages: PDF_PAGES, maxChars: PDF_CHARS, ocr: !!onProgress }, transferList: [bytes.buffer],
      env: {}, execArgv: [], stdout: true, stderr: true,
      resourceLimits: { maxOldGenerationSizeMb: onProgress ? 256 : 96, maxYoungGenerationSizeMb: 24 },
    });
    worker.stdout.resume(); worker.stderr.resume();
    let settled = false;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      void worker.terminate().catch(() => {});
      if (error) reject(error); else resolve(result);
    };
    const abort = () => finish(pdfError('pdf_timeout'));
    const timer = setTimeout(() => finish(pdfError('pdf_timeout')), onProgress ? 600_000 : 25_000);
    worker.on('message', ({ error, pages, progress }) => {
      if (progress) return onProgress?.(progress);
      finish(error ? pdfError(error) : null, pages);
    });
    worker.once('error', () => finish(pdfError('pdf_damaged')));
    worker.once('exit', () => finish(pdfError('pdf_damaged')));
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}
