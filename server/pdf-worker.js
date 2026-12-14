import { parentPort, workerData } from 'node:worker_threads';
import { getDocumentProxy, getResolvedPDFJS } from 'unpdf';

async function extract({ bytes, maxPages, maxChars, ocr }) {
  const document = await getDocumentProxy(ocr ? bytes.slice() : bytes, { stopAtErrors: true, verbosity: 0, isEvalSupported: false, useWasm: false });
  try {
    if (document.numPages > maxPages) return { error: 'pdf_pages' };
    const pages = [];
    let total = 0;
    for (let number = 1; number <= document.numPages; number++) {
      const page = await document.getPage(number);
      const { items } = await page.getTextContent();
      let text = '';
      for (const item of items) {
        if (typeof item.str === 'string') text += item.str + (item.hasEOL ? '\n' : ' ');
      }
      text = text.replace(/[ \t]+\n/g, '\n').trim();
      total += text.length;
      if (total > maxChars) return { error: 'pdf_text' };
      pages.push({ page: number, text });
      page.cleanup();
    }
    if (ocr) {
      const targets = pages.filter(p => p.text.length < 80);
      const progress = done => parentPort.postMessage({ progress: { done, total: targets.length } });
      progress(0);
      try {
        const { recognize } = await import('./local-ocr.js');
        const error = await recognize(bytes, targets, progress, maxChars - total);
        if (error) return { error };
      } catch { return { error: 'pdf_ocr' }; }
      if (!pages.some(p => /[\p{L}\p{N}]/u.test(p.text))) return { error: 'pdf_ocr_empty' };
    } else if (!pages.some(page => /[\p{L}\p{N}]/u.test(page.text))) {
      const { OPS } = await getResolvedPDFJS();
      const marks = new Set(Object.entries(OPS).filter(([name]) => /^(?:paint.*Image|constructPath)/.test(name)).map(([, id]) => id));
      for (const { page: number } of pages) {
        const page = await document.getPage(number);
        if ((await page.getOperatorList()).fnArray.some(op => marks.has(op))) return { error: 'pdf_scan' };
      }
      return { error: pages.some(page => page.text) ? 'pdf_scan' : 'pdf_empty' };
    }
    return { pages };
  } finally { await document.loadingTask.destroy(); }
}

try { parentPort.postMessage(await extract(workerData)); }
catch (error) { parentPort.postMessage({ error: error?.name === 'PasswordException' ? 'pdf_password' : 'pdf_damaged' }); }
