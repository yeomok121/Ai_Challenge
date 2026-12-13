const acronyms = { AI: '에이아이', PDF: '피디에프', API: '에이피아이', LMS: '엘엠에스', CPU: '씨피유', GPU: '지피유', UI: '유아이', URL: '유알엘', USB: '유에스비', ONNX: '오닉스', TTS: '티티에스' };
const units = { '%': '퍼센트', '℃': '섭씨 도', '°C': '섭씨 도', '°': '도', kg: '킬로그램', km: '킬로미터', mm: '밀리미터', cm: '센티미터', MB: '메가바이트', GB: '기가바이트', ms: '밀리초', Hz: '헤르츠' };

export function sentencesOf(paragraphs) {
  const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('ko', { granularity: 'sentence' }) : null;
  return paragraphs.flatMap(text => {
    const chunks = segmenter ? [...segmenter.segment(text)].map(x => x.segment) : text.split(/(?<=[.!?。！？])\s+|\n+/u);
    return chunks.map(chunk => chunk.trim()).filter(Boolean);
  });
}

// Never rewrite the visible text. Only well-defined symbols and abbreviations are pronounced differently.
export function spokenForm(text) {
  return text.replace(/(?<![\p{L}\p{N}])(?:AI|PDF|API|LMS|CPU|GPU|UI|URL|USB|ONNX|TTS)(?![A-Za-z0-9])/gu, x => acronyms[x])
    .replace(/(\d)\s*(%|℃|°C|°|kg|km|mm|cm|MB|GB|ms|Hz)(?![A-Za-z])/g, (_, digit, unit) => `${digit} ${units[unit]}`)
    .replace(/(\d)\s*[~∼–]\s*(?=\d)/g, '$1부터 ')
    .replace(/[≤≥≠=+×÷→]/g, x => ({ '≤': ' 작거나 같음, ', '≥': ' 크거나 같음, ', '≠': ' 같지 않음, ', '=': ' 같음, ', '+': ' 더하기 ', '×': ' 곱하기 ', '÷': ' 나누기 ', '→': ' 에서 이어서, ' })[x])
    .replace(/(^|[\s(])[-−](?=\d)/g, '$1마이너스 ')
    .replace(/\s+[·•]\s+/g, ', ')
    .replace(/\s*;\s*/g, ', ')
    .replace(/\s+/g, ' ').trim();
}

export function speechChunks(text, max) {
  const chars = Array.from(text);
  const parts = [];
  for (let i = 0; i < chars.length;) {
    let end = Math.min(chars.length, i + max);
    if (end < chars.length) {
      for (let p = end - 1; p > i + max * .55; p--) if (/\s/u.test(chars[p])) { end = p + 1; break; }
    }
    const chunk = chars.slice(i, end).join('').trim();
    if (chunk) parts.push(chunk);
    i = end;
  }
  return parts;
}
