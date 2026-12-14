import { fileURLToPath } from 'node:url';
import { copyFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createWorker, OEM, PSM } from 'tesseract.js';
import kor from '@tesseract.js-data/kor';
import eng from '@tesseract.js-data/eng';
import { getDocument, AnnotationMode } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { createCanvas } from '@napi-rs/canvas';

// Run in the disposable PDF worker without image files or a language cache.
export async function recognize(bytes, targets, progress, remaining) {
  if (!targets.length) return;
  const task = getDocument({ data: bytes, useWasm: false, enableXfa: false, verbosity: 0,
    maxImageSize: 24_000_000, disableFontFace: true });
  const langPath = fileURLToPath(new URL('../node_modules/.cache/catchup-ocr-v1/', import.meta.url));
  await mkdir(langPath, { recursive: true });
  let worker;
  try {
    const doc = await task.promise;
    for (const lang of [kor, eng]) {
      const file = lang.code + '.traineddata.gz';
      await copyFile(join(lang.langPath + '_best_int', file), join(langPath, file));
    }
    worker = await createWorker('kor+eng', OEM.LSTM_ONLY,
      { langPath, cacheMethod: 'none', errorHandler: () => {} });
    await worker.setParameters({ tessedit_pageseg_mode: PSM.AUTO, user_defined_dpi: '180' });
    for (const [index, item] of targets.entries()) {
      const page = await doc.getPage(item.page);
      const base = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: 1800 / Math.max(base.width, base.height) });
      const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
      try {
        await page.render({ canvas, canvasContext: canvas.getContext('2d'), viewport,
          annotationMode: AnnotationMode.DISABLE }).promise;
        const { data } = await worker.recognize(canvas.toBuffer('image/png'));
        const clean = s => s.replace(/\s+/gu, '').toLowerCase();
        const text = data.text.split('\n').map(s => s.trim())
          .filter(line => line && !clean(item.text).includes(clean(line))).join('\n');
        if (data.confidence >= 40 && (text.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= 4) {
          if (item.text) item.text += '\n';
          item.ocrStart = item.text.length;
          item.text += text;
          remaining -= text.length + Number(item.ocrStart > 0);
          if (remaining < 0) return 'pdf_text';
        }
      } finally {
        page.cleanup();
        canvas.width = canvas.height = 1;
      }
      progress(index + 1);
    }
  } finally {
    await worker?.terminate();
    await task.destroy();
  }
}
