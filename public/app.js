import { openSourcePage } from './source-page.js';
import { PDF_BYTES, CHUNK_BYTES } from './pdf-limits.js';
import { createListenPlayer } from './listen-player.js';

const $ = id => document.getElementById(id);
const stage = $('stage'), status = $('connection'), notice = $('notice'), feedback = $('feedback');
const progress = [...$('progress').children];
const startMarkup = [...stage.childNodes].map(child => child.cloneNode(true));
const labels = { understood: '이해했어요', review: '복습이 필요해요', unclear: '이해 여부 확인 필요' };
let sessionId, ready = false, busy = false, step = 1;
let lesson, first, last, firstInput, lastInput, request;
let listenPlayer, source, selected, startIntent, closeSourcePage, activeRange;

function node(tag, text, className) {
  const el = document.createElement(tag);
  if (text != null) el.textContent = text;
  if (className) el.className = className;
  return el;
}
function button(text, fn, className = 'primary') {
  const el = node('button', text, className);
  el.type = 'button';
  el.addEventListener('click', fn);
  return el;
}
function message(text = '', error = false) {
  feedback.textContent = text;
  feedback.toggleAttribute('data-error', error);
}
function updateStart() {
  if ($('next-range')) $('next-range').disabled = busy;
  if ($('continue-range')) $('continue-range').disabled = busy || !ready;
  if ($('reset-lesson')) $('reset-lesson').disabled = busy;
  if (!$('start')) return;
  const uploading = selected?.state === 'uploading';
  $('start').disabled = !ready || busy || !!startIntent;
  $('start').textContent = busy ? '학습 시작 중…' : startIntent ? 'PDF 확인 후 시작하는 중…' : uploading ? '업로드 후 학습 시작' : '올린 PDF로 학습 시작';
  $('start-sample').disabled = !ready || busy || uploading || !!startIntent;
  $('pdf-file').disabled = busy;
  $('pdf-clear').disabled = busy;
  $('pdf-clear').hidden = !$('pdf-file').files.length;
  if ($('initial-range')) $('initial-range').disabled = busy || !!startIntent;
}
const edgeLabel = ({ page, part }) => `${page}쪽${part ? ` (${part}번째 부분)` : ''}`;
function rangeLabel(range) {
  if (!range) return '';
  const { start, end } = range;
  if (start.page === end.page && start.part === end.part) return edgeLabel(start);
  return start.part || end.part ? `${edgeLabel(start)}부터 ${edgeLabel(end)}까지` : `${start.page}–${end.page}쪽`;
}
function rangePicker(id, item, afterResult = false) {
  const field = node('div', null, 'field range-field');
  const label = node('label', afterResult ? '이어서 학습할 구간' : '학습할 구간');
  const menu = node('select');
  label.htmlFor = menu.id = id;
  menu.name = 'range';
  const blank = node('option', '구간을 선택해 주세요');
  blank.value = '';
  menu.append(blank);
  for (const range of item.ranges) {
    const finished = item.completed.has(range.id);
    const option = node('option', `구간 ${range.id} · ${rangeLabel(range)}${finished ? ' (학습 완료)' : ''}`);
    option.value = range.id;
    option.disabled = finished;
    menu.append(option);
  }
  field.append(label, menu);
  return field;
}
function uploadStatus(state, text) {
  const status = $('pdf-status');
  if (!status) return;
  status.dataset.state = state;
  status.textContent = text;
  $('pdf-progress').hidden = state !== 'uploading';
  updateStart();
}
function discardPdf(id) {
  if (id) void fetch('/api/pdf/discard', { method: 'POST', headers: { 'X-Lesson-Session': id } }).catch(() => {});
}
function clearPdf(resetField = true) {
  closeSourcePage?.();
  closeSourcePage = undefined;
  const old = selected;
  selected = undefined;
  startIntent = undefined;
  old?.xhr?.abort();
  discardPdf(old?.sessionId);
  if (resetField && $('pdf-file')) $('pdf-file').value = '';
  $('pdf-ranges')?.replaceChildren();
  uploadStatus('', '');
  message();
}
function readSelection() {
  const file = $('pdf-file')?.files[0];
  if (!file && !selected) return null;
  if (file && selected?.file === file) return selected;
  clearPdf(false);
  if (!file) return null;
  sessionId = source = request = undefined;
  selected = { file, state: 'selected' };
  uploadStatus('selected', `${file.name} — 선택했어요.`);
  return selected;
}
function uploadPdf(item) {
  if (item.state === 'done') return Promise.resolve(true);
  if (item.state === 'uploading') return item.pending;
  const { file } = item;
  const reject = text => {
    item.state = 'error';
    uploadStatus('error', `${file.name} — ${text}`);
    return false;
  };
  if (!/\.pdf$/i.test(file.name)) return Promise.resolve(reject('PDF 파일을 골라 주세요.'));
  if (!file.size) return Promise.resolve(reject('빈 파일이에요. 내용이 있는 PDF를 골라 주세요.'));
  if (file.size > PDF_BYTES) return Promise.resolve(reject('50MB 이하 PDF를 골라 주세요.'));
  if (!globalThis.crypto?.randomUUID) return Promise.resolve(reject('보안이 적용된 미리보기에서 다시 열어 주세요.'));
  discardPdf(item.sessionId);
  item.sessionId = crypto.randomUUID();
  item.state = 'uploading';
  const meter = $('pdf-progress');
  meter.removeAttribute('value');
  uploadStatus('uploading', `${file.name} — 올리는 중…`);
  const chunked = file.size > CHUNK_BYTES;
  function transfer(offset, end) { return new Promise((resolve, rejectTransfer) => {
    const xhr = item.xhr = new XMLHttpRequest();
    const failure = text => rejectTransfer(new Error(text));
    xhr.upload.onprogress = event => {
      if (selected !== item || !event.lengthComputable) return;
      meter.max = file.size;
      meter.value = offset + event.loaded;
    };
    xhr.upload.onload = () => {
      if (selected !== item || end !== file.size) return;
      meter.removeAttribute('value');
      uploadStatus('uploading', `${file.name} — 쪽별 텍스트를 읽는 중…`);
    };
    xhr.onload = () => {
      if (xhr.status === (end === file.size ? 201 : 200) && xhr.response) return resolve(xhr.response);
      failure(xhr.response?.message || (xhr.status === 413 ? '미리보기의 전송 용량 제한에 걸렸어요. 더 작은 파일로 다시 시도해 주세요.' : '업로드 완료를 확인하지 못했어요. 다시 시도해 주세요.'));
    };
    xhr.onabort = () => failure('업로드가 취소됐어요.');
    xhr.onerror = xhr.ontimeout = () => failure('파일을 올리지 못했어요. 연결을 확인하고 다시 시도해 주세요.');
    try {
      xhr.open('POST', chunked ? '/api/pdf/chunk' : '/api/pdf');
      xhr.responseType = 'json';
      xhr.timeout = 45_000;
      xhr.setRequestHeader('Content-Type', 'application/pdf');
      xhr.setRequestHeader('X-Lesson-Session', item.sessionId);
      xhr.setRequestHeader('X-Pdf-Name', encodeURIComponent(file.name));
      if (chunked) {
        xhr.setRequestHeader('X-Pdf-Size', file.size);
        xhr.setRequestHeader('X-Pdf-Offset', offset);
      }
      xhr.send(chunked ? file.slice(offset, end) : file);
    } catch { failure('파일을 올리지 못했어요. 다시 선택해 주세요.'); }
  }); }
  item.pending = (async () => {
    try {
      let result;
      for (let offset = 0; offset < file.size; offset += CHUNK_BYTES) {
        const end = Math.min(file.size, offset + CHUNK_BYTES);
        result = await transfer(offset, end);
        if (selected !== item) return false;
        if (end !== file.size && result.nextOffset !== end) throw new Error('파일 조각을 확인하지 못했어요. 다시 올려 주세요.');
      }
      const { pageCount, materialId, fileName, ranges } = result || {};
      if (!Number.isInteger(pageCount) || pageCount < 1 || !materialId || typeof fileName !== 'string' || !Array.isArray(ranges) || !ranges.length)
        throw new Error('업로드 완료를 확인하지 못했어요. 다시 시도해 주세요.');
      Object.assign(item, { materialId, pageCount, ranges, completed: new Set(), state: 'done' });
      if (ranges.length > 1) $('pdf-ranges').append(node('p', `한 번에 최대 30,000자씩, ${ranges.length}개 구간으로 나눴어요. 원하는 쪽부터 학습할 수 있어요.`, 'subtle'), rangePicker('initial-range', item));
      uploadStatus('done', `${fileName} · ${pageCount}쪽 · 업로드 완료`);
      return true;
    } catch (error) {
      if (selected !== item) return false;
      discardPdf(item.sessionId);
      return reject(error.message);
    } finally { item.xhr = undefined; }
  })();
  return item.pending;
}
function handleSelection() {
  const item = readSelection();
  if (item?.state === 'selected') void uploadPdf(item);
  updateStart();
}
async function startUploadedLesson() {
  if (!ready || busy || startIntent) return;
  const item = readSelection();
  if (!item) return uploadStatus('error', '학습할 PDF 파일을 먼저 골라 주세요.');
  const intent = startIntent = { item };
  updateStart();
  try {
    if (!await uploadPdf(item) || startIntent !== intent || selected !== item || $('pdf-file')?.files[0] !== item.file) return;
    const chosen = item.ranges.length === 1 ? item.ranges[0] : item.ranges.find(range => range.id === Number($('initial-range').value));
    if (!chosen) {
      message('학습할 구간을 골라 주세요.', true);
      $('initial-range').disabled = false;
      $('initial-range').focus();
      return;
    }
    source = 'upload';
    sessionId = item.sessionId;
    await send('start', $('start'), { materialId: item.materialId }, chosen);
  } finally {
    if (startIntent === intent) {
      startIntent = undefined;
      if ($('pdf-file') && $('pdf-file').files[0] !== item.file) handleSelection();
    }
    updateStart();
  }
}
function bindStart() {
  for (const event of ['input', 'change', 'cancel']) $('pdf-file').addEventListener(event, handleSelection);
  $('pdf-clear').addEventListener('click', () => { clearPdf(); $('pdf-file').focus(); });
  $('start').addEventListener('click', startUploadedLesson);
  $('start-sample').addEventListener('click', () => {
    if (source !== 'sample') {
      clearPdf();
      sessionId = request = undefined;
      source = 'sample';
    }
    void send('start', $('start-sample'));
  });
  handleSelection();
}
async function checkStatus() {
  $('check').disabled = true;
  try {
    const res = await fetch('/api/status', { cache: 'no-store' });
    if (!res.ok) throw new Error();
    ready = (await res.json()).configured === true;
    status.textContent = ready ? '연결 설정 있음' : '연결 필요';
    status.dataset.state = ready ? 'set' : 'missing';
    notice.hidden = ready;
    message();
  } catch {
    ready = false;
    status.textContent = '연결 확인 실패';
    status.dataset.state = 'missing';
    notice.hidden = false;
    message('연결 상태를 확인하지 못했어요. 다시 확인해 주세요.', true);
  } finally {
    $('check').disabled = false;
    updateStart();
  }
}

function block(title, ...body) {
  const wrap = node('section', null, 'block');
  wrap.append(node('h3', title), ...body);
  return wrap;
}
function list(items) {
  const el = node('ol');
  el.append(...items.map(item => node('li', item, 'plain')));
  return el;
}
function evidence(item, extra = false) {
  const wrap = node('div');
  const p = node('p', extra ? `추가: ${item.text}` : item.text, 'plain');
  p.append(node('span', item.page === null ? (extra ? '· 원문 쪽수 확인 필요' : '근거 확인 필요') : (extra ? `· 원문 ${item.page}쪽` : `(p.${item.page})`), 'ref'));
  wrap.append(p);
  if (item.quote) {
    const ref = node('details', null, 'subtle');
    ref.append(node('summary', '원문과 대조한 근거 문구'), node('p', item.quote, 'plain'));
    wrap.append(ref);
  }
  if (item.section) wrap.append(node('p', `근거 절: ${item.section}`, 'subtle'));
  if (item.fileName) wrap.append(node('p', `근거 파일: ${item.fileName}`, 'subtle'));
  return wrap;
}
function paragraph(text) { return node('p', text, 'plain'); }
function answerForm(action) {
  const form = node('form');
  const title = action === 'answer' ? '첫 답변 제출' : '재확인 답변 제출';
  const submit = node('button', title, 'primary');
  const fields = [['answer', '답', '내가 생각한 답을 적어 보세요…'], ['reason', '이유', '그렇게 생각한 이유를 한두 문장으로 적어 보세요…']];
  for (const [name, label, placeholder] of fields) {
    const wrap = node('div', null, 'field');
    const caption = node('label', label);
    const input = node('textarea');
    input.id = caption.htmlFor = `${action}-${name}`;
    input.name = name;
    input.placeholder = placeholder;
    input.autocomplete = 'off';
    input.required = true;
    input.maxLength = 1200;
    input.rows = 2;
    input.addEventListener('input', () => input.setCustomValidity(''));
    wrap.append(caption, input);
    form.append(wrap);
  }
  submit.type = 'submit';
  form.append(submit);
  form.addEventListener('submit', event => {
    event.preventDefault();
    const answer = form.elements.namedItem('answer');
    const reason = form.elements.namedItem('reason');
    for (const [field, label] of [[answer, '답을'], [reason, '이유를']]) if (!field.value.trim()) {
      field.setCustomValidity(`${label} 적어 주세요.`);
      field.reportValidity();
      return;
    }
    void send(action, submit, { answer: answer.value.trim(), reason: reason.value.trim() });
  });
  return form;
}
function actions(...buttons) {
  const wrap = node('div', null, 'actions');
  wrap.append(...buttons);
  return wrap;
}
function addSourcePage(review) {
  // Only the server's exact excerpt match returns both page and quote.
  if (source !== 'upload' || selected?.state !== 'done' || selected.sessionId !== sessionId || !(selected.file instanceof File)) return;
  const verified = item => Number.isInteger(item?.page) && activeRange && item.page >= activeRange.start.page && item.page <= activeRange.end.page &&
    typeof item.quote === 'string' && item.quote.trim().length >= 4;
  const fromRecheck = verified(last.feedback);
  const item = fromRecheck ? last.feedback : first.assessment === 'review' && verified(first.feedback) ? first.feedback : null;
  if (!item) return;
  const label = fromRecheck ? '재확인 피드백' : '첫 오답 분석';
  const summary = node('div', null, 'source-link');
  if (!fromRecheck) summary.append(node('span', '첫 오답 분석에서 확인한 근거', 'subtle'));
  const trigger = button(`다시 볼 원문 · ${item.page}쪽`, () => {
    if (busy || source !== 'upload' || selected?.state !== 'done' || selected.sessionId !== sessionId) return;
    closeSourcePage = openSourcePage({ file: selected.file, item, label, trigger, onClose: () => { closeSourcePage = undefined; } });
  }, 'secondary');
  trigger.setAttribute('aria-haspopup', 'dialog');
  summary.append(trigger);
  review.append(summary);
}
function remainingRanges() {
  if (selected?.ranges.length <= 1 || !activeRange) return null;
  const item = selected;
  if (item.completed.size === item.ranges.length) return block('구간 학습 완료', paragraph('이 PDF의 모든 구간을 학습했어요.'));
  const picker = rangePicker('next-range', item, true);
  const start = button('선택한 구간 이어서 학습', () => {
    const menu = $('next-range');
    const range = item.ranges.find(entry => entry.id === Number(menu.value) && !item.completed.has(entry.id));
    if (!range) { message('이어서 학습할 구간을 골라 주세요.', true); menu.focus(); return; }
    void send('start', start, { materialId: item.materialId }, range);
  });
  start.id = 'continue-range';
  return block('같은 PDF의 다른 구간', node('p', 'PDF를 다시 올리지 않아도 돼요. 다른 구간은 새 목표와 질문으로 시작해요.', 'subtle'), picker, start);
}
function render(next) {
  listenPlayer?.destroy();
  listenPlayer = undefined;
  step = next;
  const title = node('h2', ['수업 따라잡기 시작', '핵심 설명', '첫 확인 문제', '새 사례로 재확인', '학습 결과'][step - 1]);
  title.id = 'stage-title';
  title.tabIndex = -1;
  stage.replaceChildren(node('p', `0${step} / 05`, 'eyebrow'), title);
  if (source === 'upload' && activeRange) {
    stage.append(node('p', `${selected.ranges.length === 1 ? '전체 학습' : `학습 구간 ${activeRange.id} / ${selected.ranges.length}`} · ${rangeLabel(activeRange)}`, 'scope-label'));
  }
  progress.forEach((item, i) => {
    if (i === step - 1) item.setAttribute('aria-current', 'step');
    else item.removeAttribute('aria-current');
    item.toggleAttribute('data-done', i < step - 1);
  });
  if (step === 1 && !lesson) {
    stage.replaceChildren(...startMarkup.map(child => child.cloneNode(true)));
    bindStart();
  } else if (step === 1) {
    title.textContent = '학습 목표와 작업계획';
    stage.append(block('오늘의 달성 기준', list(lesson.goals)), block('설명 순서', list(lesson.plan)), button('핵심 설명 보기', () => render(2)));
  } else if (step === 2) {
    stage.append(block('강의자료를 쉽게 풀었어요', ...lesson.explanation.map(item => evidence(item))));
    if (lesson.additions.length) stage.append(block('원문과 대조한 뒤 보완한 내용', ...lesson.additions.map(item => evidence(item, true))));
    listenPlayer = createListenPlayer([...lesson.explanation.map(item => item.text), ...lesson.additions.map(item => `추가 설명: ${item.text}`)]);
    stage.append(listenPlayer.root, actions(button('첫 확인 문제 풀기', () => render(3))));
  } else if (step === 3) {
    stage.append(block('첫 번째 사례', paragraph(lesson.question)), answerForm('answer'));
  } else if (step === 4) {
    if (first.feedback) stage.append(block(`첫 답변: ${labels[first.assessment]}`,
      ...(first.errorType ? [node('p', `오답 유형: ${first.errorType}`, 'subtle')] : []), evidence(first.feedback)));
    stage.append(block('새 사례 문제', paragraph(first.question)), answerForm('recheck'));
  } else {
    const compare = node('div', null, 'compare');
    const submission = (title, entry, turn, question) => block(title,
      node('p', labels[turn.assessment], 'subtle'), paragraph(`문제: ${question}`), paragraph(`답: ${entry.answer}`), paragraph(`이유: ${entry.reason}`));
    compare.append(submission('첫 답변', firstInput, first, lesson.question), submission('재답변', lastInput, last, first.question));
    const review = block('재확인 피드백', evidence(last.feedback));
    addSourcePage(review);
    stage.append(compare, review, block('두 답변에서 달라진 점', paragraph(last.comparison)));
    const remaining = remainingRanges();
    if (remaining) stage.append(remaining);
    const resetButton = button('새 학습 시작', reset, 'secondary');
    resetButton.id = 'reset-lesson';
    stage.append(resetButton);
  }
  $('stage-title').focus();
}

function reset() {
  clearPdf();
  sessionId = source = activeRange = undefined;
  lesson = first = last = firstInput = lastInput = request = undefined;
  message();
  render(1);
}

async function send(action, submit, input = {}, range = activeRange) {
  if (busy || !ready) return;
  if (!globalThis.crypto?.randomUUID) {
    message('보안이 적용된 미리보기에서 다시 열어 주세요.', true);
    return;
  }
  busy = true;
  submit.disabled = true;
  updateStart();
  const fields = [...(submit.form?.querySelectorAll('textarea') || [])];
  fields.forEach(field => { field.readOnly = true; });
  stage.setAttribute('aria-busy', 'true');
  notice.hidden = true;
  message(action === 'start' ? '팩트챗이 선택한 강의자료를 살펴보는 중…' : '팩트챗이 답과 이유를 살펴보는 중…');
  sessionId ||= crypto.randomUUID();
  const payload = { sessionId, action, source, ...input, ...(source === 'upload' && selected?.ranges.length > 1 ? { rangeId: range.id } : {}) };
  const signature = JSON.stringify(payload);
  if (request?.signature !== signature) request = { signature, id: crypto.randomUUID() };
  try {
    const res = await fetch('/api/tutor', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...payload, requestId: request.id }) });
    const jsonType = res.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'application/json';
    if (!jsonType) void res.body?.cancel().catch(() => {});
    const body = jsonType ? await res.json().catch(() => null) : null;
    if (!body || (res.ok ? !body.data : typeof body.code !== 'string' || typeof body.message !== 'string')) {
      const error = res.ok ? '학습 응답 형식을 읽지 못했어요.' : `학습 서비스에서 정상 응답을 받지 못했어요(${res.status}).`;
      message(`${error} 같은 입력으로 다시 시도하면 앞선 요청을 확인해요.`, true);
      return;
    }
    if (body.code !== 'pending') request = undefined;
    if (!res.ok) {
      if (body.code === 'pdf_expired') reset();
      message(body.message || '요청을 완료하지 못했어요. 다시 시도해 주세요.', true);
      if (body.code === 'expired' || body.code === 'attempts') feedback.append(' ', button('새 학습 시작', reset, 'quiet'));
      if (body.code === 'not_configured') { await checkStatus(); message(body.message, true); }
      return;
    }
    message();
    if (action === 'start') {
      activeRange = source === 'upload' ? range : undefined;
      closeSourcePage?.();
      first = last = firstInput = lastInput = undefined;
      lesson = body.data;
      render(1);
    }
    if (action === 'answer') { first = body.data; firstInput = input; render(4); }
    if (action === 'recheck') { last = body.data; lastInput = input; if (activeRange) selected.completed.add(activeRange.id); render(5); }
  } catch {
    message('응답을 받지 못했어요. 같은 입력으로 다시 제출하면 앞선 요청을 확인해요.', true);
  } finally {
    busy = false;
    submit.disabled = !ready;
    updateStart();
    fields.forEach(field => { field.readOnly = false; });
    stage.removeAttribute('aria-busy');
  }
}
window.addEventListener('beforeunload', event => {
  if (lesson || busy || $('pdf-file')?.files.length || stage.querySelector('textarea')?.value) { event.preventDefault(); event.returnValue = ''; }
});
window.addEventListener('pageshow', () => { if ($('pdf-file')) handleSelection(); });
bindStart();
$('check').addEventListener('click', checkStatus);
void checkStatus();
