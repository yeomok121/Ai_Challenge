// Inference math adapted from Supertone Inc.'s v2.0.0 browser sample (MIT).
// See supertonic-notice.txt. The model is separately licensed under OpenRAIL-M.
import * as ort from '/voice-runtime/1.23.2/ort.wasm.min.mjs';
import { speechChunks } from './tts-text.js';

const base = 'https://huggingface.co/supertone-oss-archive/supertonic-2/resolve/7edbcd0bba8cd579100a353a9e0b2b49cad7c875/';
const assets = [
  ['onnx/tts.json', 8699, 'ee531d9af9b80438a2ed703e22155ee6c83b12595ab22fd3bb6de94c7502fe96'],
  ['onnx/unicode_indexer.json', 262196, 'b7662a73a0703f43b97c0f2e089f8e8325e26f5d841aca393b5a54c509c92df1'],
  ['voice_styles/F1.json', 420050, '6106950ebeb8a5da29ea22075f605db659cd07dbc288a68292543d9129aa250f'],
  ['voice_styles/M1.json', 420510, 'a04c823cbda6dd1c7de131ec68fea83bbb70d7f29d61623304eb871e3b83b5a1'],
  ['onnx/duration_predictor.onnx', 1521526, '6d556b3691165c364be91dc0bd894656b5949f5acd2750d8ec2f954010845011'],
  ['onnx/text_encoder.onnx', 27431318, 'dd5f535ed629f7df86071043e15f541ce1b2ab7f1bdbce4c7892b307bca79fa3'],
  ['onnx/vector_estimator.onnx', 132471364, '105e9d66fd8756876b210a6b4aa03fc393b1eaca3a8dadcc8d9a3bc785c86a35'],
  ['onnx/vocoder.onnx', 101405066, '19bd51f47a186069c752403518a40f7ea4c647455056d2511f7249691ecddf7c'],
];
const totalBytes = assets.reduce((sum, a) => sum + a[1], 0);
const pulse = (kind, id, extra = {}) => postMessage({ kind, id, ...extra });
ort.env.wasm.numThreads = 1; // No cross-origin isolation required in embedded previews.
ort.env.wasm.wasmPaths = new URL('/voice-runtime/1.23.2/', self.location.origin).href;
ort.env.wasm.proxy = false;
ort.env.logLevel = 'error';
let config, indexer, models, styles, loadPromise, working = false;

async function getAsset([path, size, sha], progress) {
  const result = await fetch(new URL(path, base), { credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(120_000) });
  if (!result.ok || !result.body) throw new Error('download');
  const bytes = new Uint8Array(size);
  const reader = result.body.getReader();
  let offset = 0, last = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.byteLength > size) throw new Error('size');
      bytes.set(value, offset);
      offset += value.byteLength;
      if (offset - last >= 262144) { progress(offset); last = offset; }
    }
  } finally { await reader.cancel().catch(() => {}); }
  if (offset !== size) throw new Error('size');
  const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(x => x.toString(16).padStart(2, '0')).join('');
  if (hash !== sha) throw new Error('hash');
  progress(size);
  return bytes;
}
function style(data) {
  return { ttl: new ort.Tensor('float32', Float32Array.from(data.style_ttl.data.flat(Infinity)), data.style_ttl.dims),
    dp: new ort.Tensor('float32', Float32Array.from(data.style_dp.data.flat(Infinity)), data.style_dp.dims) };
}
async function load(id) {
  let received = 0;
  const setup = [];
  const json = [];
  try {
    for (const [i, asset] of assets.entries()) {
      const bytes = await getAsset(asset, offset => pulse('download', id, { percent: Math.floor((received + offset) / totalBytes * 100) }));
      received += asset[1];
      if (i < 4) json.push(JSON.parse(new TextDecoder().decode(bytes)));
      else {
        pulse('initialize', id, { current: i - 3 });
        setup.push(await ort.InferenceSession.create(bytes, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' }));
      }
    }
    [config, indexer] = json;
    styles = { F1: style(json[2]), M1: style(json[3]) };
    models = setup;
  } catch (error) {
    await Promise.all(setup.map(session => session.release().catch(() => {})));
    const reason = ['size', 'hash', 'download'].includes(error.message) ? error.message : error.name === 'TimeoutError' ? 'download' : 'runtime';
    throw new Error(reason);
  }
}

async function synthesize(text, voice) {
  const decomposed = text.normalize('NFKD').replace(/\p{Extended_Pictographic}/gu, '');
  const chars = Array.from(`<ko>${decomposed}${/[.!?。！？]$/.test(decomposed) ? '' : '.'}</ko>`);
  const tensors = [];
  const tensor = (data, dims, type = 'float32') => { const t = new ort.Tensor(type, data, dims); tensors.push(t); return t; };
  const own = t => { tensors.push(t); return t; };
  const [dp, enc, vector, vocoder] = models;
  const sampleRate = config.ae.sample_rate;
  const style = styles[voice];
  try {
    const text_ids = tensor(BigInt64Array.from(chars, c => BigInt(indexer[c.codePointAt(0)] ?? -1)), [1, chars.length], 'int64');
    const text_mask = tensor(new Float32Array(chars.length).fill(1), [1, 1, chars.length]);
    const duration = own((await dp.run({ text_ids, text_mask, style_dp: style.dp })).duration).data[0];
    if (!Number.isFinite(duration) || duration <= 0 || duration > 90) throw new Error('duration');
    const text_emb = own((await enc.run({ text_ids, text_mask, style_ttl: style.ttl })).text_emb);
    const { chunk_compress_factor: factor, latent_dim: channels } = config.ttl;
    const length = Math.ceil(Math.floor(duration * sampleRate) / (config.ae.base_chunk_size * factor));
    const dims = [1, channels * factor, length];
    const random = Float32Array.from({ length: dims[1] * length }, () => Math.sqrt(-2 * Math.log(Math.max(1e-7, Math.random()))) * Math.cos(2 * Math.PI * Math.random()));
    const latent_mask = tensor(new Float32Array(length).fill(1), [1, 1, length]);
    const total_step = tensor(new Float32Array([4]), [1]);
    let latent = tensor(random, dims);
    for (let step = 0; step < 4; step++) {
      const current_step = tensor(new Float32Array([step]), [1]);
      latent = own((await vector.run({ noisy_latent: latent, text_emb, latent_mask, text_mask, style_ttl: style.ttl, current_step, total_step })).denoised_latent);
    }
    const raw = own((await vocoder.run({ latent })).wav_tts).data.subarray(0, Math.round(duration * sampleRate));
    if (!raw.length) throw new Error('empty');
    return Int16Array.from(raw, x => Math.round(Math.min(1, Math.max(-1, x)) * 32767));
  } finally { for (const t of tensors) t.dispose(); }
}
function wave(parts, samples, rate) {
  const buffer = new ArrayBuffer(44 + samples * 2);
  const dv = new DataView(buffer);
  for (const [pos, s] of [[0, 'RIFF'], [8, 'WAVEfmt '], [36, 'data']]) for (let i = 0; i < s.length; i++) dv.setUint8(pos + i, s.charCodeAt(i));
  dv.setUint32(4, buffer.byteLength - 8, true); dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
  dv.setUint32(24, rate, true); dv.setUint32(28, rate * 2, true);
  dv.setUint16(32, 2, true); dv.setUint16(34, 16, true); dv.setUint32(40, samples * 2, true);
  const out = new Int16Array(buffer, 44);
  for (const [offset, data] of parts) out.set(data, offset);
  return buffer;
}

self.onmessage = async ({ data: { kind, id, voice, sentences } }) => {
  if (kind === 'load') {
    try { await (loadPromise ??= load(id)); pulse('ready', id); }
    catch (error) { pulse('failure', id, { reason: error.message }); }
  } else if (kind === 'make' && models && !working && ['F1', 'M1'].includes(voice)) {
    working = true;
    try {
      const rate = config.ae.sample_rate, parts = [], marks = [];
      let samples = 0;
      for (const [i, sentence] of sentences.entries()) {
        marks.push(samples / rate);
        for (const fragment of speechChunks(sentence, 110)) {
          pulse('making', id, { current: i + 1, count: sentences.length });
          const data = await synthesize(fragment, voice);
          parts.push([samples, data]);
          samples += data.length + Math.round(rate * .12);
          if (samples > rate * 20 * 60) throw new Error('track_limit');
        }
        samples += Math.round(rate * .19);
      }
      const buffer = wave(parts, samples, rate);
      postMessage({ kind: 'audio', id, buffer, marks }, [buffer]);
    } catch (error) { pulse('failure', id, { reason: error.message === 'track_limit' ? 'track_limit' : 'synthesis' }); }
    finally { working = false; }
  }
};
