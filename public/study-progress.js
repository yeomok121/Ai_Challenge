// Only retain short, matched evidence from completed assessments.
function matchedQuote({ page, quote, ocrPage }, range) {
  page ??= ocrPage;
  return Number.isInteger(page) && page >= range.start.page && page <= range.end.page &&
    typeof quote === 'string' && quote.trim().length >= 4 && quote.length <= 350 ? quote : null;
}

function savedGrade({ assessment, errorType, question, feedback, comparison }, range) {
  return {
    assessment, errorType, question, comparison,
    feedback: feedback ? {
      text: feedback.text, page: feedback.page, ocrPage: feedback.ocrPage,
      section: feedback.section, fileName: feedback.fileName, quote: matchedQuote(feedback, range),
    } : null,
  };
}

function savedRound({ question, firstInput, first, lastInput, last }, range) {
  return { question, firstInput, first: savedGrade(first, range), lastInput, last: savedGrade(last, range) };
}

// The file itself never enters browser storage. A second digest identifies the
// record without putting the decryption key in the storage key.
export async function progressStore(file, ranges, ocr = false) {
  const hash = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  const id = (ocr ? 'catchup:ocr:v1:' : 'catchup:v1:') + btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256', hash))));
  const key = await crypto.subtle.importKey('raw', hash, 'AES-GCM', false, ['encrypt', 'decrypt']);
  const layout = JSON.stringify(ranges);
  return {
    remove() { localStorage.removeItem(id); },
    async read() {
      const raw = localStorage.getItem(id);
      if (!raw) return;
      const bytes = Uint8Array.from(atob(raw), c => c.charCodeAt(0));
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, key, bytes.slice(12));
      const saved = JSON.parse(new TextDecoder().decode(plain));
      if (saved.layout !== layout) throw new Error('layout');
      // Earlier snapshots contain progress only.
      for (const entry of saved.entries) {
        for (const topic of entry.topics) {
          topic.rounds ??= [];
          for (const { first, last } of topic.rounds) {
            for (const { feedback } of [first, last]) {
              if (feedback) feedback.quote = matchedQuote(feedback, ranges[entry.index - 1]);
            }
          }
        }
      }
      return saved;
    },
    async save(journals, mode, active) {
      const entries = Array.from(journals, ([index, journal]) => ({
        index, pages: journal.pages, ocrPages: journal.ocrPages ?? [], checked: journal.checked ?? [],
        supplements: (journal.supplements ?? []).map(({ text, page, quote, ocrPage }) => ({ text, page, quote, ocrPage })),
        topics: journal.topics.map(({ name, state, missed, reviewPage, pages, rounds }) => ({
          name, state, missed, reviewPage, pages, rounds: rounds.map(round => savedRound(round, ranges[index - 1])),
        })),
      }));
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const plain = new TextEncoder().encode(JSON.stringify({ layout, entries, mode, active }));
      const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain);
      const bytes = new Uint8Array(12 + encrypted.byteLength);
      bytes.set(iv);
      bytes.set(new Uint8Array(encrypted), 12);
      localStorage.setItem(id, btoa(Array.from(bytes, b => String.fromCharCode(b)).join('')));
    },
  };
}

export function stats(journals) {
  const topics = [...journals.values()].flatMap(entry => entry.topics);
  const mastered = topics.filter(t => t.state === 'understood');
  const review = topics.filter(t => ['review', 'unclear'].includes(t.state));
  return {
    total: topics.length, mastered: mastered.length, review,
    pending: topics.filter(t => t.state === 'new'),
    recovered: mastered.filter(t => t.missed).length,
    missed: topics.filter(t => t.missed).length,
  };
}

export function pageGroups(range, journal, empty) {
  const groups = [];
  for (let page = range.start.page; page <= range.end.page; page++) {
    const state = empty.includes(page) ? '텍스트 없음' : !journal ? '미시작'
      : journal.pages.includes(page) ? '근거 확인'
      : journal.ocrPages?.includes(page) ? 'OCR 확인 필요'
      : journal.checked?.includes(page) ? '검토 후 인용 없음' : '인용 없음';
    if (groups.at(-1)?.state === state) groups.at(-1).end = page;
    else groups.push({ start: page, end: page, state });
  }
  return groups;
}
