const assets = '/pdf-assets/6.5.438/';

async function renderPage(file, number, canvas, signal) {
  const pdfjs = await import(`${assets}pdf.min.mjs`);
  signal.throwIfAborted();
  const data = new Uint8Array(await file.arrayBuffer());
  signal.throwIfAborted();
  pdfjs.GlobalWorkerOptions.workerSrc = `${assets}pdf.worker.min.mjs`;
  const doc = pdfjs.getDocument({ data, cMapUrl: `${assets}cmaps/`, standardFontDataUrl: `${assets}standard_fonts/`,
    wasmUrl: `${assets}wasm/`, useWasm: false, enableXfa: false, stopAtErrors: true });
  let render, destroy;
  const cleanup = () => {
    if (!destroy) {
      render?.cancel();
      destroy = doc.destroy().catch(() => {});
    }
    return destroy;
  };
  signal.addEventListener('abort', cleanup, { once: true });
  try {
    const pdf = await doc.promise;
    signal.throwIfAborted();
    const page = await pdf.getPage(number);
    signal.throwIfAborted();
    const base = page.getViewport({ scale: 1 });
    if (!(base.width > 0 && base.height > 0 && Number.isFinite(base.width + base.height))) throw new Error('Invalid PDF page size');
    const scale = Math.min(1800 / base.width, 2400 / base.height);
    const viewport = page.getViewport({ scale });
    canvas.width = Math.max(1, Math.ceil(viewport.width));
    canvas.height = Math.max(1, Math.ceil(viewport.height));
    render = page.render({ canvas, viewport, annotationMode: pdfjs.AnnotationMode.DISABLE });
    await render.promise;
  } finally {
    signal.removeEventListener('abort', cleanup);
    await cleanup();
  }
}

function el(tag, text, className) {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  if (className) element.className = className;
  return element;
}

export function openSourcePage({ file, item, label, trigger, onClose }) {
  const dialog = el('dialog', null, 'source-dialog');
  const bar = el('header', null, 'source-dialog-bar');
  const heading = el('div');
  const title = el('h2', `다시 볼 원문 · ${item.page}쪽`);
  title.id = 'source-page-title';
  dialog.setAttribute('aria-labelledby', title.id);
  const close = el('button', '닫기', 'secondary');
  close.type = 'button';
  close.autofocus = true;
  heading.append(title, el('p', label, 'subtle'));
  bar.append(heading, close);
  const body = el('div', null, 'source-dialog-body');
  const status = el('p', '원문을 불러오는 중…', 'source-status');
  status.setAttribute('role', 'status');
  const excerpt = el('details', null, 'source-excerpt');
  excerpt.open = true;
  excerpt.append(el('summary', '원문과 대조한 근거 문구'), el('p', item.quote, 'plain'));
  const canvas = el('canvas');
  canvas.hidden = true;
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', `올린 PDF의 ${item.page}쪽 원문`);
  body.append(status, canvas, excerpt);
  dialog.append(bar, body);
  document.body.append(dialog);

  const controller = new AbortController();
  let closed = false;
  let timedOut = false;
  const fail = () => {
    canvas.hidden = true;
    status.textContent = '원문 페이지를 표시하지 못했어요. 아래에서 확인된 발췌를 읽을 수 있어요.';
    excerpt.open = true;
  };
  const timer = setTimeout(() => { timedOut = true; controller.abort(); fail(); }, 20_000);
  const dismiss = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    controller.abort();
    if (dialog.open) dialog.close();
    dialog.remove();
    if (trigger.isConnected) trigger.focus({ preventScroll: true });
    onClose?.();
  };
  close.addEventListener('click', dismiss);
  dialog.addEventListener('cancel', event => { event.preventDefault(); dismiss(); });
  dialog.addEventListener('close', dismiss);
  dialog.showModal();
  close.focus();
  void renderPage(file, item.page, canvas, controller.signal).then(() => {
    if (closed || timedOut) return;
    canvas.hidden = false;
    status.textContent = `${item.page}쪽을 표시했어요.`;
    if (!excerpt.contains(document.activeElement)) excerpt.open = false;
  }, () => { if (!closed && !timedOut) fail(); }).finally(() => clearTimeout(timer));
  return dismiss;
}
