import { createHash } from 'node:crypto';

const string = value => value.replace(/[\\()]/g, '\\$&');
const image = 'q 36 0 0 36 30 100 cm BI /W 2 /H 2 /BPC 8 /CS /RGB /F /AHx ID\nFF000000FF000000FFFFFFFF>\nEI Q';
// A deterministic password-locked fixture; only test data uses this legacy PDF security format.
function fixtureEncryption() {
  const pad = Buffer.from('28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a', 'hex');
  const padded = password => Buffer.concat([Buffer.from(password), pad]).subarray(0, 32);
  const md5 = (...chunks) => createHash('md5').update(Buffer.concat(chunks)).digest();
  function rc4(key, input) {
    const s = Array.from({ length: 256 }, (_, i) => i);
    let i = 0, j = 0;
    const swap = (a, b) => { const first = s[a]; s[a] = s[b]; s[b] = first; };
    for (; i < 256; i++) { j = (j + s[i] + key[i % key.length]) & 255; swap(i, j); }
    i = j = 0;
    return Buffer.from(input.map(byte => { i = (i + 1) & 255; j = (j + s[i]) & 255; swap(i, j); return byte ^ s[(s[i] + s[j]) & 255]; }));
  }
  const id = Buffer.alloc(16, 42);
  const owner = rc4(md5(padded('fixture-owner')).subarray(0, 5), padded('fixture-reader'));
  const key = md5(padded('fixture-reader'), owner, Buffer.from([252, 255, 255, 255]), id).subarray(0, 5);
  const user = rc4(key, pad);
  return {
    id: id.toString('hex'),
    dictionary: `<< /Filter /Standard /V 1 /R 2 /P -4 /O <${owner.toString('hex')}> /U <${user.toString('hex')}> >>`,
    stream: (object, data) => rc4(md5(key, Buffer.from([object & 255, object >> 8, 0, 0, 0])).subarray(0, 10), Buffer.from(data, 'latin1')).toString('latin1'),
  };
}

export function makePdf(pages, { locked = false, marked = false } = {}) {
  const encryption = locked ? fixtureEncryption() : null;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] /Count ${pages.length} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  pages.forEach((lines, i) => {
    const height = marked ? 300 : Math.max(200, (Array.isArray(lines) ? lines.length : 0) * 12 + 50);
    const marker = marked ? `q ${['1 0 0', '0 1 0', '0 0 1'][i % 3]} rg 160 120 80 60 re f Q\n` : '';
    const contents = marker + (lines === 'image' ? image : (lines.length ? `BT /F1 10 Tf 30 ${marked ? 255 : height - 40} Td ${lines.map(line => `(${string(line)}) Tj 0 -12 Td`).join('\n')} ET` : ''));
    const stream = encryption ? encryption.stream(5 + i * 2, contents) : contents;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${marked ? 400 : 10000} ${height}] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`,
      `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`);
  });
  const trailerExtra = encryption ? ` /Encrypt ${objects.push(encryption.dictionary)} 0 R /ID [<${encryption.id}> <${encryption.id}>]` : '';
  let pdf = '%PDF-1.4\n';
  const offsets = ['0000000000 65535 f \n'];
  objects.forEach((object, i) => {
    offsets.push(`${Buffer.byteLength(pdf, 'latin1').toString().padStart(10, '0')} 00000 n \n`);
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = Buffer.byteLength(pdf, 'latin1');
  return Buffer.from(`${pdf}xref\n0 ${offsets.length}\n${offsets.join('')}trailer\n<< /Size ${offsets.length} /Root 1 0 R${trailerExtra} >>\nstartxref\n${xref}\n%%EOF\n`, 'latin1');
}

export const phases = 'Moon phases come from our changing view of the sunlit half of the Moon.';
export const eclipse = 'A solar eclipse requires a new moon and alignment near an orbital node.';
export const astronomyPdf = () => makePdf([['Intro Astronomy: Lunar Phases', phases, 'Earth does not cast its shadow to create the ordinary lunar phases.'], [],
  ['Intro Astronomy: Solar Eclipses', eclipse, 'The lunar orbit is tilted, so most new moons do not produce an eclipse.']]);
export const markedAstronomyPdf = () => makePdf([[], ['Intro Astronomy: Lunar Phases', phases, 'Earth does not cast its shadow to create the ordinary lunar phases.'],
  ['Intro Astronomy: Solar Eclipses', eclipse, 'The lunar orbit is tilted, so most new moons do not produce an eclipse.']], { marked: true });

export function paddingPdf(pdf, size) {
  const original = pdf.toString('latin1');
  const start = Number(/startxref\n(\d+)\n/.exec(original)[1]);
  const widthDiff = String(size).length - String(start).length;
  const padding = Buffer.alloc(size - pdf.length - widthDiff, 0x20);
  padding[0] = 0x25;
  padding[padding.length - 1] = 0x0a;
  const actualStart = start + padding.length;
  const trailer = original.slice(start).replace(/startxref\n\d+\n/, `startxref\n${actualStart}\n`);
  return Buffer.concat([pdf.subarray(0, start), padding, Buffer.from(trailer, 'latin1')]);
}

export function textLines(length, prefix = '') {
  const lines = [];
  while (length > 0) {
    const size = length <= 50 ? length : 48;
    lines.push((lines.length ? '' : prefix).padEnd(size, 'X').slice(0, size));
    length -= size + 1;
  }
  return lines;
}

export const longAstronomyPdf = () => makePdf([
  ...Array.from({ length: 99 }, (_, i) => textLines(303, `Practice ledger ${String(i + 1).padStart(3, '0')}. `)),
  ['Solar Eclipse Review', eclipse, 'The lunar orbit is tilted, so most new moons', 'do not produce an eclipse. If alignment is absent,', 'the Moon shadow does not fall on Earth.'],
], { marked: true });
