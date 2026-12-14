import { RANGE_CHARS } from '../public/pdf-limits.js';

export function splitRanges(pages) {
  const limit = RANGE_CHARS;
  const ranges = [];
  let segments = [], length = 0;
  function flush() {
    if (!segments.length) return;
    const edge = segment => ({ page: pages[segment.index].page, part: segment.part });
    ranges.push({ id: ranges.length + 1, start: edge(segments[0]), end: edge(segments.at(-1)), length, segments });
    segments = [];
    length = 0;
  }
  function add(segment) {
    segments.push(segment);
    length += segment.end - segment.start;
  }
  for (const [index, { text }] of pages.entries()) {
    if (text.length <= limit) {
      if (length && length + text.length > limit) flush();
      add({ index, start: 0, end: text.length, part: null });
      continue;
    }
    if (length) flush();
    let start = 0, part = 1;
    while (start < text.length) {
      let end = Math.min(start + limit, text.length);
      if (end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1]) && /[\uDC00-\uDFFF]/u.test(text[end])) end--;
      add({ index, start, end, part: part++ });
      if (end < text.length) flush();
      start = end;
    }
  }
  flush();
  return ranges;
}

export function rangeDocument(document, range) {
  return { fileName: document.fileName, pages: range.segments.map(({ index, start, end, part }) => {
    const entry = document.pages[index];
    return { page: entry.page, ...(part ? { part } : {}),
      ...(entry.ocrStart < end ? { ocrStart: Math.max(0, entry.ocrStart - start) } : {}),
      text: entry.text.slice(start, end) };
  }) };
}
