import { progressStore, stats, pageGroups } from './study-progress.js';
import { openSourcePage } from './source-page.js';
import { PDF_BYTES, CHUNK_BYTES } from './pdf-limits.js';
import { createListenPlayer } from './listen-player.js';

const $ = id => document.getElementById(id);
const stage = $('stage'), status = $('connection'), notice = $('notice'), feedback = $('feedback');
const progress = [...$('progress').querySelectorAll('button')];
// Keep drafts and clarification history only for the current question pair.
const roundViews = new Map();
function roundView(key, create) {
  if (!roundViews.has(key)) roundViews.set(key, create());
  return roundViews.get(key);
}
function updateSteps() {
  const available = last ? 5 : first ? 4 : lesson ? 3 : 1;
  progress.forEach((item, i) => {
    const n = i + 1;
    item.disabled = busy || n === step || n > available || (step === 5 && !lesson);
    if (n === step) item.setAttribute('aria-current', 'step');
    else item.removeAttribute('aria-current');
    item.toggleAttribute('data-done', n !== step && (n < step || (n < 3 && roundViews.has('questions')) || (n === 3 && !!first) || (n === 4 && !!last)));
  });
}
progress.forEach((item, i) => item.addEventListener('click', () => {
  if (item.disabled || busy) return;
  if ($('difficulty')) difficulty = $('difficulty').value;
  message();
  render(i + 1);
  $('stage-title').scrollIntoView({ block: 'start' });
}));
const startMarkup = [...stage.childNodes].map(child => child.cloneNode(true));
const labels = { understood: '이해했어요', review: '복습이 필요해요', unclear: '이해 여부 확인 필요' };
const journals = new Map();
let mode, journal, difficulty = 'auto';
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
  updateSteps();
  if ($('next-range')) $('next-range').disabled = busy;
  if ($('continue-range')) $('continue-range').disabled = busy || !ready;
  if ($('reset-lesson')) $('reset-lesson').disabled = busy;
  if (!$('start')) return;
  $('difficulty').disabled = busy || !!startIntent;
  $('study-mode').disabled = busy || !!startIntent;
  const uploading = selected?.state === 'uploading';
  $('start').disabled = !ready || busy || !!startIntent;
  $('start').textContent = busy ? '학습 시작 중…' : startIntent ? 'PDF 확인 후 시작하는 중…' : uploading ? '업로드 후 학습 시작' : '올린 PDF로 학습 시작';
  $('start-sample').disabled = !ready || busy || uploading || !!startIntent;
  $('pdf-file').disabled = busy;
  $('local-ocr').disabled = busy;
  $('pdf-clear').disabled = busy;
  $('pdf-clear').hidden = !$('pdf-file').files.length;
  if ($('resume-progress')) $('resume-progress').disabled = busy || !ready || !!startIntent;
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
    const visited = journals.has(range.id);
    const suffix = finished ? ' (학습 완료)' : visited ? ' (이어서 복습)' : '';
    const option = node('option', `구간 ${range.id} · ${rangeLabel(range)}${suffix}`);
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
  clearInterval(old?.timer);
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
  selected = { file, ocr: $('local-ocr').checked, state: 'selected' };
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
      if (item.ocr) {
        item.timer = setInterval(async () => {
          try {
            const response = await fetch('/api/pdf/progress', { method: 'POST', headers: { 'X-Lesson-Session': item.sessionId } });
            const { done, total } = await response.json();
            if (selected !== item || item.xhr !== xhr || item.state !== 'uploading' || !total) return;
            meter.max = total;
            meter.value = done;
            uploadStatus('uploading', '로컬 OCR · ' + done + '/' + total + '쪽 처리 중…');
          } catch { /* Progress is optional. */ }
        }, 1000);
      }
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
      xhr.timeout = item.ocr ? 620_000 : 45_000;
      if (item.ocr) xhr.setRequestHeader('X-Local-OCR', '1');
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
      clearInterval(item.timer);
      const { pageCount, materialId, fileName, ranges } = result || {};
      if (!Number.isInteger(pageCount) || pageCount < 1 || !materialId || typeof fileName !== 'string' || !Array.isArray(ranges) || !ranges.length)
        throw new Error('업로드 완료를 확인하지 못했어요. 다시 시도해 주세요.');
      Object.assign(item, { emptyPages: result.emptyPages ?? [], materialId, pageCount, ranges, completed: new Set(), state: 'uploading' });
      if (result.sparse?.length) {
        const info = node('details', null, 'ocr-info');
        info.append(node('summary', item.ocr ? 'OCR 처리 ' + result.sparse.length + '쪽 · 추가 인식 ' + result.recognized.length + '쪽' :
          '글자가 적은 쪽 ' + result.sparse.length + '개 · 이미지가 있다면 OCR을 켜세요'),
          paragraph('80자 미만인 쪽 · ' + result.sparse.join(', ')));
        if (item.ocr) info.append(paragraph('인식된 쪽 · ' + (result.recognized.join(', ') || '없음') + ' / 코드와 숫자는 원본에서 확인하세요.'));
        $('pdf-ranges').append(info);
      }
      if (ranges.length > 1) $('pdf-ranges').append(node('p', `한 번에 최대 30,000자씩, ${ranges.length}개 구간으로 나눴어요. 원하는 쪽부터 학습할 수 있어요.`, 'subtle'), rangePicker('initial-range', item));
      try {
        item.store = await progressStore(file, ranges, item.ocr);
        item.saved = await item.store.read();
      } catch { item.storageError = true; }
      if (selected !== item) return false;
      item.state = 'done';
      if (item.saved) showSaved(item);
      updateStart();
      if (item.storageError) $('pdf-ranges').append(paragraph('저장된 진도를 읽지 못했어요. 새 학습은 가능해요.'));
      uploadStatus('done', `${fileName} · ${pageCount}쪽 · 업로드 완료`);
      return true;
    } catch (error) {
      clearInterval(item.timer);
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
async function startUploadedLesson(resuming = false) {
  if (!ready || busy || startIntent) return;
  const item = readSelection();
  if (!item) return uploadStatus('error', '학습할 PDF 파일을 먼저 골라 주세요.');
  const intent = startIntent = { item };
  updateStart();
  try {
    if (!await uploadPdf(item) || startIntent !== intent || selected !== item || $('pdf-file')?.files[0] !== item.file) return;
    if (resuming && item.saved) {
      source = 'upload';
      sessionId = item.sessionId;
      $('study-mode').value = item.saved.mode;
      const entry = item.saved.entries.find(e => e.index === item.nextRange);
      const range = item.ranges[item.nextRange - 1];
      if (item.finished) {
        mode = item.saved.mode;
        difficulty = $('difficulty').value;
        restore(item.saved);
        activeRange = range;
        journal = journals.get(range.id);
        message();
        render(5);
        return;
      }
      if (!entry) {
        await send('start', { materialId: item.materialId }, range, item.saved);
        return;
      }
      await resumeRange(entry.topics, range, item.saved);
      return;
    }
    const chosen = item.ranges.length === 1 ? item.ranges[0] : item.ranges.find(range => range.id === Number($('initial-range').value));
    if (!chosen) {
      message('학습할 구간을 골라 주세요.', true);
      $('initial-range').disabled = false;
      $('initial-range').focus();
      return;
    }
    source = 'upload';
    sessionId = item.sessionId;
    await send('start', { materialId: item.materialId }, chosen);
  } finally {
    if (startIntent === intent) {
      startIntent = undefined;
      if ($('pdf-file') && $('pdf-file').files[0] !== item.file) handleSelection();
    }
    updateStart();
  }
}
function bindStart() {
  $('local-ocr').addEventListener('change', () => {
    clearPdf(false);
    handleSelection();
  });
  for (const event of ['input', 'change', 'cancel']) $('pdf-file').addEventListener(event, handleSelection);
  $('pdf-clear').addEventListener('click', () => { clearPdf(); $('pdf-file').focus(); });
  $('start').addEventListener('click', () => startUploadedLesson());
  $('start-sample').addEventListener('click', () => {
    if (source !== 'sample') {
      clearPdf();
      sessionId = request = undefined;
      source = 'sample';
    }
    void send('start');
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
function evidence(item, extra = false, historyLabel = '') {
  const wrap = node('div');
  const p = node('p', extra ? `추가: ${item.text}` : item.text, 'plain');
  if (item.ocrPage) p.append(node('span', 'OCR ' + item.ocrPage + '쪽 · 원본 확인 필요', 'ref ocr-label'));
  else p.append(node('span', item.page === null ? (extra ? '· 원문 쪽수 확인 필요' : '근거 확인 필요') : (extra ? `· 원문 ${item.page}쪽` : `(p.${item.page})`), 'ref'));
  wrap.append(p);
  if (item.quote) {
    const ref = node('details', null, 'excerpt');
    ref.append(node('summary', item.ocrPage ? 'OCR 인식 문구 · 오인식 가능' : historyLabel ? '원문과 대조한 근거 문구 · ' + item.page + '쪽' : '원문과 대조한 근거 문구'), node('blockquote', item.quote, 'plain'));
    if (historyLabel && item.page && selected?.state === 'done') {
      ref.append(sourceTrigger(item, historyLabel, '원문 ' + item.page + '쪽 열기'));
    }
    wrap.append(ref);
  }
  if (item.section) wrap.append(node('p', `근거 절: ${item.section}`, 'subtle'));
  if (item.fileName) wrap.append(node('p', `근거 파일: ${item.fileName}`, 'subtle'));
  return wrap;
}
function paragraph(text) { return node('p', text, 'plain'); }
function answerView(action, submitted, next) {
  if (!submitted) return roundView(action, () => answerForm(action));
  return block('제출한 답변', paragraph(submitted.answer), node('h4', '이유'), paragraph(submitted.reason),
    actions(button(next === 4 ? '재확인으로 이동' : '결과 보기', () => render(next))));
}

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
    void send(action, { answer: answer.value.trim(), reason: reason.value.trim() });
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
  summary.append(sourceTrigger(item, label, `다시 볼 원문 · ${item.page}쪽`));
  review.append(summary);
}
function sourceTrigger(item, label, title) {
  const pdf = selected;
  const trigger = button(title, () => {
    if (busy || selected !== pdf || pdf?.state !== 'done' || !trigger.isConnected) return;
    closeSourcePage = openSourcePage({ file: selected.file, item, label, trigger, onClose: () => { closeSourcePage = undefined; } });
  }, 'secondary');
  trigger.setAttribute('aria-haspopup', 'dialog');
  return trigger;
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
    const previous = journals.get(range.id);
    if (previous) {
      if (previous.restored) return void resumeRange(previous.topics, range);
      const target = previous.topics.findIndex(topic => topic.state !== 'understood');
      void send('practice', { topic: target }, range);
    } else {
      void send('start', { materialId: item.materialId }, range);
    }
  });
  start.id = 'continue-range';
  return block('같은 PDF의 다른 구간', node('p', 'PDF를 다시 올리지 않아도 돼요. 다른 구간은 새 목표와 질문으로 시작해요.', 'subtle'), picker, start);
}
function beginRound(data, range) {
  roundViews.clear();
  activeRange = range;
  closeSourcePage?.();
  first = last = firstInput = lastInput = undefined;
  lesson = data;
  const key = range?.id ?? 0;
  if (!journals.has(key)) {
    const topics = data.concepts.map(name => ({ name, state: 'new', rounds: [] }));
    journals.set(key, { topics, range, pages: [] });
  }
  journal = journals.get(key);
  journal.restored = false;
  trackPages(...data.explanation, ...data.additions);
  render(1);
}

function recordRound() {
  roundViews.delete('notebook');
  const topic = journal.topics[lesson.topic];
  topic.state = last.assessment;
  topic.missed ||= [first, last].some(turn => turn.assessment !== 'understood');
  topic.reviewPage = last.feedback?.page ?? (first.assessment === 'review' ? first.feedback?.page : null);
  trackPages(first.feedback, last.feedback);
  topic.rounds.push({
    question: lesson.question, firstInput, first,
    lastInput, last,
  });
  if (!activeRange) return;
  if (journal.topics.every(item => item.state === 'understood')) selected.completed.add(activeRange.id);
  else selected.completed.delete(activeRange.id);
}

function topicPanel(interactive, entry = journal) {
  const { topics } = entry;
  const mastered = topics.filter(item => item.state === 'understood').length;
  const panel = block((entry.range && selected.ranges.length > 1 ? '구간 ' + entry.range.id + ' · ' : '') +
    `개념별 진도 · ${mastered}/${topics.length} 이해 확인`);
  const bar = node('progress');
  bar.max = topics.length;
  bar.value = mastered;
  bar.setAttribute('aria-label', '이해한 개념');
  panel.append(bar);
  if (interactive && entry === journal) {
    const chooser = startMarkup.find(el => el.querySelector?.('#difficulty')).querySelector('#difficulty').closest('.field').cloneNode(true);
    chooser.querySelector('label').textContent = '다음 학습의 첫 문제 난이도';
    chooser.querySelector('select').value = difficulty;
    panel.append(chooser);
  }
  const states = { understood: '이해 확인', review: '복습 필요', unclear: '다시 확인', new: '미학습' };
  topics.forEach((item, index) => {
    const row = node('div', null, 'topic-row');
    const current = !interactive && !last && index === lesson.topic;
    const state = node('span', current ? '학습 중' : states[item.state], 'topic-state');
    state.dataset.state = item.state;
    row.append(node('strong', item.name), state);
    if (interactive) {
      const retry = item.state === 'review' || item.state === 'unclear';
      const start = button(retry ? '약점 보완' : item.state === 'new' ? '이 개념 학습' : '다시 풀기',
        () => entry.restored ? resumeRange(topics, entry.range, null, index) :
          send('practice', { topic: index }, entry.range), retry ? 'primary' : 'secondary');
      start.setAttribute('aria-label', `${item.name} · ${start.textContent}`);
      row.append(start);
    }
    panel.append(row);
  });
  return panel;
}

function trackPages(...items) {
  if (!activeRange) return;
  for (const item of items) {
    if (item?.ocrPage && item.quote) {
      journal.ocrPages ??= [];
      if (!journal.ocrPages.includes(item.ocrPage)) journal.ocrPages.push(item.ocrPage);
    }
    if (!item?.quote || !Number.isInteger(item.page)) continue;
    if (!journal.pages.includes(item.page)) journal.pages.push(item.page);
    const topic = journal.topics[lesson.topic];
    topic.pages ??= [];
    if (!topic.pages.includes(item.page)) topic.pages.push(item.page);
  }
}

function coverage() {
  const box = node('details', null, 'block coverage');
  box.id = 'coverage';
  const ocrCount = journal.ocrPages?.length ?? 0;
  const size = activeRange.end.page - activeRange.start.page + 1;
  box.append(node('summary', `강의 범위 · 현재 구간 ${journal.pages.length}/${size}쪽 근거 확인` + (ocrCount ? ' · OCR 인용 ' + ocrCount + '쪽' : '')),
    node('p', 'OCR 문구는 근거 확인 수에서 제외해요. 설명·질문·채점·추가 보완에서 원문과 일치한 인용을 집계해요. 인용이 없어도 내용이 설명됐을 수 있어요. 나뉜 쪽은 해당 부분만 확인해요.', 'subtle'));
  for (const range of selected.ranges) {
    const entry = journals.get(range.id);
    const group = node('section');
    const done = entry?.topics.filter(t => t.state === 'understood').length;
    group.append(node('h4', `구간 ${range.id} · ${rangeLabel(range)} · ${entry ? '개념 ' + done + '/' + entry.topics.length : '미시작'}`));
    const rows = node('div', null, 'page-groups');
    for (const { start, end, state } of pageGroups(range, entry, selected.emptyPages)) {
      const label = start === end ? start + '쪽' : start + '–' + end + '쪽';
      const chip = node('span', label + ' · ' + state);
      chip.dataset.state = state;
      if (!first && step === 2 && range.id === activeRange.id && state.endsWith('인용 없음')) {
        chip.append(button('보완 질문', () => {
          const field = $('ask-text');
          field.closest('details').open = true;
          field.value = `현재 구간의 ${label}에서 앞선 설명에 빠진 중요한 개념이나 예제가 있는지 확인해 줘. 있다면 한 가지를 원문 인용과 쪽수로 설명하고, 없다면 없다고 알려 줘.`;
          field.focus();
        }, 'quiet'));
      }
      rows.append(chip);
    }
    group.append(rows);
    for (const topic of entry?.topics ?? []) {
      if (topic.pages?.length) group.append(node('p', topic.name + ' · 근거 ' +
        [...topic.pages].sort((a, b) => a - b).map(n => n + '쪽').join(', '), 'subtle'));
    }
    box.append(group);
  }
  return box;
}

async function runBatches(range, pages) {
  stage.querySelector('.batch-status')?.remove();
  const meter = node('progress');
  meter.max = pages.length;
  meter.value = 0;
  const label = node('p');
  const box = node('div', null, 'batch-status');
  box.setAttribute('role', 'status');
  let stopped = false;
  const stop = button('다음 묶음부터 중지', () => {
    stopped = true;
    stop.disabled = true;
    stop.textContent = '현재 묶음 처리 후 중지';
  }, 'quiet');
  box.append(label, meter, stop);
  $('supplements').before(box);
  for (let offset = 0; offset < pages.length && !stopped; offset += 6) {
    label.textContent = '일괄 보완 · ' + offset + '/' + pages.length + '쪽 완료';
    const batch = pages.slice(offset, offset + 6);
    const ok = await send('supplement', { materialId: selected.materialId, pages: batch }, range, null, true);
    if (!ok) {
      label.textContent = '보완 중단 · ' + offset + '쪽 완료. 남은 쪽부터 다시 시작할 수 있어요.';
      stop.remove();
      return;
    }
    meter.value += batch.length;
  }
  stop.remove();
  label.textContent = (meter.value === pages.length ? '일괄 보완 완료' : '보완 중지') + ' · ' +
    meter.value + '/' + pages.length + '쪽 처리. 진도를 다시 저장해 주세요.';
}

function supplementPanel() {
  const panel = node('section', null, 'block supplements');
  panel.id = 'supplements';
  panel.tabIndex = -1;
  panel.append(node('h3', '아직 인용되지 않은 쪽 보완하기'),
    node('p', '시작한 구간에서 텍스트가 있는 쪽을 한 번에 최대 6쪽씩 검토해요. OCR 인용은 별도로 표시하고, 이해도 점수는 그대로 둬요.', 'subtle'));
  for (const entry of journals.values()) {
    const { range, pages, checked = [], supplements = [] } = entry;
    const pending = [], skipped = [];
    for (let n = range.start.page; n <= range.end.page; n++) {
      if (selected.emptyPages.includes(n) || pages.includes(n) || entry.ocrPages?.includes(n)) continue;
      (checked.includes(n) ? skipped : pending).push(n);
    }
    const group = node('section');
    group.id = 'gap-' + range.id;
    const prefix = selected.ranges.length > 1 ? '구간 ' + range.id + ' · ' : '';
    group.append(node('h4', prefix + '검토 대기 ' + pending.length + '쪽 · 보완 설명 ' + supplements.length + '개'));
    if (skipped.length) group.append(node('p', '검토 후 일치하는 새 인용이 없는 쪽 · ' + skipped.join(', '), 'subtle'));
    const batch = (pending.length ? pending : checked.filter(n => skipped.includes(n))).slice(0, 6);
    if (batch.length) {
      const run = button(prefix + (pending.length ? '보완 설명 받기' : '다시 검토하기'), () =>
        send('supplement', { materialId: selected.materialId, pages: batch }, range), 'secondary');
      group.append(node('p', '대상 쪽 · ' + batch.join(', ') + '  /  팩트챗 요청 1회', 'subtle'), run);
    }
    if (pending.length > 6) {
      group.append(button(prefix + '남은 ' + pending.length + '쪽 일괄 보완 · ' + Math.ceil(pending.length / 6) + '회',
        () => runBatches(range, pending)));
    }
    if (supplements.length) {
      const saved = node('details');
      saved.append(node('summary', '보완 설명과 원문 보기'));
      for (const item of supplements) saved.append(evidence(item, false, '보완 설명'));
      group.append(saved);
    }
    panel.append(group);
  }
  return panel;
}

function report() {
  const { total, mastered, review, pending, recovered, missed } = stats(journals);
  const untouched = activeRange ? selected.ranges.length - journals.size : 0;
  const panel = block('수업 복구 리포트');
  panel.classList.add('report');
  const metrics = node('div', null, 'metrics');
  for (const [label, value] of [['이해 확인', mastered + '/' + total], ['복습 필요', review.length], ['미학습', pending.length]]) {
    const cell = node('div');
    cell.append(node('strong', value), node('span', label));
    metrics.append(cell);
  }
  panel.append(metrics, node('p', `시작한 구간의 개념 기준이에요. 아직 시작하지 않은 구간은 ${untouched}개예요.`, 'subtle'));
  if (missed) panel.append(paragraph(`한 번이라도 틀리거나 확인이 필요했던 개념 ${missed}개 중 ${recovered}개를 다시 풀어 이해했어요.`));
  if (review.length) {
    panel.append(node('h4', '다음 수업 전 복습할 개념'));
    const targets = [];
    for (const { topics, range } of journals.values()) {
      for (const t of topics.filter(topic => review.includes(topic))) {
        const where = range && selected.ranges.length > 1 ? '구간 ' + range.id + ' · ' : '';
        targets.push(where + t.name + (t.reviewPage ? ' · 원문 ' + t.reviewPage + '쪽' : ''));
      }
    }
    panel.append(list(targets));
  } else if (pending.length) panel.append(paragraph(`다음은 ‘${pending[0].name}’ 개념을 확인해 보세요.`));
  else if (untouched) panel.append(paragraph('지금까지 푼 개념은 모두 이해했어요. 다른 구간을 이어서 시작하세요.'));
  else panel.append(paragraph('선정된 개념을 모두 새 사례에 적용했어요. 다음 수업 전에 강의자료의 예제도 직접 설명해 보세요.'));
  return panel;
}

function showSaved(item) {
  const { entries, active } = item.saved;
  const { total, mastered } = stats(entries);
  const unfinished = entries.find(e => e.topics.some(t => ['review', 'unclear'].includes(t.state)))
    ?? entries.find(e => e.topics.some(t => t.state === 'new'));
  item.nextRange = unfinished?.index ?? item.ranges.find(r => !entries.some(e => e.index === r.id))?.id ?? active;
  item.finished = entries.length === item.ranges.length && mastered === total;
  const box = node('div', null, 'saved');
  const resume = button('저장한 진도 이어하기', () => startUploadedLesson(true));
  resume.id = 'resume-progress';
  const remove = button('저장 진도 삭제', () => {
    try {
      item.store.remove();
      item.saved = undefined;
      box.replaceWith(paragraph('이 PDF의 진도와 학습 기록을 삭제했어요.'));
    } catch { message('브라우저 저장소에 접근할 수 없어요.', true); }
  }, 'quiet');
  box.append(node('strong', `저장한 진도 · ${mastered}/${total} 이해 확인`),
    paragraph(item.finished ? '학습을 완료했어요. 이어하기로 종합 리포트와 이전 답안을 바로 볼 수 있어요.' :
      `저장 당시 방식으로 구간 ${item.nextRange}에서 새 문제를 받아요. 아래 시작 버튼은 진도를 불러오지 않아요.`), actions(resume, remove));
  const history = entries.map(entry => ({ ...entry, range: item.ranges[entry.index - 1] }));
  if (hasRounds(history)) box.append(notebook(history));
  else box.append(node('p', '이전 버전에서 저장한 진도에는 상세 답안이 없어요.', 'subtle'));
  $('pdf-ranges').append(box);
}

function savePanel() {
  const note = node('p', '진도, 답안, 채점 결과와 원문·OCR 발췌를 이 브라우저에 암호화해 저장해요. 공용 기기에서는 저장에 주의하세요.', 'subtle');
  note.setAttribute('role', 'status');
  const overwrite = selected.saved && !selected.resumed;
  if (overwrite) note.append(' 새로 시작한 학습을 저장하면 기존 진도와 학습 기록이 교체돼요.');
  const save = button(overwrite ? '기존 기록을 현재 학습으로 교체' : '이 기기에 진도 저장', async () => {
    save.disabled = true;
    try {
      await selected.store.save(journals, mode, activeRange.id);
      note.textContent = '학습 기록과 진도를 저장했어요. 다음 학습 결과는 다시 저장해 주세요.';
    } catch { note.textContent = '진도를 저장하지 못했어요. 브라우저 저장 공간과 권한을 확인해 주세요.'; }
    finally { save.disabled = false; }
  }, 'secondary');
  return block('나중에 이어하기', note, actions(save));
}

function resumeRange(topics, range, saved = null, target) {
  let topic = target ?? topics.findIndex(t => t.state === 'review' || t.state === 'unclear');
  if (topic < 0) topic = Math.max(0, topics.findIndex(t => t.state === 'new'));
  return send('start', { materialId: selected.materialId, resume: topics.map(t => t.name), topic }, range, saved);
}

function restore(saved) {
  selected.resumed = true;
  for (const { index, topics, pages, ocrPages = [], checked = [], supplements = [] } of saved.entries) {
    const range = selected.ranges[index - 1];
    journals.set(index, { range, pages: [...pages], ocrPages: [...ocrPages], checked: [...checked], supplements: [...supplements],
      restored: true, topics: topics.map(t => ({ ...t, rounds: [...t.rounds] })) });
    if (topics.every(t => t.state === 'understood')) selected.completed.add(index);
  }
}

function hasRounds(entries) {
  return Array.from(entries).some(entry => entry.topics.some(topic => topic.rounds.length));
}

function notebook(entries = journals.values()) {
  const panel = node('details', null, 'block notes');
  const summary = node('summary');
  panel.append(summary);
  let count = 0, mistakes = 0;
  for (const { topics, range } of entries) {
    for (const topic of topics) {
      for (const round of topic.rounds) {
        count++;
        const entry = node('details');
        const title = [rangeLabel(range), topic.name, labels[round.last.assessment]].filter(Boolean);
        const heading = node('summary');
        heading.append(node('span', title.slice(0, -1).join(' · ')), node('span', title.at(-1), 'grade-tag'));
        heading.dataset.state = round.last.assessment;
        entry.append(heading);
        for (const [question, input, grade] of [
          [round.question, round.firstInput, round.first],
          [round.first.question, round.lastInput, round.last],
        ]) {
          if (grade.assessment !== 'understood') mistakes++;
          const attempt = node('div', null, grade.assessment === 'understood' ? 'attempt answered' : 'attempt');
          entry.append(attempt);
          attempt.append(node('p', (grade === round.first ? '첫 답변' : '재확인') + ' · ' +
            (grade.errorType || labels[grade.assessment]), 'subtle'), node('h4', question),
            node('p', `내 답 · ${input.answer}\n이유 · ${input.reason}`, 'plain response-copy'));
          if (grade.feedback) {
            attempt.append(evidence(grade.feedback, false, grade === round.first ? '첫 답변 분석' : '재확인 피드백'));
            if (grade.feedback.page && !grade.feedback.quote)
              attempt.append(node('p', '이전 기록에는 발췌 문구가 저장되지 않았어요.', 'subtle'));
          }
        }
        if (round.last.comparison) {
          const comparison = node('div', null, 'comparison-note');
          comparison.append(node('h4', '두 답변에서 달라진 점'), paragraph(round.last.comparison));
          entry.append(comparison);
        }
        panel.append(entry);
      }
    }
  }
  summary.textContent = `학습 기록 ${count}회 · 오답 및 확인 필요 ${mistakes}문항`;
  if (mistakes) {
    const onlyMistakes = node('input');
    onlyMistakes.type = 'checkbox';
    const label = node('label', null, 'mistake-filter');
    label.append(onlyMistakes, '틀리거나 확인이 필요한 문제만 보기');
    summary.after(label);
    onlyMistakes.addEventListener('change', () => {
      for (const entry of panel.querySelectorAll(':scope > details')) {
        entry.querySelectorAll('.answered, .comparison-note').forEach(item => { item.hidden = onlyMistakes.checked; });
        entry.hidden = !entry.querySelector('.attempt:not([hidden])');
      }
    });
  }
  return panel;
}

function questions() {
  const form = node('form', null, 'field');
  const input = node('textarea');
  const label = node('label', '설명에서 궁금한 점');
  label.htmlFor = input.id = 'ask-text';
  input.placeholder = '예를 들어 두 개념의 차이를 물어보세요.';
  input.rows = 2;
  input.required = true;
  input.maxLength = 1200;
  const presets = actions();
  for (const [title, prompt] of [
    ['더 쉽게', '지금 개념을 처음 배우는 사람에게 더 쉽게 설명해 줘.'],
    ['다른 예시', '같은 개념을 일상생활의 다른 예시로 설명해 줘.'],
    ['선수 개념', '이 내용을 이해하는 데 필요한 기초 개념을 설명해 줘.'],
  ]) presets.append(button(title, () => { input.value = prompt; input.focus(); }, 'secondary'));
  const submit = node('button', '질문하기', 'primary');
  submit.type = 'submit';
  form.append(label, input, presets, submit);
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (input.value.trim()) void send('ask', { answer: input.value.trim() });
  });
  const replies = node('div');
  replies.id = 'replies';
  replies.setAttribute('aria-live', 'polite');
  const box = node('details', null, 'block questions');
  box.append(node('summary', '설명에 대해 질문하기'), replies, form);
  return box;
}

function render(next) {
  listenPlayer?.destroy();
  listenPlayer = undefined;
  step = next;
  document.body.classList.toggle('studying', !!lesson || next === 5);
  stage.dataset.step = next;
  const title = node('h2', ['수업 따라잡기 시작', '핵심 설명', '첫 확인 문제', '새 사례로 재확인', '학습 결과'][step - 1]);
  title.id = 'stage-title';
  title.tabIndex = -1;
  stage.replaceChildren(node('p', `0${step} / 05`, 'eyebrow'), title);
  if (source === 'upload' && activeRange) {
    stage.append(node('p', `${selected.ranges.length === 1 ? '전체 학습' : `학습 구간 ${activeRange.id} / ${selected.ranges.length}`} · ${rangeLabel(activeRange)}`, 'scope-label'));
  }
  updateSteps();
  if (step === 1 && !lesson) {
    stage.replaceChildren(...startMarkup.map(child => child.cloneNode(true)));
    bindStart();
  } else if (step === 1) {
    title.textContent = '학습 목표와 작업계획';
    if (hasRounds(journals.values())) stage.append(roundView('notebook', notebook));
    if (activeRange) stage.append(coverage());
    stage.append(topicPanel(false), block('오늘의 달성 기준', list(lesson.goals)), block('설명 순서', list(lesson.plan)), button('핵심 설명 보기', () => render(2)));
  } else if (step === 2) {
    const explanation = block(journal.topics[lesson.topic].name);
    let previous;
    for (const item of lesson.explanation) {
      if (item.kind && item.kind !== previous) explanation.append(node('h4', item.kind, 'explain-kind'));
      explanation.append(evidence(item));
      previous = item.kind;
    }
    stage.append(explanation);
    if (lesson.audit) {
      const { status, pages, added } = lesson.audit;
      const summary = status === 'unavailable' ? '추가 검토를 마치지 못했어요. 강의 범위에서 보완 질문을 할 수 있어요.'
        : `인용이 없던 페이지 ${pages}개를 다시 검토해 ${added}건을 보완했어요.` +
          (status === 'unverified' ? ' 원문과 대조되지 않은 보완 설명은 제외했어요.' : '');
      stage.append(node('p', summary, 'subtle audit-note'));
    }
    if (lesson.additions.length) stage.append(block('추가 검토로 보완한 내용', ...lesson.additions.map(item => evidence(item, true))));
    listenPlayer = createListenPlayer([...lesson.explanation.map(item => item.text), ...lesson.additions.map(item => `추가 설명: ${item.text}`)]);
    if (mode === 'listen') stage.insertBefore(listenPlayer.root, stage.querySelector('.block'));
    else stage.append(listenPlayer.root);
    if (activeRange) stage.append(coverage());
    const discussion = roundView('questions', questions);
    if (first) {
      discussion.querySelector('form')?.remove();
      discussion.querySelector('summary').textContent = '이전 질문과 답변';
    }
    if (!first || discussion.querySelector('#replies')?.childElementCount) stage.append(discussion);
    stage.append(actions(button(first ? '첫 답변 보기' : '첫 확인 문제 풀기', () => render(3))));
  } else if (step === 3) {
    stage.append(node('p', lesson.level === 'advanced' ? '심화 · 여러 조건 비교' : '기본 · 핵심 조건 적용', 'scope-label'));
    stage.append(block('첫 번째 사례', paragraph(lesson.question)), answerView('answer', firstInput, 4));
  } else if (step === 4) {
    if (first.feedback) stage.append(block(`첫 답변: ${labels[first.assessment]}`,
      ...(first.errorType ? [node('p', `오답 유형: ${first.errorType}`, 'subtle')] : []), evidence(first.feedback)));
    if (first.assessment === 'understood') stage.append(paragraph('첫 답과 이유가 맞았어요. 새 사례에도 적용해 보세요.'));
    stage.append(node('p', first.level === 'advanced' ? '심화 · 조건을 하나 더 적용해요' : '기본 · 헷갈린 원리를 다시 확인해요', 'scope-label'));
    stage.append(block('새 사례 문제', paragraph(first.question)), answerView('recheck', lastInput, 5));
  } else {
    const complete = activeRange && selected.completed.size === selected.ranges.length;
    if (complete) {
      title.textContent = '학습 완료 · 종합 리포트';
      stage.append(report());
    }
    if (last) {
      const compare = node('div', null, 'compare');
      const submission = (title, entry, turn, question) => block(title,
        node('p', labels[turn.assessment], 'subtle'), paragraph(`문제: ${question}`), paragraph(`답: ${entry.answer}`), paragraph(`이유: ${entry.reason}`));
      compare.append(submission('첫 답변', firstInput, first, lesson.question), submission('재답변', lastInput, last, first.question));
      const review = block('재확인 피드백', evidence(last.feedback));
      addSourcePage(review);
      stage.append(compare, review, block('두 답변에서 달라진 점', paragraph(last.comparison)));
    }
    if (!complete) stage.append(report());
    if (activeRange) stage.append(coverage(), supplementPanel(), savePanel());
    if (hasRounds(journals.values())) stage.append(roundView('notebook', notebook));
    stage.append(topicPanel(true));
    if (complete) for (const entry of journals.values()) {
      if (entry !== journal) stage.append(topicPanel(true, entry));
    }
    const remaining = remainingRanges();
    if (remaining) stage.append(remaining);
    const resetButton = button('새 학습 시작', reset, 'secondary');
    resetButton.id = 'reset-lesson';
    stage.append(resetButton);
  }
  $('stage-title').focus();
}

function reset() {
  roundViews.clear();
  journals.clear();
  journal = mode = undefined;
  clearPdf();
  sessionId = source = activeRange = undefined;
  lesson = first = last = firstInput = lastInput = request = undefined;
  message();
  render(1);
}

async function tutorRequest(payload, requestId) {
  const headers = { 'content-type': 'application/json', Prefer: 'respond-async' };
  const lookup = JSON.stringify({ sessionId: payload.sessionId, rangeId: payload.rangeId, requestId });
  const deadline = performance.now() + 55000;
  let polling = false;
  let lostResponse;
  let retried = false;
  while (performance.now() < deadline) {
    if (polling) await new Promise(resolve => setTimeout(resolve, 800));
    let response;
    try {
      response = await fetch(polling ? '/api/tutor/result' : '/api/tutor', {
        method: 'POST', headers, signal: AbortSignal.timeout(8000),
        body: polling ? lookup : JSON.stringify({ ...payload, requestId }),
      });
      const jsonType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'application/json';
      const body = jsonType ? await response.json() : null;
      if (response.status === 404 && polling) {
        if (retried) return lostResponse ?? { res: response, body };
        // The proxy failed before the app accepted the submission. Keep its idempotency key.
        retried = true;
        polling = false;
        continue;
      }
      if (response.status === 409 && body?.code === 'pending' && !polling) {
        polling = true;
        continue;
      }
      if (body && response.status !== 202) return { res: response, body };
      if (!body) {
        if (![502, 503, 504].includes(response.status)) return { res: response, body };
        lostResponse = { res: response, body: null };
      }
    } catch {
      // A dropped connection can still leave a completed turn on the server.
    }
    polling = true;
    message('팩트챗 응답을 기다리고 있어요. 같은 요청의 처리 결과를 확인 중입니다.');
  }
  throw new Error('response timeout');
}

async function send(action, input = {}, range = activeRange, saved = null, batching = false) {
  if (busy || !ready) return;
  if (!globalThis.crypto?.randomUUID) {
    message('보안이 적용된 미리보기에서 다시 열어 주세요.', true);
    return;
  }
  if ($('study-mode')) mode = $('study-mode').value;
  if ($('difficulty')) difficulty = $('difficulty').value;
  if (!batching) stage.querySelector('.batch-status')?.remove();
  busy = true;
  const locked = [...stage.querySelectorAll('button:enabled, select:enabled')].filter(el => !el.closest('.listen-player, .batch-status'));
  for (const control of locked) control.disabled = true;
  updateStart();
  const fields = [...stage.querySelectorAll('textarea')];
  fields.forEach(field => { field.readOnly = true; });
  stage.setAttribute('aria-busy', 'true');
  notice.hidden = true;
  message(action === 'supplement' ? '팩트챗이 선택한 쪽에서 보완할 내용을 찾고 있어요…' :
    action === 'ask' ? '강의자료에서 답을 찾는 중…' :
    action === 'start' || action === 'practice' ? '팩트챗이 설명과 예제를 만들고 빠진 내용을 검토하는 중…' : '팩트챗이 답과 이유를 살펴보는 중…');
  sessionId ||= crypto.randomUUID();
  const payload = { sessionId, action, source, mode, difficulty, ...input, ...(source === 'upload' && selected?.ranges.length > 1 ? { rangeId: range.id } : {}) };
  if (range && (input.resume || action === 'practice')) {
    const entry = saved?.entries.find(e => e.index === range.id) ?? journals.get(range.id);
    payload.pages = entry?.pages ?? [];
    if (input.resume) payload.recentQuestions = entry.topics.flatMap(t => t.rounds.flatMap(r => [r.question, r.first.question]))
      .slice(-6).map(q => q.slice(0, 350));
  }
  const signature = JSON.stringify(payload);
  if (request?.signature !== signature) request = { signature, id: crypto.randomUUID() };
  try {
    const { res, body } = await tutorRequest(payload, request.id);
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
    if (input.resume && (body.data.topic !== input.topic || JSON.stringify(body.data.concepts) !== JSON.stringify(input.resume))) {
      reset();
      message('저장한 개념과 서버 응답이 달라요. 최신 서버에서 같은 PDF를 다시 선택해 주세요.', true);
      return;
    }
    if (saved) restore(saved);
    if (action === 'supplement') {
      const entry = journals.get(range.id);
      const { checked, additions } = body.data;
      entry.checked = [...(entry.checked ?? []).filter(n => !checked.includes(n)), ...checked];
      entry.supplements = [...additions, ...(entry.supplements ?? [])];
      entry.pages = [...new Set([...entry.pages, ...additions.map(item => item.page).filter(Boolean)])];
      entry.ocrPages = [...new Set([...(entry.ocrPages ?? []), ...additions.map(item => item.ocrPage).filter(Boolean)])];
      const panel = supplementPanel();
      const group = panel.querySelector('#gap-' + range.id);
      const result = node('p', checked.length + '쪽 검토 완료 · 새 설명 ' + additions.length + '개. 변경한 진도를 다시 저장해 주세요.', 'supplement-result');
      result.tabIndex = -1;
      group.prepend(result);
      if (additions.length) group.querySelector('details').open = true;
      $('supplements').replaceWith(panel);
      const next = coverage();
      next.open = $('coverage').open;
      $('coverage').replaceWith(next);
      if (!batching) result.focus();
      return true;
    }
    if (action === 'start' || action === 'practice') beginRound(body.data, range);
    if (action === 'ask') {
      trackPages(body.data);
      if (activeRange) {
        const old = $('coverage');
        const next = coverage();
        next.open = old.open;
        old.replaceWith(next);
      }
      $('replies').append(block(input.answer, evidence(body.data)));
      $('ask-text').value = '';
      $('replies').lastElementChild.scrollIntoView({ block: 'nearest' });
    }
    if (action === 'answer') { first = body.data; firstInput = input; render(4); }
    if (action === 'recheck') { last = body.data; lastInput = input; recordRound(); render(5); }
  } catch {
    message('응답을 받지 못했어요. 같은 입력으로 다시 제출하면 앞선 요청을 확인해요.', true);
  } finally {
    busy = false;
    for (const control of locked) control.disabled = false;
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
