import { sentencesOf, spokenForm, speechChunks } from './tts-text.js';

const key = 'catchup-listening-v1';
const sample = '안녕하세요. 오늘 배운 핵심 내용을 차근차근 함께 살펴볼게요.';
const styles = {
  standard: ['기본', .96, 1], soft: ['부드럽게', .91, 1.07], calm: ['차분하게', .87, .92], clear: ['또렷하게', .97, 1.03],
};
const speeds = [.7, .8, .9, 1, 1.1, 1.25, 1.5];
const names = { F1: '로컬 합성 화자 A', M1: '로컬 합성 화자 B' };
function preferences() {
  let value = {};
  try { value = JSON.parse(localStorage.getItem(key)) || {}; } catch {}
  return { voice: typeof value.voice === 'string' ? value.voice : '', speaker: Object.hasOwn(names, value.speaker) ? value.speaker : 'F1',
    style: Object.hasOwn(styles, value.style) ? value.style : 'standard', speed: speeds.includes(value.speed) ? value.speed : 1,
    volume: Number.isInteger(value.volume) && value.volume >= 0 && value.volume <= 100 ? value.volume : 100 };
}
const element = (tag, text, className) => {
  const el = document.createElement(tag);
  if (text) el.textContent = text;
  if (className) el.className = className;
  return el;
};
function clock(n) { const s = Math.floor(Math.max(0, Number.isFinite(n) ? n : 0)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; }
function listOptions(select, options, value) {
  select.replaceChildren(...options.map(([id, label]) => { const option = element('option', label); option.value = id; return option; }));
  select.value = value;
}

export function createListenPlayer(paragraphs) {
  const sentences = sentencesOf(paragraphs);
  const speakable = sentences.map(spokenForm);
  const settings = preferences();
  const persist = () => { try { localStorage.setItem(key, JSON.stringify(settings)); } catch {} };
  const synth = 'SpeechSynthesisUtterance' in window ? window.speechSynthesis : null;
  const supported = typeof Worker === 'function' && typeof WebAssembly === 'object' && !!globalThis.crypto?.subtle;
  let mode = 'device', voices = [], stillLoadingVoices = !!synth, index = 0, scrubbing = false;
  let phase = 'idle', utterance, nextSpeech, speechTimeout, token = 0, destroyed = false;
  let worker, workerReady = false, task, taskId = 0, watchdog;
  let track, previewTrack, audioContext, startMark = 0;
  const box = element('section', null, 'listen-player');
  const title = element('h3', '한국어로 듣기');
  const kicker = element('p', '', 'listen-meta');
  const progress = element('span', '', 'listen-count');
  const head = element('div', null, 'listen-head');
  const heading = element('div'); heading.append(title, kicker); head.append(heading, progress);
  const status = element('p', '', 'listen-status'); status.setAttribute('role', 'status');
  const transcript = element('p', '', 'listen-transcript');
  const actions = element('div', null, 'listen-actions');
  const controls = element('div', null, 'listen-settings');
  const modes = element('div', null, 'listen-modes');
  function button(text, click, cls = 'secondary') {
    const el = element('button', text, cls); el.type = 'button'; el.addEventListener('click', click); return el;
  }
  function field(parent, name, input) {
    const label = element('label', name, 'listen-field');
    input.name = name;
    label.append(input); parent.append(label); return label;
  }
  const seek = element('input'); seek.type = 'range'; seek.min = '0'; seek.value = '0';
  const seekField = field(box, '재생 위치', seek);
  const deviceMode = button('기기 음성', () => switchMode('device'));
  const localMode = button('로컬 신경망', () => switchMode('neural')); localMode.hidden = true;
  modes.append(deviceMode, localMode);
  const voice = element('select'); field(controls, '목소리', voice);
  const style = element('select');
  const styleField = field(controls, '낭독 스타일', style);
  listOptions(style, Object.entries(styles).map(([id, [label]]) => [id, label]), settings.style);
  const speed = element('select'); field(controls, '배속', speed);
  listOptions(speed, speeds.map(n => [n, `${n}배`]), settings.speed);
  const volume = element('input'); volume.type = 'range'; volume.min = '0'; volume.max = '100'; volume.value = settings.volume;
  const volumeField = field(controls, '음량', volume);
  const volumeValue = element('span', `${settings.volume}%`, 'listen-volume');
  volumeValue.setAttribute('aria-hidden', 'true'); volumeField.prepend(volumeValue);
  volume.setAttribute('aria-valuetext', volumeValue.textContent);
  const toggle = button('재생', togglePlayback, 'primary');
  const previous = button('이전 문장', () => jump(-1));
  const next = button('다음 문장', () => jump(1));
  const first = button('처음으로', () => seekTo(0));
  const stop = button('중단', () => {
    if (task) { cancelTask(); return; }
    halt(); index = startMark = 0; if (track && duration()) track.audio.currentTime = 0;
    setStatus('재생을 중단했어요.'); refresh();
  }, 'quiet');
  const demo = button('목소리 미리듣기', playSample);
  actions.append(toggle, previous, next, first, stop);

  const setup = element('details', null, 'listen-download');
  const setupTitle = element('summary', '다른 목소리가 필요해요 · 로컬 신경망');
  const explain = element('p', supported ? 'Supertonic 2의 한국어 합성 화자 2개를 사용할 수 있어요. 다운로드는 약 280MB이며 기기에 따라 시간이 걸려요. 듣기 화면을 나가면 다시 준비해야 할 수 있어요. 음성을 만들 때 강의 텍스트와 오디오를 외부로 보내지 않아요.' : '이 브라우저에서는 로컬 신경망에 필요한 기능을 사용할 수 없어요. 기기 음성을 사용하거나 최신 브라우저에서 열어 주세요.');
  const consent = element('input'); consent.type = 'checkbox'; consent.name = '로컬 음성 사용 동의';
  const agreement = element('label', null, 'listen-agreement');
  const license = element('a', 'OpenRAIL-M 라이선스의 사용 제한');
  license.href = 'https://huggingface.co/supertone-oss-archive/supertonic-2/blob/7edbcd0bba8cd579100a353a9e0b2b49cad7c875/LICENSE#attachment-a';
  license.target = '_blank'; license.rel = 'noopener noreferrer';
  agreement.append(consent, element('span', '모델 사용 제한에 동의해요.'));
  const loadButton = button('약 280MB 다운로드', startModel);
  const cancel = button('준비 취소', cancelTask, 'quiet');
  const acquire = element('div', null, 'listen-actions'); acquire.append(loadButton, cancel);
  const setupStatus = element('p', '', 'listen-status'); setupStatus.setAttribute('aria-hidden', 'true');
  setup.append(setupTitle, explain);
  if (supported) setup.append(license, agreement, acquire, setupStatus);
  box.replaceChildren(head, seekField, transcript, actions, status, modes, controls, demo, setup);

  function setStatus(text = '', error = false) {
    status.textContent = text; status.toggleAttribute('data-error', error);
    setupStatus.textContent = task?.kind === 'load' || (setup.open && /로컬 음성|공식 모델|로컬 화자|로컬 모델/.test(text)) ? text : '';
    setupStatus.toggleAttribute('data-error', error);
  }
  function voiceId(v) { return `${v.voiceURI}|${v.lang}|${v.name}`; }
  function deviceVoice() { return voices.find(v => voiceId(v) === settings.voice) || voices[0]; }
  function updateVoices() {
    const natural = v => /natural|enhanced|premium|neural|고품질|자연/i.test(v.name);
    voices = (synth?.getVoices() || []).filter(v => v.localService === true && /^ko(?:[-_]|$)/i.test(v.lang));
    voices.sort((a, b) => Number(natural(b)) - Number(natural(a)) || Number(b.default) - Number(a.default) || a.name.localeCompare(b.name, 'ko'));
    if (voices.length) stillLoadingVoices = false;
    refreshVoices(); refresh();
  }
  function refreshVoices() {
    if (mode === 'neural') listOptions(voice, Object.entries(names), settings.speaker);
    else {
      const current = deviceVoice();
      listOptions(voice, current ? voices.map(v => [voiceId(v), v.name]) : [['', '사용 가능한 한국어 기기 음성 없음']], current ? voiceId(current) : '');
    }
    voice.disabled = mode === 'device' && !voices.length;
  }
  function audioIndex(time) {
    const marks = track?.marks || [];
    let i = 0;
    while (i + 1 < marks.length && marks[i + 1] <= time) i++;
    return i;
  }
  function duration() { return Number.isFinite(track?.audio.duration) ? track.audio.duration : 0; }
  function refresh() {
    if (destroyed) return;
    const audioMode = mode === 'neural', seconds = duration();
    const pending = !!task, canSpeak = mode === 'device' ? !!deviceVoice() : workerReady;
    const position = audioMode ? (scrubbing ? Number(seek.value) : track?.audio.currentTime || 0) : (scrubbing ? Number(seek.value) : index);
    const shown = audioMode && track ? audioIndex(position) : audioMode ? startMark : position;
    kicker.textContent = audioMode ? '로컬 오디오 · 초 단위 이동' : !synth ? '이 브라우저는 기기 음성을 지원하지 않아요.' : stillLoadingVoices ? '기기의 한국어 음성을 찾는 중…' :
      voices.length ? `한국어 기기 음성 ${voices.length}개 · 문장 단위 이동` : '한국어 기기 음성이 없어요. 기기 설정 또는 로컬 신경망을 확인해 주세요.';
    progress.textContent = audioMode ? `${clock(position)} / ${seconds ? clock(seconds) : '—'}` : `${Math.min(shown + 1, sentences.length)} / ${sentences.length}문장`;
    transcript.textContent = sentences[shown] || '';
    transcript.setAttribute('aria-label', `현재 문장: ${sentences[shown] || ''}`);
    seek.max = String(audioMode ? seconds : Math.max(0, sentences.length - 1));
    seek.step = audioMode ? '.1' : '1';
    if (!scrubbing) seek.value = String(position);
    seek.setAttribute('aria-valuetext', audioMode ? `${clock(position)} / ${clock(seconds)}` : `${shown + 1}번째 문장, 총 ${sentences.length}문장`);
    seek.disabled = !sentences.length || (audioMode ? !seconds : sentences.length < 2);
    toggle.textContent = phase === 'playing' ? '일시정지' : phase === 'paused' ? '이어듣기' : audioMode && !track ? '오디오 만들기' : '재생';
    toggle.disabled = pending || !canSpeak || !sentences.length;
    previous.textContent = audioMode ? '10초 뒤로' : '이전 문장';
    next.textContent = audioMode ? '10초 앞으로' : '다음 문장';
    previous.disabled = audioMode ? !seconds || position <= 0 : index <= 0;
    next.disabled = audioMode ? !seconds || position >= seconds : index + 1 >= sentences.length;
    first.disabled = audioMode ? !seconds || pending : !sentences.length;
    stop.disabled = phase === 'idle' && !pending;
    demo.textContent = phase === 'preview' ? '미리듣기 중지' : previewTrack ? '미리듣기 재생' : '목소리 미리듣기';
    demo.disabled = pending || !canSpeak;
    styleField.hidden = audioMode;
    voice.disabled = audioMode ? pending : !voices.length;
    deviceMode.setAttribute('aria-pressed', String(!audioMode));
    localMode.setAttribute('aria-pressed', String(audioMode));
    localMode.hidden = !workerReady;
    loadButton.disabled = !consent.checked || pending || workerReady;
    loadButton.hidden = workerReady;
    cancel.hidden = !pending;
    box.dataset.playback = phase;
  }

  function clearSpeech() {
    token++;
    clearTimeout(nextSpeech); clearTimeout(speechTimeout);
    if (utterance || nextSpeech || synth?.paused) { synth?.cancel(); if (synth?.paused) synth.resume(); }
    utterance = nextSpeech = undefined;
  }
  function halt({ keepPreview = false } = {}) {
    clearSpeech();
    track?.audio.pause(); previewTrack?.audio.pause();
    if (!keepPreview) removeTrack('preview');
    phase = 'idle';
  }
  function deviceSpeak(parts, speechToken, isPreview = false) {
    if (speechToken !== token || destroyed) return;
    nextSpeech = undefined;
    const chosen = deviceVoice();
    if (!chosen) { halt(); setStatus('기기에서 한국어 음성을 선택할 수 없어요.', true); refresh(); return; }
    let offset = 0;
    function run() {
      const spoken = new SpeechSynthesisUtterance(parts[offset]);
      spoken.voice = chosen; spoken.lang = chosen.lang;
      spoken.rate = styles[settings.style][1] * settings.speed;
      spoken.pitch = styles[settings.style][2]; spoken.volume = settings.volume / 100;
      utterance = spoken;
      const current = () => !destroyed && speechToken === token && utterance === spoken;
      const failed = () => { if (current()) { halt(); setStatus('기기 음성을 재생하지 못했어요. 음성 설정을 확인하거나 다른 목소리를 선택해 주세요.', true); refresh(); } };
      speechTimeout = setTimeout(failed, 10_000);
      spoken.onstart = () => { if (current()) clearTimeout(speechTimeout); };
      spoken.onerror = failed;
      spoken.onend = () => {
        if (!current()) return;
        clearTimeout(speechTimeout); utterance = undefined;
        if (++offset < parts.length) { if (phase !== 'paused') run(); return; }
        if (isPreview) { phase = 'idle'; setStatus('미리듣기를 마쳤어요.'); refresh(); }
        else if (index + 1 < sentences.length) {
          index++;
          if (phase === 'playing') nextSpeech = setTimeout(() => { if (phase === 'playing') deviceSpeak(speechChunks(speakable[index], 170), speechToken); }, settings.style === 'calm' ? 260 : 140);
          refresh();
        } else { phase = 'ended'; setStatus('설명 듣기를 마쳤어요.'); refresh(); }
      };
      try { synth.speak(spoken); } catch { failed(); }
    }
    if (parts.length) run();
    else { halt(); setStatus('이 문장을 읽지 못했어요. 다음 문장으로 이동해 주세요.', true); refresh(); }
  }
  function devicePlay() {
    clearSpeech(); phase = 'playing'; setStatus('설명을 읽고 있어요.'); refresh();
    deviceSpeak(speechChunks(speakable[index], 170), token);
  }

  function seekTo(at) {
    if (mode === 'neural') { if (track && duration()) track.audio.currentTime = Math.min(duration(), Math.max(0, at)); }
    else {
      index = Math.max(0, Math.min(sentences.length - 1, at));
      const playing = phase === 'playing';
      const paused = phase === 'paused';
      halt(); if (playing) devicePlay(); else if (paused) phase = 'paused';
    }
    refresh();
  }
  function jump(delta) { seekTo(mode === 'neural' ? (track?.audio.currentTime || 0) + delta * 10 : index + delta); }
  function togglePlayback() {
    if (phase === 'playing') {
      if (mode === 'device') { if (utterance) synth.pause(); else clearSpeech(); }
      else { token++; track?.audio.pause(); }
      phase = 'paused'; setStatus('일시정지했어요.'); refresh(); return;
    }
    if (mode === 'device') {
      if (phase === 'paused' && utterance) { phase = 'playing'; synth.resume(); setStatus('설명을 읽고 있어요.'); refresh(); return; }
      if (phase === 'ended') index = 0;
      halt(); devicePlay();
    } else if (!track) {
      halt(); makeAudio(false);
    } else {
      if (phase === 'ended') track.audio.currentTime = 0;
      previewTrack?.audio.pause();
      playAudio(track, false);
    }
  }
  function switchMode(which) {
    if (mode === which || (which === 'neural' && !workerReady)) return;
    if (task?.kind === 'make') { setStatus('오디오 만들기를 취소한 뒤 음성을 바꿀 수 있어요.'); return; }
    halt(); mode = which; refreshVoices(); refresh(); setStatus(which === 'neural' ? '목소리를 고른 뒤 오디오를 만들어 주세요.' : '기기 음성으로 바꿨어요.');
  }

  function removeTrack(type) {
    const t = type === 'preview' ? previewTrack : track;
    if (!t) return;
    if (type === 'preview') previewTrack = undefined; else track = undefined;
    t.audio.pause(); t.source?.disconnect(); t.gain?.disconnect();
    t.audio.removeAttribute('src'); t.audio.load(); t.audio.remove(); URL.revokeObjectURL(t.url);
  }
  function setGain(item) {
    if (!item) return;
    if (item.gain) item.gain.gain.value = settings.volume / 100;
    else item.audio.volume = settings.volume / 100;
    item.audio.playbackRate = settings.speed;
  }
  function playAudio(item, isPreview) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    try {
      if (AudioCtx && !item.gain) {
        audioContext ??= new AudioCtx();
        item.source = audioContext.createMediaElementSource(item.audio);
        item.gain = audioContext.createGain();
        item.source.connect(item.gain); item.gain.connect(audioContext.destination);
        item.audio.volume = 1;
      }
      audioContext?.resume().catch(() => {});
    } catch {}
    setGain(item);
    const playback = ++token;
    phase = isPreview ? 'preview' : 'playing'; setStatus(isPreview ? '목소리를 미리 듣고 있어요.' : '오디오를 재생하고 있어요.'); refresh();
    void item.audio.play().catch(() => {
      if (destroyed || playback !== token) return;
      phase = isPreview ? 'idle' : 'paused'; setStatus('재생을 시작하지 못했어요. 재생 버튼을 다시 눌러 주세요.', true); refresh();
    });
  }
  function installAudio(buffer, marks, isPreview) {
    const audio = element('audio'); audio.hidden = true; audio.preload = 'auto';
    const url = URL.createObjectURL(new Blob([buffer], { type: 'audio/wav' }));
    const item = { audio, url, marks };
    const alive = () => !destroyed && (isPreview ? previewTrack : track) === item;
    audio.addEventListener('loadedmetadata', () => {
      if (!alive()) return;
      if (!isPreview && startMark > 0) audio.currentTime = marks[startMark] || 0;
      refresh();
    });
    audio.addEventListener('timeupdate', () => { if (alive() && !isPreview) refresh(); });
    audio.addEventListener('ended', () => {
      if (!alive() || phase !== (isPreview ? 'preview' : 'playing')) return;
      phase = isPreview ? 'idle' : 'ended'; setStatus(isPreview ? '미리듣기를 마쳤어요.' : '설명 듣기를 마쳤어요.'); refresh();
    });
    audio.addEventListener('error', () => {
      if (!alive()) return;
      removeTrack(isPreview ? 'preview' : 'main'); phase = 'idle'; setStatus('만들어진 오디오를 읽지 못했어요. 다시 만들어 주세요.', true); refresh();
    });
    if (isPreview) { removeTrack('preview'); previewTrack = item; }
    else { removeTrack('main'); track = item; }
    setGain(item); box.append(audio); audio.src = url;
  }
  function endWorker() {
    clearTimeout(watchdog); worker?.terminate(); worker = task = undefined; workerReady = false;
    if (mode === 'neural') { mode = 'device'; halt(); removeTrack('main'); refreshVoices(); }
  }
  function cancelTask() {
    endWorker(); halt();
    setStatus('로컬 음성 준비를 취소했어요. 다시 다운로드할 수 있어요.'); refresh();
  }
  function armWatchdog() {
    clearTimeout(watchdog);
    watchdog = setTimeout(() => { endWorker(); setStatus('로컬 음성 준비가 너무 오래 걸려 멈췄어요. 연결이나 기기 상태를 확인한 뒤 다시 시도해 주세요.', true); refresh(); }, 130_000);
  }
  function startModel() {
    if (!supported || !consent.checked || worker || task) return;
    halt(); task = { kind: 'load', id: ++taskId };
    setStatus('공식 로컬 음성 모델을 받는 중…'); refresh(); armWatchdog();
    try {
      worker = new Worker('/neural-worker.js?v=1', { type: 'module' });
      const owner = worker;
      worker.onerror = event => {
        if (worker !== owner) return;
        event.preventDefault(); endWorker(); setStatus('이 기기에서 로컬 음성 실행 환경을 열지 못했어요. 기기 음성은 계속 사용할 수 있어요.', true); refresh();
      };
      worker.onmessage = ({ data: msg }) => {
        if (worker !== owner || !task || task.id !== msg.id) return;
        armWatchdog();
        if (msg.kind === 'download') setStatus(`로컬 음성을 받는 중… ${msg.percent}%`);
        if (msg.kind === 'initialize') setStatus(`음성 모델을 기기에서 준비하는 중… ${msg.current} / 4`);
        if (msg.kind === 'making') setStatus(`오디오를 기기에서 만드는 중… ${msg.current} / ${msg.count}문장`);
        if (msg.kind === 'ready') {
          clearTimeout(watchdog); task = undefined; workerReady = true; switchMode('neural');
          setStatus('로컬 화자 2개를 준비했어요.'); refresh();
        }
        if (msg.kind === 'audio') {
          const isPreview = task.preview; task = undefined; clearTimeout(watchdog);
          installAudio(msg.buffer, msg.marks, isPreview);
          setStatus(isPreview ? '미리듣기가 준비됐어요. 미리듣기 재생을 눌러 주세요.' : '오디오가 준비됐어요. 재생을 눌러 주세요.'); refresh();
        }
        if (msg.kind === 'failure') {
          const loadFailed = task.kind === 'load';
          if (loadFailed) endWorker(); else { task = undefined; clearTimeout(watchdog); }
          const download = ['download', 'size', 'hash'].includes(msg.reason);
          setStatus(loadFailed ? (download ? '공식 모델 다운로드를 완료하거나 검증하지 못했어요. 다시 시도해 주세요.' : '기기에서 로컬 모델을 초기화하지 못했어요. 기기 음성을 사용해 주세요.') :
            msg.reason === 'track_limit' ? '생성된 오디오가 20분 한도를 넘었어요. 기기 음성으로 들을 수 있어요.' : '이 목소리의 오디오를 만들지 못했어요. 다른 목소리로 시도해 주세요.', true);
          refresh();
        }
      };
      worker.postMessage({ kind: 'load', id: task.id });
    } catch { endWorker(); setStatus('이 기기에서 로컬 음성을 열지 못했어요.', true); refresh(); }
  }
  function makeAudio(preview) {
    if (!workerReady || task) return;
    task = { kind: 'make', id: ++taskId, preview };
    worker.postMessage({ kind: 'make', id: task.id, voice: settings.speaker, sentences: preview ? [spokenForm(sample)] : speakable });
    setStatus('오디오를 기기에서 만드는 중…'); armWatchdog(); refresh();
  }
  function playSample() {
    if (phase === 'preview') { halt({ keepPreview: true }); setStatus('미리듣기를 멈췄어요.'); refresh(); return; }
    halt({ keepPreview: true });
    if (mode === 'device') { phase = 'preview'; setStatus('목소리를 미리 듣고 있어요.'); refresh(); deviceSpeak([sample], token, true); }
    else if (previewTrack) { previewTrack.audio.currentTime = 0; playAudio(previewTrack, true); }
    else makeAudio(true);
  }
  function applyDeviceOption() {
    if (mode !== 'device') return;
    const playing = phase === 'playing', paused = phase === 'paused';
    if (playing || paused || phase === 'preview') halt();
    if (playing) devicePlay(); else if (paused) { phase = 'paused'; refresh(); }
    else refresh();
  }
  voice.addEventListener('change', () => {
    if (mode === 'device') { settings.voice = voice.value; applyDeviceOption(); }
    else if (!task) {
      startMark = track ? audioIndex(track.audio.currentTime) : startMark;
      halt(); removeTrack('main'); settings.speaker = voice.value; setStatus('목소리를 바꿨어요. 새 오디오를 만들면 현재 문장부터 이어 들을 수 있어요.'); refresh();
    }
    persist();
  });
  style.addEventListener('change', () => { settings.style = style.value; persist(); applyDeviceOption(); });
  speed.addEventListener('change', () => { settings.speed = Number(speed.value); persist(); setGain(track); setGain(previewTrack); applyDeviceOption(); });
  volume.addEventListener('input', () => {
    settings.volume = Number(volume.value); volumeValue.textContent = `${settings.volume}%`; volume.setAttribute('aria-valuetext', volumeValue.textContent); setGain(track); setGain(previewTrack);
  });
  volume.addEventListener('change', () => { persist(); applyDeviceOption(); });
  seek.addEventListener('input', () => { scrubbing = true; refresh(); });
  seek.addEventListener('change', () => { scrubbing = false; seekTo(Number(seek.value)); });
  seek.addEventListener('blur', () => { if (scrubbing) { scrubbing = false; refresh(); } });
  seek.addEventListener('pointercancel', () => { scrubbing = false; refresh(); });
  consent.addEventListener('change', refresh);
  const voiceTimer = setTimeout(() => { stillLoadingVoices = false; updateVoices(); }, 1700);
  synth?.addEventListener('voiceschanged', updateVoices);
  updateVoices();
  return { root: box, destroy() {
    destroyed = true; clearTimeout(voiceTimer);
    synth?.removeEventListener('voiceschanged', updateVoices);
    halt(); endWorker(); removeTrack('main');
    if (audioContext && audioContext.state !== 'closed') void audioContext.close().catch(() => {});
  } };
}
