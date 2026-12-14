import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { createApp } from '../server/app.js';
import { astronomyPdf, eclipse, longAstronomyPdf, makePdf, markedAstronomyPdf, paddingPdf, phases } from './pdf-fixture.js';

const require = createRequire(import.meta.url);
let playwright;
try { playwright = require('playwright'); }
catch { playwright = require('/usr/local/lib/node_modules/playwright'); }
const { chromium } = playwright;
const fixtureName = '2026_Mobile 실습 과제유형 (1).pdf';
const file = (name = fixtureName, buffer = astronomyPdf()) => ({ name, mimeType: 'application/pdf', buffer });
const upstreamCalls = [], auditCalls = [];
const mock = createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const payload = JSON.parse(raw);
  if (payload.messages[0].content.startsWith('강의 범위 보완')) {
    const additions = [{ text: '새로 확인한 궤도 설명', page: 4, quote: 'Orbital motion' }];
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      choices: [{ message: { content: JSON.stringify({ additions }) } }],
    }));
    return;
  }
  if (payload.messages[0].content.startsWith('강의 누락 검토')) {
    auditCalls.push(payload);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      choices: [{ message: { content: JSON.stringify({ additions: [] }) } }],
    }));
    return;
  }
  upstreamCalls.push(payload);
  const mode = payload.messages.length;
  const verified = !payload.messages.at(-1).content.includes('미검증');
  const isFinalRange = payload.messages[0].content.includes('"page":100');
  const repeat = payload.messages[0].content.includes('"recentQuestions":["');
  const question = payload.messages.at(-1).content.includes('학생 질문(JSON)');
  const content = JSON.stringify(question ? { text: '달의 위상을 쉽게 설명해요.', page: 2, quote: phases }
    : mode === 5 && payload.messages.at(-1).content.includes('정답확인')
      ? { assessment: 'understood', feedback: { text: '조건을 올바르게 설명했어요.', page: 3, quote: eclipse }, comparison: '이해했어요.' }
    : mode === 1 ? { available: true, concepts: ['달의 위상', '일식'], goals: ['달의 위상을 설명할 수 있다.'], plan: ['천문학 개념을 읽는다.'],
    explanation: [{ text: '달의 밝은 부분이 보이는 모양이 달라져요. 지구에서 달을 관찰해요. PDF의 그림을 보세요.', page: 2, quote: phases }], additions: [], question: '달의 위상은 왜 바뀌나요?', alternative: payload.messages[0].content.includes('태양을 가리는 천체') ? '궤도 기울기가 일식 발생 빈도에 미치는 영향을 서술하세요.' : '태양을 가리는 천체의 위치를 설명하세요.' } :
    mode === 3 ? { assessment: 'review', errorType: '개념 혼동', feedback: { text: '위상의 원인을 다시 생각해 보세요.', page: 2,
      quote: verified ? phases : 'Not on page two' }, question: repeat ? '관찰자의 위치에 따라 어떤 차이가 생기나요?' : '언제 일식이 일어날까요?' } :
    { assessment: 'review', feedback: { text: '일식의 정렬 조건을 다시 확인해 보세요.', page: isFinalRange ? 100 : 3,
      quote: verified ? eclipse : 'Not on page three' }, comparison: '두 답변 모두 복습이 필요해요.' });
  res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content } }] }));
});
async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}
const mockOrigin = await listen(mock);
const servers = [mock];
async function freshApp() {
  const server = createServer(createApp({ allowHttp: true, env: {
    FACTCHAT_BASE_URL: mockOrigin, FACTCHAT_CHATBOT_ID: 'fixture', FACTCHAT_API_KEY: 'test-fixture-not-a-real-credential',
  } }));
  servers.push(server);
  return listen(server);
}
let origin = await freshApp();
let browser;
try {
  browser = await chromium.launch({ args: ['--no-sandbox'] });
  async function scenario(name, run) {
    const page = await browser.newPage({ viewport: { width: 1024, height: 768 }, hasTouch: true });
    const uploads = [], starts = [], errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', req => {
      if (req.url() === `${origin}/api/pdf`) uploads.push(req);
      if (req.url() === `${origin}/api/tutor`) starts.push(req.postDataJSON());
    });
    try {
      await page.goto(origin);
      await page.getByText('연결 설정 있음', { exact: true }).waitFor();
      await run(page, uploads, starts);
      assert.deepEqual(errors, []);
      console.log(`✓ ${name}`);
    } finally { await page.close(); }
  }
  const input = page => page.getByLabel('강의 PDF 올리기');
  const start = page => page.locator('#start');
  const done = (page, name = fixtureName, count = 3) => page.getByText(`${name} · ${count}쪽 · 업로드 완료`, { exact: true }).waitFor();
  const goal = page => page.getByText('달의 위상을 설명할 수 있다.', { exact: true }).waitFor();
  const pathEnds = suffix => res => new URL(res.url()).pathname === suffix;
  const countBefore = caseFn => async (...args) => { const before = upstreamCalls.length; await caseFn(...args, before); };
  async function withoutEvents(page, fixture) {
    await page.evaluate(({ bytes, name }) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([Uint8Array.from(bytes)], name, { type: 'application/pdf' }));
      document.querySelector('#pdf-file').files = transfer.files;
    }, { bytes: [...fixture.buffer], name: fixture.name });
  }

  async function openExplanation(page) {
    await page.getByRole('button', { name: '예시 자료로 시작' }).click();
    await goal(page);
    await page.getByRole('button', { name: '핵심 설명 보기' }).click();
    return page.locator('.listen-player');
  }

  await scenario('simulated Web Speech: voiceschanged, natural/local ordering, controls, persistence and cleanup', async page => {
    await page.addInitScript(() => {
      const speech = new EventTarget();
      const log = [];
      let voiceList = [], active;
      Object.assign(speech, {
        paused: false, getVoices: () => voiceList,
        speak(u) { if (active) throw new Error('overlap'); active = u; log.push([u.text, u.voice.name, u.rate, u.volume]); u.onstart(); },
        pause() { this.paused = true; }, resume() { this.paused = false; },
        cancel() { const old = active; active = undefined; queueMicrotask(() => old?.onerror()); },
      });
      Object.defineProperty(window, 'speechSynthesis', { value: speech });
      Object.defineProperty(window, 'SpeechSynthesisUtterance', { value: class { constructor(text) { this.text = text; } } });
      window.listenTest = {
        log, isActive: () => !!active, error() { active?.onerror(); },
        update() {
          voiceList = [
            { voiceURI: 'a', name: '기본 한국어', lang: 'ko-KR', localService: true, default: true },
            { voiceURI: 'b', name: '한국어 Natural', lang: 'ko-KR', localService: true },
            { voiceURI: 'c', name: '외부 Neural', lang: 'ko-KR', localService: false },
            { voiceURI: 'd', name: 'English', lang: 'en-US', localService: true },
          ];
          speech.dispatchEvent(new Event('voiceschanged'));
        },
      };
    });
    await page.reload();
    const p = await openExplanation(page);
    const play = name => p.getByRole('button', { name, exact: true });
    assert(await play('재생').isDisabled());
    await page.evaluate(() => window.listenTest.update());
    const voice = p.getByLabel('목소리');
    assert.deepEqual(await voice.locator('option').allTextContents(), ['한국어 Natural', '기본 한국어']);
    await play('재생').click();
    await play('일시정지').click();
    assert(await page.evaluate(() => speechSynthesis.paused));
    await play('이어듣기').click();
    assert.equal(await page.evaluate(() => window.listenTest.log.length), 1);
    await play('다음 문장').click();
    assert.match(await p.locator('.listen-transcript').textContent(), /지구/);
    await p.getByRole('slider', { name: '재생 위치' }).press('End');
    await p.getByLabel('낭독 스타일').selectOption('calm');
    await p.getByLabel('배속').selectOption('1.25');
    await p.getByRole('slider', { name: /^음량/ }).press('Home');
    await voice.selectOption('a|ko-KR|기본 한국어');
    const last = await page.evaluate(() => window.listenTest.log.at(-1));
    assert.deepEqual(last, ['피디에프의 그림을 보세요.', '기본 한국어', .87 * 1.25, 0]);
    await play('처음으로').click();
    await page.evaluate(() => window.listenTest.error());
    assert(await p.getByText(/기기 음성을 재생하지 못했어요/).isVisible());
    await play('목소리 미리듣기').click();
    await play('미리듣기 중지').click();
    assert.equal(await page.evaluate(() => window.listenTest.isActive()), false);
    await play('재생').evaluate(el => { el.click(); el.click(); el.click(); });
    await page.getByRole('button', { name: '첫 확인 문제 풀기' }).click();
    assert.equal(await page.evaluate(() => window.listenTest.isActive()), false);
    assert.equal(await p.count(), 0);
    await page.reload();
    const restored = await openExplanation(page);
    await page.evaluate(() => window.listenTest.update());
    assert.equal(await restored.getByLabel('목소리').inputValue(), 'a|ko-KR|기본 한국어');
    assert.equal(await restored.getByLabel('낭독 스타일').inputValue(), 'calm');
    assert.equal(await restored.getByLabel('배속').inputValue(), '1.25');
    assert.equal(await restored.getByRole('slider', { name: /^음량/ }).inputValue(), '0');
  });

  await scenario('simulated local preparation: consent gate, cancellation, stale messages and failure', async page => {
    await page.addInitScript(() => {
      window.testWorkers = [];
      window.Worker = class {
        constructor() { window.testWorkers.push(this); }
        postMessage(message) { this.message = message; }
        terminate() { this.stopped = true; }
        reply(data) { this.onmessage({ data: { id: this.message.id, ...data } }); }
      };
    });
    await page.reload();
    const p = await openExplanation(page);
    await p.locator('summary').click();
    const download = p.getByRole('button', { name: /다운로드/ });
    assert(await download.isDisabled());
    await p.getByRole('checkbox').check();
    assert.equal(await page.evaluate(() => window.testWorkers.length), 0);
    await download.evaluate(el => { el.click(); el.click(); });
    assert.equal(await page.evaluate(() => window.testWorkers.length), 1);
    await p.getByRole('button', { name: '준비 취소' }).click();
    await page.evaluate(() => window.testWorkers[0].reply({ kind: 'ready' }));
    assert.match(await p.getByRole('status').textContent(), /준비를 취소했어요/);
    assert.equal(await page.evaluate(() => window.testWorkers[0].stopped), true);
    await download.click();
    await page.evaluate(() => window.testWorkers[1].reply({ kind: 'failure', reason: 'hash' }));
    assert.match(await p.getByRole('status').textContent(), /다운로드를 완료하거나 검증하지 못했어요/);
  });

  await scenario('actual DOM File with neither selection event nor material state recovers on Start only once', countBefore(async (page, uploads, starts, before) => {
    await withoutEvents(page, file());
    assert.deepEqual(await input(page).evaluate(el => [el.files[0] instanceof File, el.files[0].name]), [true, fixtureName]);
    assert.equal(await page.locator('#pdf-status').getAttribute('data-state'), null);
    assert.equal(uploads.length, 0);
    assert.equal(starts.length, 0);
    const result = page.waitForResponse(pathEnds('/api/pdf'));
    await start(page).evaluate(el => { el.click(); el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    const response = await result;
    assert.equal(response.status(), 201);
    const { materialId, fileName } = await response.json();
    assert.equal(fileName, fixtureName);
    await goal(page);
    assert.equal(uploads.length, 1);
    assert.equal(starts.length, 1);
    assert.equal(starts[0].source, 'upload');
    assert.equal(starts[0].sessionId, uploads[0].headers()['x-lesson-session']);
    assert.equal(starts[0].materialId, materialId);
    assert.equal(upstreamCalls.length, before + 1);
  }));

  await scenario('input/change share one upload, and a fast start waits for completion', countBefore(async (page, uploads, starts, before) => {
    let release;
    const hold = new Promise(resolve => { release = resolve; });
    await page.route('**/api/pdf', async route => { await hold; await route.continue(); });
    try {
      await withoutEvents(page, file());
      await input(page).dispatchEvent('input');
      await input(page).dispatchEvent('change');
      assert.equal(await page.locator('#pdf-status').getAttribute('data-state'), 'uploading');
      await start(page).evaluate(el => { el.click(); el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
      assert.equal(starts.length, 0);
      assert.equal(upstreamCalls.length, before);
      release();
      await goal(page);
      assert.equal(uploads.length, 1);
      assert.equal(starts.length, 1);
    } finally { release(); }
  }));

  await scenario('scan response remains the visible error and never starts a lesson', async (page, uploads, starts) => {
    await withoutEvents(page, file('스캔 실습 (1).pdf', makePdf(['image'])));
    const result = page.waitForResponse(pathEnds('/api/pdf'));
    await start(page).click();
    assert.equal((await (await result).json()).code, 'pdf_scan');
    await page.getByText(/스캔본 또는 이미지 위주의 PDF라 글자를 읽을 수 없어요/).waitFor();
    assert.equal(uploads.length, 1);
    assert.equal(starts.length, 0);
    assert.equal(await page.locator('#feedback').textContent(), '');
  });

  await scenario('a failed upload can retry the same File from Start without reselecting', async (page, uploads, starts) => {
    await page.route('**/api/pdf', route => route.fulfill({ status: 503, json: { message: '잠시 후 다시 시도해 주세요.' } }), { times: 1 });
    await input(page).setInputFiles(file());
    await page.getByText(/잠시 후 다시 시도해 주세요/).waitFor();
    await start(page).click();
    await goal(page);
    assert.equal(uploads.length, 2);
    assert.equal(starts.length, 1);
    assert.equal(starts[0].sessionId, uploads[1].headers()['x-lesson-session']);
  });

  await scenario('replacement cancels queued start; dialog cancel preserves file and explicit cancel allows same-name reselection', async (page, uploads, starts) => {
    let release;
    const hold = new Promise(resolve => { release = resolve; });
    await page.route('**/api/pdf', async route => {
      if (decodeURIComponent(route.request().headers()['x-pdf-name']) === fixtureName) await hold;
      await route.continue().catch(() => {});
    });
    try {
      await input(page).setInputFiles(file());
      await start(page).click();
      await input(page).setInputFiles(file('새 강의 (2).pdf', makePdf([['Class notes on the Moon']])));
      await done(page, '새 강의 (2).pdf', 1);
      release();
      await input(page).dispatchEvent('cancel');
      assert.equal(await page.locator('#pdf-status').getAttribute('data-state'), 'done');
      assert.equal(starts.length, 0);
      await page.getByRole('button', { name: '선택 취소' }).click();
      assert.equal(await input(page).inputValue(), '');
      assert.equal(await page.locator('#pdf-status').textContent(), '');
      const open = page.waitForEvent('filechooser');
      await input(page).click();
      const chooser = await open;
      assert.equal(chooser.isMultiple(), false);
      await chooser.setFiles(file('새 강의 (2).pdf', makePdf([['Class notes on the Moon']])));
      await done(page, '새 강의 (2).pdf', 1);
      await start(page).click();
      await goal(page);
      assert.equal(uploads.filter(req => decodeURIComponent(req.headers()['x-pdf-name']) === '새 강의 (2).pdf').length, 2);
      assert.equal(starts.length, 1);
      assert.equal(starts[0].sessionId, uploads.at(-1).headers()['x-lesson-session']);
    } finally { release(); }
  });

  await scenario('sample remains explicit and contains no upload material id', async (page, uploads, starts) => {
    await start(page).click();
    await page.getByText('학습할 PDF 파일을 먼저 골라 주세요.', { exact: true }).waitFor();
    assert.equal(starts.length, 0);
    await page.getByRole('button', { name: '예시 자료로 시작' }).click();
    await goal(page);
    assert.equal(uploads.length, 0);
    assert.equal(starts.length, 1);
    assert.equal(starts[0].source, 'sample');
    assert.equal(Object.hasOwn(starts[0], 'materialId'), false);
  });

  await scenario('non-JSON 502 after completion automatically retrieves the result without a second model call', countBefore(async (page, uploads, starts, before) => {
    await page.route('**/api/tutor', async route => {
      const original = await route.fetch();
      assert.equal(original.status(), 200);
      await route.fulfill({ status: 502, contentType: 'text/html', body: '<p>Fixture gateway failure</p>' });
    }, { times: 1 });
    const button = page.getByRole('button', { name: '예시 자료로 시작' });
    await button.click();
    await goal(page);
    assert.equal(uploads.length, 0);
    assert.equal(starts.length, 1);
    assert.equal(upstreamCalls.length, before + 1);
  }));

  async function reachResults(page, { sample = false, first = '대조', last = '대조' } = {}) {
    if (!sample) {
      await input(page).setInputFiles(file(fixtureName, markedAstronomyPdf()));
      await done(page);
    }
    await page.getByRole('button', { name: sample ? '예시 자료로 시작' : '올린 PDF로 학습 시작' }).click();
    await goal(page);
    await page.getByRole('button', { name: '핵심 설명 보기' }).click();
    await page.getByRole('button', { name: '첫 확인 문제 풀기' }).click();
    for (const [value, submit] of [[first, '첫 답변 제출'], [last, '재확인 답변 제출']]) {
      await page.getByLabel('답', { exact: true }).fill('일부러 틀린 답');
      await page.getByLabel('이유', { exact: true }).fill(value);
      await page.getByRole('button', { name: submit }).click();
    }
    await page.getByRole('heading', { name: '학습 결과' }).waitFor();
    assert.equal(await page.locator('.compare').getByText('복습이 필요해요', { exact: true }).count(), 2);
  }
  const sourceButton = page => page.getByRole('button', { name: /^다시 볼 원문/ });
  async function openCheckedPage(page, number, color) {
    const trigger = sourceButton(page);
    assert.equal(await trigger.textContent(), `다시 볼 원문 · ${number}쪽`);
    await trigger.click();
    const dialog = page.getByRole('dialog', { name: `다시 볼 원문 · ${number}쪽` });
    const canvas = dialog.getByRole('img', { name: `올린 PDF의 ${number}쪽 원문` });
    await canvas.waitFor({ timeout: 12_000 });
    assert.deepEqual(await canvas.evaluate(el => [...el.getContext('2d').getImageData(el.width >> 1, el.height >> 1, 1, 1).data]), color);
    return dialog;
  }

  await scenario('both answers wrong: latest verified page wins, actual page 3 pixels load locally, and close restores focus', countBefore(async (page, uploads, starts, before) => {
    const requests = [];
    page.on('request', req => requests.push(new URL(req.url())));
    await reachResults(page);
    const afterResults = requests.length;
    const dialog = await openCheckedPage(page, 3, [0, 0, 255, 255]);
    await dialog.getByRole('button', { name: '닫기' }).click();
    await dialog.waitFor({ state: 'detached' });
    assert.equal(await sourceButton(page).evaluate(el => document.activeElement === el), true);
    assert.ok(await page.getByRole('heading', { name: '학습 결과' }).isVisible());
    await openCheckedPage(page, 3, [0, 0, 255, 255]);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    assert.equal(await sourceButton(page).evaluate(el => document.activeElement === el), true);
    assert.ok(requests.slice(afterResults).every(url => url.origin === origin && url.pathname.startsWith('/pdf-assets/')));
    assert.equal(uploads.length, 1);
    assert.equal(starts.length, 3);
    assert.equal(upstreamCalls.length, before + 3);
    await page.getByRole('button', { name: '새 학습 시작' }).click();
    assert.equal(await input(page).inputValue(), '');
    await reachResults(page, { sample: true });
    assert.equal(await sourceButton(page).count(), 0);
  }));

  origin = await freshApp(); // Include the extra source audits in the per-minute budget.
  await scenario('unverified recheck falls back to labeled first error evidence and actual page 2', async page => {
    await reachResults(page, { last: '미검증' });
    await page.getByText('첫 오답 분석에서 확인한 근거', { exact: true }).waitFor();
    const dialog = await openCheckedPage(page, 2, [0, 255, 0, 255]);
    assert.ok(await dialog.getByText('첫 오답 분석', { exact: true }).isVisible());
  });

  await scenario('unverified feedback never falls back to another page in the lesson', async page => {
    await reachResults(page, { first: '미검증', last: '미검증' });
    assert.equal(await sourceButton(page).count(), 0);
    assert.ok(await page.getByText('근거 확인 필요', { exact: true }).filter({ visible: true }).isVisible());
  });

  await scenario('failed local PDF renderer keeps the verified excerpt and keyboard return', async page => {
    await page.route('**/pdf-assets/**/pdf.min.mjs', route => route.abort());
    await reachResults(page);
    await sourceButton(page).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByText(/원문 페이지를 표시하지 못했어요/).waitFor();
    assert.ok(await dialog.getByText(eclipse, { exact: true }).isVisible());
    assert.equal(await dialog.getByRole('img').count(), 0);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    assert.equal(await sourceButton(page).evaluate(el => document.activeElement === el), true);
  });
  // Isolate this journey from the earlier scenarios' shared tutor request budget.
  origin = await freshApp();
  await scenario('sandboxed frame can close the loading viewer and reopen the actual page', async page => {
    let release;
    const hold = new Promise(resolve => { release = resolve; });
    await page.route('**/pdf-assets/**/pdf.min.mjs', async route => { await hold; await route.continue(); });
    try {
      await page.evaluate(() => {
        const frame = document.createElement('iframe');
        frame.sandbox = 'allow-scripts allow-same-origin allow-forms';
        frame.src = '/';
        frame.width = '610';
        frame.height = '650';
        document.body.replaceChildren(frame);
      });
      const frame = page.frameLocator('iframe');
      await reachResults(frame);
      await sourceButton(frame).click();
      const dialog = frame.getByRole('dialog');
      await dialog.getByText('원문을 불러오는 중…', { exact: true }).waitFor();
      assert.ok(await dialog.getByText(eclipse, { exact: true }).isVisible());
      await dialog.getByRole('button', { name: '닫기' }).click();
      await dialog.waitFor({ state: 'detached' });
      release();
      await openCheckedPage(frame, 3, [0, 0, 255, 255]);
      assert.equal(await frame.getByRole('dialog').count(), 1);
    } finally { release(); }
  });
  await scenario('10MB+ over preview-size requests, final page 100 and continuation without reupload', countBefore(async (page, uploads, starts, before) => {
    const chunks = [];
    page.on('request', req => {
      if (req.url() === `${origin}/api/pdf/chunk`) chunks.push(Number(req.headers()['x-pdf-offset']));
    });
    const name = '100쪽 합성 강의 (큰 파일).pdf';
    await input(page).setInputFiles(file(name, paddingPdf(longAstronomyPdf(), 10_500_000)));
    await done(page, name, 100);
    assert.deepEqual(chunks, [0, 8_000_000]);
    assert.equal(upstreamCalls.length, before);
    await start(page).click();
    await page.getByText('학습할 구간을 골라 주세요.', { exact: true }).waitFor();
    assert.equal(upstreamCalls.length, before);
    await page.getByLabel('학습할 구간', { exact: true }).selectOption({ label: '구간 2 · 100쪽' });
    await start(page).click();
    await goal(page);
    await page.getByText('학습 구간 2 / 2 · 100쪽', { exact: true }).waitFor();
    await page.getByRole('button', { name: '핵심 설명 보기' }).click();
    await page.getByRole('button', { name: '첫 확인 문제 풀기' }).click();
    for (const name of ['첫 답변 제출', '재확인 답변 제출']) {
      await page.getByLabel('답', { exact: true }).fill('틀린 답');
      await page.getByLabel('이유', { exact: true }).fill('대조');
      await page.getByRole('button', { name, exact: true }).click();
    }
    await page.getByRole('heading', { name: '학습 결과' }).waitFor();
    const dialog = await openCheckedPage(page, 100, [255, 0, 0, 255]);
    await dialog.getByRole('button', { name: '닫기' }).click();
    assert.equal(upstreamCalls.length, before + 3);
    const menu = page.getByLabel('이어서 학습할 구간');
    assert.equal(await menu.getByRole('option', { name: '구간 2 · 100쪽 (이어서 복습)' }).isEnabled(), true);
    await menu.selectOption({ label: '구간 1 · 1–99쪽' });
    await page.getByRole('button', { name: '선택한 구간 이어서 학습' }).click();
    await goal(page);
    await page.getByText('학습 구간 1 / 2 · 1–99쪽', { exact: true }).waitFor();
    assert.deepEqual(starts.map(req => req.rangeId), [2, 2, 2, 1]);
    assert.equal(new Set(starts.map(req => req.sessionId)).size, 1);
    assert.equal(upstreamCalls.at(-1).messages.length, 1);
    assert.equal(upstreamCalls.length, before + 4);
    assert.deepEqual(chunks, [0, 8_000_000]);
    assert.equal(uploads.length, 0);
  }));
  origin = await freshApp();
  await scenario('a proxy failure before receipt retries once with the same id', countBefore(async (page, uploads, starts, before) => {
    await page.route('**/api/tutor', route => route.fulfill({ status: 502, contentType: 'text/html', body: 'proxy error' }), { times: 1 });
    await page.getByRole('button', { name: '예시 자료로 시작' }).click();
    await goal(page);
    assert.equal(starts.length, 2);
    assert.deepEqual(starts[0], starts[1]);
    assert.equal(upstreamCalls.length, before + 1);
  }));
  await scenario('exam, clarification, notebook and adaptive retry preserve the section', async (page, uploads, starts) => {
    await page.getByLabel('학습 방식').selectOption('exam');
    await input(page).setInputFiles(file());
    await done(page);
    await start(page).click();
    await goal(page);
    assert.match(upstreamCalls.at(-1).messages[0].content, /시험 대비/);
    await page.getByRole('button', { name: '핵심 설명 보기' }).click();
    await page.getByText('설명에 대해 질문하기').click();
    await page.getByRole('button', { name: '더 쉽게' }).click();
    await page.getByRole('button', { name: '질문하기', exact: true }).click();
    await page.getByText('달의 위상을 쉽게 설명해요.').waitFor();
    await page.getByRole('button', { name: '첫 확인 문제 풀기' }).click();
    for (const name of ['첫 답변 제출', '재확인 답변 제출']) {
      await page.getByLabel('답', { exact: true }).fill('답안');
      await page.getByLabel('이유', { exact: true }).fill('이유입니다');
      await page.getByRole('button', { name }).click();
    }
    await page.getByText(/학습 기록 1회/).click();
    await page.locator('.notes > details > summary').click();
    assert.equal(await page.locator('.notes .attempt h4').count(), 2);
    await page.getByRole('button', { name: '달의 위상 · 약점 보완' }).click();
    await goal(page);
    assert.equal(uploads.length, 1);
    assert.deepEqual(starts.map(s => s.action), ['start', 'ask', 'answer', 'recheck', 'practice']);
    assert.match(upstreamCalls.at(-1).messages[0].content, /이전 오류/);
    assert.equal(upstreamCalls.at(-2).messages.length, 5);
  });
  await scenario('listen mode and two concepts require two successful checks', async page => {
    await page.getByLabel('학습 방식').selectOption('listen');
    await page.getByRole('button', { name: '예시 자료로 시작' }).click();
    for (const n of [1, 2]) {
      await goal(page);
      assert.match(upstreamCalls.at(-1).messages[0].content, /구어체/);
      if (n === 2) assert.match(upstreamCalls.at(-1).messages[0].content, /"topic":"일식"/);
      await page.getByRole('button', { name: '핵심 설명 보기' }).click();
      assert.ok(await page.locator('#stage .listen-player + .block').count());
      await page.getByRole('button', { name: '첫 확인 문제 풀기' }).click();
      for (const name of ['첫 답변 제출', '재확인 답변 제출']) {
        await page.getByLabel('답', { exact: true }).fill('정답확인');
        await page.getByLabel('이유', { exact: true }).fill('사례의 조건');
        await page.getByRole('button', { name }).click();
      }
      await page.getByText(`개념별 진도 · ${n}/2 이해 확인`).waitFor();
      if (n === 1) await page.getByRole('button', { name: '일식 · 이 개념 학습' }).click();
    }
    await page.getByText(/학습 기록 2회/).click();
    await page.getByLabel('틀리거나 확인이 필요한 문제만 보기').check();
    assert.equal(await page.locator('.notes .attempt:not([hidden])').count(), 2);
  });
  origin = await freshApp();
  await scenario('tablet coverage, targeted prompt, report and PDF-bound resume', async (page, uploads, starts) => {
    page.setDefaultTimeout(4000);
    await page.setViewportSize({ width: 768, height: 1024 });
    await page.getByLabel('첫 문제 난이도').selectOption('advanced');
    const pdf = file(fixtureName, markedAstronomyPdf());
    const press = name => page.getByRole('button', { name, exact: true }).click();
    await input(page).setInputFiles(pdf);
    await done(page);
    await start(page).click();
    await goal(page);
    assert.ok(auditCalls.length);
    await press('핵심 설명 보기');
    await page.getByText(/인용이 없던 페이지 1개를 다시 검토/).waitFor();
    await page.getByText(/강의 범위 · 현재 구간 1.3쪽/).click();
    await page.getByRole('button', { name: '보완 질문' }).first().click();
    assert.match(await page.locator('#ask-text').inputValue(), /쪽에서 앞선 설명/);
    await press('첫 확인 문제 풀기');
    for (const name of ['첫 답변 제출', '재확인 답변 제출']) {
      await page.getByLabel('답', { exact: true }).fill('정답확인');
      await page.getByLabel('이유', { exact: true }).fill('사례의 조건');
      await press(name);
    }
    await page.getByText(/개념 1개 중 1개/).waitFor();
    assert.equal(starts[0].difficulty, 'advanced');
    for (const width of [768, 1024, 390]) {
      await page.setViewportSize({ width, height: 820 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    }
    await press('이 기기에 진도 저장');
    await page.getByText(/진도를 저장했어요/).waitFor();
    await press('새 학습 시작');
    await page.reload();
    await input(page).setInputFiles(file(fixtureName, paddingPdf(pdf.buffer, 20000)));
    await done(page);
    assert.equal(await page.locator('#resume-progress').count(), 0);
    await input(page).setInputFiles(file('renamed.pdf', pdf.buffer));
    await done(page, 'renamed.pdf');
    const history = page.locator('.notes');
    const openHistory = async count => {
      await history.locator(':scope > summary').click();
      assert.equal(await history.locator(':scope > details').count(), count);
      await history.locator(':scope > details > summary').first().click();
      assert.equal(await history.locator('.attempt:visible').count(), 2);
      assert.match(await history.innerText(), /내 답 · 정답확인/);
      assert.match(await history.innerText(), /이유 · 사례의 조건/);
      assert.match(await history.innerText(), /개념 혼동/);
      assert.match(await history.innerText(), /위상의 원인을 다시 생각해 보세요/);
      assert.match(await history.innerText(), /조건을 올바르게 설명했어요/);
      assert.equal(await history.locator('.comparison-note:visible').count(), 1);
      const excerpt = history.locator('.excerpt:visible');
      assert.equal(await excerpt.count(), 2);
      for (const [index, quote] of [phases, eclipse].entries()) {
        const item = excerpt.nth(index);
        await item.locator('summary').click();
        assert.equal(await item.locator('blockquote').innerText(), quote);
      }
      assert.equal(await history.getByRole('button', { name: '원문 3쪽 열기' }).count(), 1);
      assert.equal(await history.getByRole('button', { name: '원문 2쪽 열기' }).count(), 1);
    };
    await openHistory(1);
    const requestCount = starts.length;
    await press('원문 2쪽 열기');
    await page.getByRole('img', { name: '올린 PDF의 2쪽 원문' }).waitFor();
    await press('닫기');
    assert.equal(starts.length, requestCount);
    await press('저장한 진도 이어하기');
    await goal(page);
    assert.equal(starts.at(-1).topic, 1);
    assert.match(upstreamCalls.at(-1).messages[0].content, /"topic":"일식"/);
    await page.getByText('개념별 진도 · 1/2 이해 확인').waitFor();
    assert.doesNotMatch(JSON.stringify(starts.at(-1)), /정답확인|사례의 조건|위상의 원인/);
    await openHistory(1);
    await history.getByRole('checkbox').check();
    assert.equal(await history.locator('.attempt:visible').count(), 1);
    assert.equal(await history.locator('.comparison-note:visible').count(), 0);
    await press('핵심 설명 보기');
    await press('첫 확인 문제 풀기');
    for (const name of ['첫 답변 제출', '재확인 답변 제출']) {
      await page.getByLabel('답', { exact: true }).fill('두 번째 학습 정답확인');
      await page.getByLabel('이유', { exact: true }).fill('두 번째 이유');
      await press(name);
    }
    await openHistory(2);
    await press('이 기기에 진도 저장');
    await page.getByText(/진도를 저장했어요/).waitFor();
    await press('새 학습 시작');
    await page.reload();
    await input(page).setInputFiles(pdf);
    await done(page);
    await openHistory(2);
    await history.locator(':scope > details > summary').last().click();
    assert.match(await history.innerText(), /두 번째 학습 정답확인/);
    await press('저장 진도 삭제');
    assert.equal(await history.count(), 0);
    await page.reload();
    await input(page).setInputFiles(pdf);
    await done(page);
    assert.equal(await page.locator('#resume-progress').count(), 0);
  });
  origin = await freshApp();
  await scenario('supplement and completed report survive reload without automatic tutor calls', async (page, uploads, starts) => {
    page.setDefaultTimeout(5000);
    const pdf = file(fixtureName, makePdf([[], [phases], [eclipse], ['Orbital motion and lunar cycles.']]));
    const press = name => page.getByRole('button', { name, exact: true }).click();
    const load = async () => {
      await input(page).setInputFiles(pdf);
      await done(page, fixtureName, 4);
    };
    await load();
    await start(page).click();
    for (let i = 0; i < 2; i++) {
      await goal(page);
      await press('핵심 설명 보기');
      await press('첫 확인 문제 풀기');
      for (const name of ['첫 답변 제출', '재확인 답변 제출']) {
        await page.getByLabel('답', { exact: true }).fill('정답확인');
        await page.getByLabel('이유', { exact: true }).fill('사례의 조건');
        await press(name);
      }
      if (!i) await press('일식 · 이 개념 학습');
    }
    await page.getByText('학습 완료 · 종합 리포트').waitFor();
    await press('보완 설명 받기');
    await page.getByText(/새로 확인한 궤도 설명/).waitFor();
    assert.deepEqual(starts.at(-1).pages, [4]);
    await page.getByText(/현재 구간 3.4쪽 근거 확인/).waitFor();
    await press('이 기기에 진도 저장');
    await page.getByText(/진도를 저장했어요/).waitFor();
    await press('새 학습 시작');
    await page.reload();
    await load();
    const count = starts.length;
    await press('저장한 진도 이어하기');
    await page.getByText('학습 완료 · 종합 리포트').waitFor();
    await page.getByText('보완 설명과 원문 보기').click();
    await page.locator('#supplements .excerpt summary').click();
    assert.equal(await page.locator('#supplements blockquote').innerText(), 'Orbital motion');
    assert.equal(starts.length, count);
    await press('일식 · 다시 풀기');
    await goal(page);
    assert.equal(starts.at(-1).topic, 1);
    assert.deepEqual(starts.at(-1).pages, [2, 3, 4]);
  });
  origin = await freshApp();
  await scenario('OCR progress is separate from ordinary progress for the same PDF', async page => {
    page.setDefaultTimeout(15000);
    const pdf = file(fixtureName, markedAstronomyPdf());
    const ocr = page.locator('#local-ocr');
    await ocr.check();
    await input(page).setInputFiles(pdf);
    await done(page);
    await page.getByText(/OCR 처리/).waitFor();
    await start(page).click();
    await goal(page);
    await page.locator('#progress button').nth(2).click();
    for (const name of ['첫 답변 제출', '재확인 답변 제출']) {
      await page.getByLabel('답', { exact: true }).fill('정답확인');
      await page.getByLabel('이유', { exact: true }).fill('조건');
      await page.getByRole('button', { name }).click();
    }
    await page.getByText('이 기기에 진도 저장').click();
    await page.getByText(/진도를 저장했어요/).waitFor();
    await page.locator('#reset-lesson').click();
    await page.reload();
    await input(page).setInputFiles(pdf);
    await done(page);
    assert.equal(await page.locator('#resume-progress').count(), 0);
    await ocr.check();
    await page.locator('#resume-progress').waitFor();
    assert.equal(await page.locator('.notes .attempt').count(), 2);
  });
  origin = await freshApp();
  await scenario('batch review covers only pending pages and supports stopping after the current request', async (page, uploads, starts) => {
    page.setDefaultTimeout(7000);
    const pdf = makePdf([[], [phases], [eclipse], ['Orbital motion'], ...Array.from({length: 12}, (_, i) => ['Astronomy notes ' + i])]);
    await input(page).setInputFiles(file(fixtureName, pdf));
    await done(page, fixtureName, 16);
    await page.locator('.ocr-info').waitFor();
    await start(page).click();
    await goal(page);
    await page.locator('#progress button').nth(2).click();
    for (const name of ['첫 답변 제출', '재확인 답변 제출']) {
      await page.getByLabel('답', { exact: true }).fill('정답확인');
      await page.getByLabel('이유', { exact: true }).fill('조건');
      await page.getByRole('button', { name }).click();
    }
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    await page.route('**/api/tutor', async route => { await gate; await route.continue(); }, { times: 1 });
    await page.getByRole('button', {name:/13쪽 일괄 보완/}).click();
    await page.getByText('다음 묶음부터 중지').click();
    release();
    await page.getByText(/보완 중지 · 6.13쪽/).waitFor();
    await page.getByRole('button', {name:/7쪽 일괄 보완/}).click();
    await page.getByText(/일괄 보완 완료 · 7.7쪽/).waitFor();
    assert.deepEqual(starts.filter(s=>s.action === 'supplement').flatMap(s=>s.pages), Array.from({length:13},(_,i)=>i+4));
  });
  origin = await freshApp();
  await scenario('step navigation preserves drafts, locks submissions and never resends requests', async (page, uploads, starts) => {
    page.setDefaultTimeout(4500);
    const step = n => page.locator('#progress button').nth(n - 1);
    const answer = page.getByLabel('답', { exact: true });
    const reason = page.getByLabel('이유', { exact: true });
    const press = name => page.getByRole('button', { name, exact: true }).click();
    assert.equal(await step(2).isEnabled(), false);
    await input(page).setInputFiles(file());
    await done(page);
    await start(page).click();
    await goal(page);
    await step(2).click();
    await page.getByText('설명에 대해 질문하기').click();
    await page.getByLabel('설명에서 궁금한 점').fill('순서가 궁금해요');
    await press('질문하기');
    await page.getByText('달의 위상을 쉽게 설명해요.').waitFor();
    await step(3).click();
    await answer.fill('첫 초안');
    await reason.fill('첫 이유');
    assert.equal(await step(4).isEnabled(), false);
    await step(1).click();
    await step(2).press('Enter');
    await page.getByText('달의 위상을 쉽게 설명해요.').waitFor();
    await step(3).click();
    assert.equal(await page.locator('.listen-player').count(), 0);
    assert.equal(await answer.inputValue(), '첫 초안');
    assert.equal(await reason.inputValue(), '첫 이유');
    await press('첫 답변 제출');
    await page.getByText('새 사례 문제', { exact: true }).waitFor();
    await answer.fill('재확인 초안');
    await reason.fill('다른 이유');
    assert.equal(await step(5).isEnabled(), false);
    await step(3).click();
    assert.equal(await page.locator('textarea').count(), 0);
    await page.getByText('첫 초안', { exact: true }).waitFor();
    await step(2).click();
    await page.getByText('달의 위상을 쉽게 설명해요.').waitFor();
    assert.equal(await page.locator('#ask-text').count(), 0);
    await step(4).click();
    assert.equal(await answer.inputValue(), '재확인 초안');
    assert.equal(await reason.inputValue(), '다른 이유');
    await answer.fill('정답확인');
    await press('재확인 답변 제출');
    await page.getByText('수업 복구 리포트').waitFor();
    const notes = page.locator('.notes');
    const filter = page.getByLabel('틀리거나 확인이 필요한 문제만 보기');
    await notes.locator(':scope > summary').click();
    await notes.locator(':scope > details > summary').click();
    assert.equal(await notes.locator('.attempt:visible').count(), 2);
    await filter.check();
    await step(4).click();
    await press('결과 보기');
    assert.ok(await filter.isChecked());
    assert.equal(await notes.locator('.attempt:visible').count(), 1);
    await step(1).click();
    await step(5).click();
    assert.ok(await filter.isChecked());
    assert.ok(await notes.locator('.attempt:not(.answered)').isVisible());
    assert.equal(await notes.locator('.answered').isVisible(), false);
    await filter.uncheck();
    await step(2).click();
    await step(5).click();
    assert.equal(await filter.isChecked(), false);
    assert.equal(await notes.locator('.attempt:visible').count(), 2);
    await page.getByText(/학습 기록 1회/).waitFor();
    assert.equal(await step(5).getAttribute('aria-current'), 'step');
    assert.deepEqual(starts.map(s => s.action), ['start','ask','answer','recheck']);
    assert.equal(uploads.length, 1);
    await press('새 학습 시작');
    assert.equal(await step(5).isEnabled(), false);
  });
  await scenario('non-JSON proxy 413 is distinct from the 50MB file limit and an upload can retry', async (page, _uploads, starts) => {
    const name = '크기 확인.pdf';
    await page.route('**/api/pdf/chunk', route => route.fulfill({ status: 413, contentType: 'text/html', body: 'Proxy limit fixture' }), { times: 1 });
    await input(page).setInputFiles(file(name, paddingPdf(astronomyPdf(), 10_500_000)));
    await page.getByText(/미리보기의 전송 용량 제한에 걸렸어요/).waitFor();
    assert.equal(starts.length, 0);
    await start(page).click();
    await goal(page);
    assert.equal(starts.length, 1);
  });
} finally {
  await browser?.close();
  for (const instance of servers) { instance.close(); instance.closeAllConnections(); }
}
