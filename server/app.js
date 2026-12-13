import express from 'express';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { askGateway, gatewayConfig, promptFor, readTurn, TutorError } from './tutor.js';
import { extractPdf, pdfError, PDF_BYTES } from './pdf.js';
import { CHUNK_BYTES } from '../public/pdf-limits.js';
import { splitRanges, rangeDocument } from './pdf-ranges.js';

const stages = ['start', 'answer', 'recheck'];
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const publicDir = fileURLToPath(new URL('../public/', import.meta.url));
const pdfjsDir = new URL('../node_modules/pdfjs-dist/', import.meta.url);
const ortDir = new URL('../node_modules/onnxruntime-web/dist/', import.meta.url);
const isUuid = value => typeof value === 'string' && uuid.test(value);
const fail = (res, status, code, message) => res.status(status).json({ code, message });
const pdfExpired = res => fail(res, 409, 'pdf_expired', '올린 PDF가 만료되었거나 없어요. 학습 화면에서 파일을 다시 올려 주세요.');
const makeStudy = () => ({ messages: [], requests: new Map(), step: 0, attempts: 0 });
function onlySameOrigin(req, res, next) {
  const site = req.get('Sec-Fetch-Site');
  // Fetch Metadata works behind the preview proxy without trusting a rewritten Host header.
  // CLI clients without Origin are allowed; cross-origin browser requests cannot set the PDF headers.
  if ((site && site !== 'same-origin') || (!site && req.get('Origin'))) return fail(res, 403, 'origin', '열려 있는 학습 화면에서 PDF를 올려 주세요.');
  next();
}

function fileNameFrom(req) {
  try {
    const name = decodeURIComponent(req.get('X-Pdf-Name') || '').normalize('NFC');
    return name.length <= 240 && /^[^/\\\p{C}]+\.pdf$/iu.test(name) ? name : null;
  } catch { return null; }
}

export function createApp({ env = process.env, allowHttp = false, timeoutMs = 45_000, idleMs = 45 * 60_000,
  reportTutorFailure = info => console.warn('[tutor]', JSON.stringify(info)),
  reportTutorTiming = env === process.env ? info => console.info('[tutor-timing]', JSON.stringify(info)) : () => {} } = {}) {
  const app = express();
  const config = gatewayConfig(env, allowHttp);
  const sessions = new Map();
  const uploads = new Map();
  let recent = [], active = 0;
  let recentUploads = [];
  function drop(id) {
    clearTimeout(sessions.get(id)?.timer);
    sessions.delete(id);
  }
  function touch(id, session) {
    clearTimeout(session.timer);
    session.timer = setTimeout(() => { if (!session.pending) drop(id); }, idleMs).unref();
  }
  function openSession(id, document = null) {
    const session = { pending: false, document, materialId: document ? randomUUID() : null,
      ranges: document ? splitRanges(document.pages) : [], studies: new Map() };
    sessions.set(id, session);
    touch(id, session);
    return session;
  }
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; media-src 'self' blob:" });
    if (req.path.startsWith('/api/')) res.set('Cache-Control', 'no-store');
    next();
  });
  app.get('/api/status', (_req, res) => res.json({ configured: !!config }));
  app.get('/neural-worker.js', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.set('Content-Security-Policy', "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self' https://huggingface.co https://*.cdn.hf.co https://*.huggingface.co https://*.xethub.hf.co");
    res.sendFile(`${publicDir}neural-worker.js`);
  });
  for (const file of ['ort.wasm.min.mjs', 'ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm']) {
    app.get(`/voice-runtime/1.23.2/${file}`, (_req, res) => res.sendFile(fileURLToPath(new URL(file, ortDir)), { maxAge: '1y', immutable: true }));
  }
  const pdfAssets = { maxAge: '1y', immutable: true, index: false, redirect: false };
  const pdfAssetRoot = '/pdf-assets/6.5.438';
  for (const file of ['pdf.min.mjs', 'pdf.worker.min.mjs']) {
    app.get(`${pdfAssetRoot}/${file}`, (_req, res) => res.sendFile(fileURLToPath(new URL(`legacy/build/${file}`, pdfjsDir)), pdfAssets));
  }
  for (const dir of ['cmaps', 'standard_fonts', 'wasm']) {
    app.use(`${pdfAssetRoot}/${dir}`, express.static(fileURLToPath(new URL(`${dir}/`, pdfjsDir)), pdfAssets));
  }
  const readPdfBody = express.raw({ type: 'application/pdf', limit: PDF_BYTES, inflate: false });
  const readChunk = express.raw({ type: 'application/pdf', limit: CHUNK_BYTES, inflate: false });
  function closeUpload(id, upload) {
    if (uploads.get(id) !== upload) return;
    clearTimeout(upload.timer);
    upload.controller.abort();
    upload.buffer = undefined;
    uploads.delete(id);
  }
  function reserveUpload(id, res, fileName) {
    if (sessions.size + uploads.size >= 64) { fail(res, 429, 'sessions', '열려 있는 학습이 많아요. 잠시 후 다시 시도해 주세요.'); return; }
    const now = Date.now();
    recentUploads = recentUploads.filter(time => now - time < 60_000);
    if (uploads.size >= 2 || recentUploads.length >= 12) { fail(res, 429, 'pdf_busy', '파일 요청이 몰리고 있어요. 잠시 후 다시 시도해 주세요.'); return; }
    recentUploads.push(now);
    const upload = { controller: new AbortController(), fileName, offset: 0, busy: false };
    uploads.set(id, upload);
    return upload;
  }
  async function finishUpload(id, upload, bytes, res) {
    const { signal } = upload.controller;
    const extraction = extractPdf(bytes, signal);
    upload.buffer = bytes = undefined;
    const pages = await extraction;
    if (signal.aborted) return;
    const session = openSession(id, { fileName: upload.fileName, pages });
    const ranges = session.ranges.map(({ segments, ...range }) => range);
    res.status(201).json({ fileName: upload.fileName, pageCount: pages.length, materialId: session.materialId, ranges });
  }
  function uploadFailure(res, upload, problem) {
    if (upload.controller.signal.aborted) return;
    const safe = problem instanceof TutorError ? problem : pdfError('pdf_damaged');
    fail(res, safe.status, safe.code, safe.message);
  }
  app.post('/api/pdf', onlySameOrigin, (req, res) => {
    const id = req.get('X-Lesson-Session');
    if (!isUuid(id)) return fail(res, 400, 'invalid', '학습 화면에서 다시 파일을 골라 주세요.');
    if (Number(req.get('Content-Length')) > PDF_BYTES) return fail(res, 413, 'pdf_size', pdfError('pdf_size').message);
    const fileName = fileNameFrom(req);
    if (!req.is('application/pdf') || !fileName) return fail(res, 415, 'pdf_format', pdfError('pdf_format').message);
    if (sessions.has(id) || uploads.has(id)) return fail(res, 409, 'pdf_existing', '다른 파일을 고른 뒤 다시 올려 주세요.');
    const upload = reserveUpload(id, res, fileName);
    if (!upload) return;
    upload.disconnect = () => res.destroy();
    res.once('close', () => closeUpload(id, upload));
    readPdfBody(req, res, async error => {
      try {
        if (error) throw pdfError(error.status === 413 ? 'pdf_size' : 'pdf_damaged');
        if (upload.controller.signal.aborted) return;
        const done = finishUpload(id, upload, req.body, res);
        req.body = undefined;
        await done;
      } catch (problem) { uploadFailure(res, upload, problem); }
      finally {
        req.body = undefined;
        closeUpload(id, upload);
      }
    });
  });
  app.post('/api/pdf/chunk', onlySameOrigin, (req, res) => {
    const id = req.get('X-Lesson-Session'), fileName = fileNameFrom(req);
    const readNumber = name => /^\d{1,8}$/.test(req.get(name) || '') ? Number(req.get(name)) : NaN;
    const offset = readNumber('X-Pdf-Offset'), total = readNumber('X-Pdf-Size');
    if (!isUuid(id) || !Number.isInteger(offset) || !Number.isInteger(total) || !total || offset >= total)
      return fail(res, 400, 'pdf_chunk', '파일 조각 정보를 확인하지 못했어요. 다시 올려 주세요.');
    if (total > PDF_BYTES) return fail(res, 413, 'pdf_size', pdfError('pdf_size').message);
    if (!req.is('application/pdf') || !fileName) return fail(res, 415, 'pdf_format', pdfError('pdf_format').message);
    const expected = Math.min(CHUNK_BYTES, total - offset);
    if (req.get('Content-Length') && Number(req.get('Content-Length')) !== expected)
      return fail(res, 400, 'pdf_chunk', '파일 조각의 길이가 맞지 않아요. 다시 올려 주세요.');
    let upload = uploads.get(id);
    if (!upload && !offset && !sessions.has(id)) {
      upload = reserveUpload(id, res, fileName);
      if (!upload) return;
      upload.total = total;
      upload.buffer = Buffer.alloc(total);
    }
    if (!upload || upload.busy || upload.offset !== offset || upload.total !== total || upload.fileName !== fileName)
      return fail(res, 409, 'pdf_chunk_order', '파일 조각이 중복되었거나 순서가 맞지 않아요. 다시 올려 주세요.');
    upload.busy = true;
    upload.disconnect = () => res.destroy();
    const abort = () => { if (!res.writableFinished) closeUpload(id, upload); };
    res.once('close', abort);
    clearTimeout(upload.timer);
    upload.timer = setTimeout(() => { closeUpload(id, upload); if (!res.writableEnded) res.destroy(); }, 120_000).unref();
    readChunk(req, res, async error => {
      let keep = false;
      try {
        if (upload.controller.signal.aborted) return;
        if (error || req.body?.length !== expected) {
          return fail(res, error?.status === 413 ? 413 : 400, 'pdf_chunk', '파일 조각을 끝까지 받지 못했어요. 다시 올려 주세요.');
        }
        req.body.copy(upload.buffer, offset);
        req.body = undefined;
        upload.offset += expected;
        if (upload.offset === total) await finishUpload(id, upload, upload.buffer, res);
        else {
          keep = true;
          upload.busy = false;
          upload.disconnect = undefined;
          clearTimeout(upload.timer);
          upload.timer = setTimeout(() => closeUpload(id, upload), 120_000).unref();
          res.json({ nextOffset: upload.offset });
        }
      } catch (problem) { uploadFailure(res, upload, problem); }
      finally {
        req.body = undefined;
        if (!keep) closeUpload(id, upload);
      }
    });
  });
  app.post('/api/pdf/discard', onlySameOrigin, (req, res) => {
    const id = req.get('X-Lesson-Session');
    if (!isUuid(id)) return fail(res, 400, 'invalid', '학습 요청을 확인해 주세요.');
    const upload = uploads.get(id);
    if (upload) { upload.disconnect?.(); closeUpload(id, upload); }
    const session = sessions.get(id);
    if (session?.document) drop(id);
    return res.status(204).end();
  });
  app.post('/api/tutor', express.json({ limit: '16kb' }), async (req, res) => {
    const reject = (...args) => fail(res, ...args);
    if (!req.is('application/json')) return reject(415, 'json', '요청 형식을 확인해 주세요.');
    if (!config) return reject(503, 'not_configured', '팩트챗 연결이 필요해요.');
    const { sessionId, requestId, action, answer, reason, source, materialId, rangeId } = req.body || {};
    if (!isUuid(sessionId) || !isUuid(requestId) || !stages.includes(action))
      return reject(400, 'invalid', '학습 요청을 확인해 주세요.');
    if (action === 'start' && !['upload', 'sample'].includes(source)) return reject(400, 'source_choice', '올린 PDF 또는 예시 자료를 선택해 주세요.');
    if (action !== 'start' && (![answer, reason].every(v => typeof v === 'string' && v.trim() && v.length <= 1200)))
      return reject(400, 'fields', '답과 이유를 각각 1,200자 이내로 적어 주세요.');
    const now = Date.now();
    recent = recent.filter(time => now - time < 60_000);
    let root = sessions.get(sessionId);
    if (!root) {
      if (source === 'upload') return pdfExpired(res);
      if (action !== 'start') return reject(409, 'expired', '학습 시간이 지났어요. 새 학습을 시작해 주세요.');
      if (sessions.size + uploads.size >= 64) return reject(429, 'sessions', '열려 있는 학습이 많아요. 잠시 후 다시 시도해 주세요.');
      if (recent.length >= 24 || active >= 4) return reject(429, 'busy', '요청이 몰리고 있어요. 잠시 후 다시 시도해 주세요.');
      root = openSession(sessionId);
    }
    if (action === 'start' && source === 'upload') {
      if (!root.document) return pdfExpired(res);
      if (!isUuid(materialId)) return reject(400, 'pdf_material_required', 'PDF 업로드 완료를 확인하지 못했어요. 파일을 다시 골라 주세요.');
      if (materialId !== root.materialId) return pdfExpired(res);
    }
    if (action === 'start' && source === 'sample' && root.document) return reject(409, 'source_choice', '예시 자료는 새 학습에서 선택해 주세요.');
    const index = rangeId === undefined ? (root.document ? (root.ranges.length === 1 ? 1 : null) : 0) : rangeId;
    const range = Number.isInteger(index) && index >= 1 ? root.ranges[index - 1] : null;
    if (root.document ? !range : rangeId !== undefined) return reject(400, 'range_choice', '학습할 구간을 골라 주세요.');
    const input = JSON.stringify(action === 'start' ? [action, source, source === 'upload' ? materialId : null, index] : [action, answer.trim(), reason.trim()]);
    let session = root.studies.get(index);
    if (!session && action !== 'start') return reject(409, 'stage', '이 구간의 학습부터 시작해 주세요.');
    const previous = session?.requests.get(requestId);
    if (previous) {
      if (previous.input !== input) return reject(409, 'duplicate', '이미 사용한 제출 번호예요.');
      if (!previous.response) return reject(409, 'pending', '같은 답변을 처리하는 중이에요. 잠시 후 다시 확인해 주세요.');
      return res.status(previous.response.status).json(previous.response.body);
    }
    if (root.pending) return reject(409, 'pending', '앞선 요청을 처리하는 중이에요. 잠시 후 다시 시도해 주세요.');
    const current = root.studies.get(root.activeRange);
    if (root.activeRange !== index && current?.step > 0 && current.step < stages.length)
      return reject(409, 'stage', '진행 중인 구간의 학습을 마친 뒤 다른 구간을 선택해 주세요.');
    session ??= makeStudy();
    if (stages[session.step] !== action) return reject(409, 'stage', '지금 진행 중인 학습 단계부터 이어가 주세요.');
    if (session.attempts >= 8) return reject(429, 'attempts', '이 학습의 요청 한도에 도달했어요. 새 학습을 시작해 주세요.');
    if (recent.length >= 24 || active >= 4) return reject(429, 'busy', '요청이 몰리고 있어요. 잠시 후 다시 시도해 주세요.');
    const document = root.document ? rangeDocument(root.document, range) : null;
    const turn = { role: 'user', content: action === 'start' ? promptFor(action, undefined, undefined, document) : promptFor(action, answer.trim(), reason.trim(), document) };
    // Gateway is stateless: pass this range once in the turn history, not the whole PDF.
    // Rebuild the initial context instead of storing a second copy of the document in each study.
    const context = document && action !== 'start' ? [{ role: 'user', content: promptFor('start', undefined, undefined, document) }] : [];
    const entry = { input, response: null };
    root.studies.set(index, session);
    root.activeRange = index;
    session.requests.set(requestId, entry);
    root.pending = true;
    session.attempts++;
    recent.push(now);
    active++;
    const started = performance.now();
    const deadline = started + timeoutMs;
    const timings = [];
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const metrics = { modelJson: 'not_checked', validation: 'not_checked' };
        timings.push(metrics);
        try {
          const content = await askGateway(config, [...context, ...session.messages, turn], Math.max(1, Math.floor(deadline - performance.now())), metrics);
          const data = readTurn(action, content, document, metrics);
          metrics.validation = 'valid';
          if (!document || action !== 'start') session.messages.push(turn);
          session.messages.push({ role: 'assistant', content });
          session.step++;
          if (session.step === stages.length) session.messages = [];
          entry.response = { status: 200, body: { data } };
          break;
        } catch (error) {
          const code = error instanceof TutorError ? error.code : 'internal';
          if (code === 'source') metrics.validation = 'source_unavailable';
          else if (code === 'format' && metrics.modelJson === 'valid') metrics.validation = 'invalid';
          // Retry only an explicit transient Gateway status, never an ambiguous network timeout or a denied request.
          const retry = attempt === 0 && code === 'gateway_unavailable' && !res.destroyed && session.attempts < 8 &&
            recent.length < 24 && deadline - performance.now() > Math.min(8_000, timeoutMs / 2);
          if (code !== 'source') reportTutorFailure({ action, source: document ? 'upload' : 'sample', code,
            upstreamStatus: error instanceof TutorError ? error.upstreamStatus : null, retry });
          if (!retry) throw error;
          await wait(250);
          const retryAt = Date.now();
          recent = recent.filter(time => retryAt - time < 60_000);
          if (res.destroyed || recent.length >= 24 || deadline - performance.now() < 500) throw error;
          session.attempts++;
          recent.push(retryAt);
        }
      }
    } catch (error) {
      entry.response = error instanceof TutorError
        ? { status: error.status, body: { code: error.code, message: error.message } }
        : { status: 500, body: { code: 'internal', message: '요청을 마치지 못했어요. 다시 시도해 주세요.' } };
    } finally {
      active--;
      root.pending = false;
      if (sessions.get(sessionId) === root) touch(sessionId, root);
    }
    reportTutorTiming({ action, source: document ? 'upload' : 'sample', status: entry.response.status,
      type: 'application/json', code: entry.response.body.code ?? null, elapsedMs: Math.round(performance.now() - started),
      connectionClosed: res.destroyed, attempts: timings });
    return res.status(entry.response.status).json(entry.response.body);
  });
  app.use(express.static(publicDir, { setHeaders(res, filePath) {
    if (/\.(?:html|js|css)$/.test(filePath)) res.setHeader('Cache-Control', 'no-store');
  } }));
  app.use((err, _req, res, _next) => {
    const status = err.status === 413 ? 413 : err.status === 400 ? 400 : 500;
    res.status(status).json({ code: 'request', message: status === 413 ? '요청이 너무 길어요. 답과 이유를 줄여 주세요.' : '요청을 처리하지 못했어요.' });
  });
  return app;
}
