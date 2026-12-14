import test from 'node:test';
import assert from 'node:assert/strict';
import { pageGroups, stats } from '../public/study-progress.js';

test('coverage distinguishes blank pages, unmatched pages and unstarted ranges', () => {
  const range = { start: { page: 7 }, end: { page: 11 } };
  const groups = pageGroups(range, { pages: [8, 9] }, [10]);
  assert.deepEqual(groups.map(g => [g.start, g.end, g.state]), [
    [7, 7, '인용 없음'], [8, 9, '근거 확인'], [10, 10, '텍스트 없음'], [11, 11, '인용 없음'],
  ]);
  assert.equal(pageGroups(range, undefined, [])[0].state, '미시작');
});

test('a recovered concept counts once across rounds and can lapse again', () => {
  const topic = { state: 'understood', missed: true };
  const journals = new Map([[1, { topics: [topic, { state: 'new' }] }],
    [2, { topics: [{ state: 'unclear', missed: true }] }]]);
  const report = stats(journals);
  assert.deepEqual([report.total, report.mastered, report.recovered, report.missed, report.review.length], [3, 1, 1, 2, 1]);
  topic.state = 'review';
  assert.equal(stats(journals).recovered, 0);
});
