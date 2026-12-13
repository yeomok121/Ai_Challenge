import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = (() => { try { return require('playwright'); } catch { return require('/usr/local/lib/node_modules/playwright'); } })();
const origin = 'http://localhost:5173';
const browser = await chromium.launch({ args: ['--no-sandbox'] });
try {
  const page = await browser.newPage({ viewport: { width: 629, height: 1197 } });
  const remote = [];
  page.on('request', r => { if (!r.url().startsWith(origin) && /^https?:/.test(r.url())) remote.push([r.method(), new URL(r.url()).hostname]); });
  page.on('console', m => { if (m.type() === 'error') console.log(m.text()); });
  page.on('requestfailed', r => console.log('failed:', new URL(r.url()).hostname, r.failure()?.errorText));
  await page.addInitScript(() => {
    const create = URL.createObjectURL;
    window.testWaves = new Map();
    URL.createObjectURL = blob => { const url = create(blob); if (blob.type === 'audio/wav') window.testWaves.set(url, blob); return url; };
  });
  await page.goto(origin);
  await page.evaluate(async () => {
    const { createListenPlayer } = await import('/listen-player.js');
    const stage = document.querySelector('.sheet');
    stage.replaceChildren(createListenPlayer([
      '달의 밝은 부분이 보이는 모양이 달라져요. 지구에서 밝게 보이는 부분을 관찰해요.',
      '달은 스스로 빛을 내지 않고 태양빛을 반사해요. 태양과 지구와 달의 위치 관계가 달라지면 지구에서 보이는 모양도 달라져요.',
      '며칠 동안 같은 장소에서 달을 관찰하고 그 모양을 날짜별로 기록해 보세요.',
    ]).root);
  });
  const player = page.locator('.listen-player');
  await player.getByText('다른 목소리가 필요해요', { exact: false }).click();
  assert.equal(await player.getByRole('button', { name: /다운로드/ }).isDisabled(), true);
  assert.deepEqual(remote, []);
  await player.getByRole('checkbox').check();
  assert.deepEqual(remote, []);
  await player.getByRole('button', { name: /다운로드/ }).click();
  await page.waitForFunction(() => /화자 2개를 준비|검증하지 못|초기화하지 못|실행 환경을 열지|너무 오래/.test(document.querySelector('.listen-status').textContent), null, { timeout: 300_000 });
  assert.match(await player.getByRole('status').textContent(), /화자 2개를 준비/);
  assert(remote.length > 0 && remote.every(([method, host]) => method === 'GET' && /(^|\.)(huggingface\.co|hf\.co)$/.test(host)));
  const capture = async () => {
    const url = await player.locator('audio').first().getAttribute('src');
    const wav = await page.evaluate(async url => Array.from(new Int16Array(await window.testWaves.get(url).arrayBuffer()).slice(22)), url);
    assert(wav.length > 44_100 && wav.some(n => Math.abs(n) > 500));
    return wav.slice(20_000, 21_000);
  };
  await player.getByRole('button', { name: '오디오 만들기' }).click();
  await page.waitForFunction(() => document.querySelector('.listen-player audio')?.duration > 1, null, { timeout: 120_000 });
  const wavA = await capture();
  await player.getByRole('button', { name: '재생', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.listen-player audio').currentTime > .15);
  await player.getByRole('button', { name: '일시정지' }).click();
  assert.equal(await player.locator('audio').evaluate(a => a.paused), true);
  const time = () => player.locator('audio').first().evaluate(a => a.currentTime);
  assert(await player.locator('audio').evaluate(a => a.duration > 10.5));
  const pausedAt = await time();
  await player.getByRole('button', { name: '10초 앞으로' }).click();
  assert(Math.abs(await time() - pausedAt - 10) < .1);
  assert.doesNotMatch(await player.locator('.listen-transcript').textContent(), /^달의 밝은 부분이/);
  await player.getByRole('button', { name: '10초 뒤로' }).click();
  assert(Math.abs(await time() - pausedAt) < .1);
  const slider = player.getByRole('slider', { name: '재생 위치' });
  const rect = await slider.boundingBox();
  await page.mouse.move(rect.x + 8, rect.y + rect.height / 2);
  await page.mouse.down();
  await page.mouse.move(rect.x + rect.width * .65, rect.y + rect.height / 2, { steps: 8 });
  await page.mouse.up();
  assert(await time() > 3);
  await player.getByRole('button', { name: '처음으로' }).click();
  await player.getByRole('button', { name: '이어듣기' }).click();
  await page.waitForFunction(() => document.querySelector('.listen-player audio').currentTime > .15);
  await player.getByLabel('목소리').selectOption('M1');
  assert.equal(await player.locator('audio').count(), 0);
  await player.getByRole('button', { name: '오디오 만들기' }).click();
  await page.waitForFunction(() => document.querySelector('.listen-player audio')?.duration > 1, null, { timeout: 120_000 });
  assert.notDeepEqual(await capture(), wavA);
  await player.getByRole('button', { name: '목소리 미리듣기' }).click();
  await page.waitForFunction(() => [...document.querySelectorAll('.listen-player audio')][1]?.duration > 1, null, { timeout: 120_000 });
  await player.getByRole('button', { name: '미리듣기 재생' }).click();
  await page.waitForFunction(() => [...document.querySelectorAll('.listen-player audio')][1].currentTime > .1);
  await page.screenshot({ path: '/tmp/opencode/listen-real.png' });
  await page.setViewportSize({ width: 390, height: 900 });
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await player.screenshot({ path: '/tmp/opencode/listen-real-mobile.png' });
  console.log('✓ Official download, two local presets, non-silent WAV, playback/seek/pause/resume and preview');
} finally { await browser.close(); }
