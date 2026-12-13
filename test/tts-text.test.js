import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sentencesOf, spokenForm, speechChunks } from '../public/tts-text.js';

test('speaking changes shorthand, not numeric content or display text', () => {
  const original = 'PDF에서 3.5kg과 -12℃를 확인해요. AI에서 60%를 계산해요.';
  assert.deepEqual(sentencesOf([original]), ['PDF에서 3.5kg과 -12℃를 확인해요.', 'AI에서 60%를 계산해요.']);
  assert.equal(spokenForm(original), '피디에프에서 3.5 킬로그램과 마이너스 12 섭씨 도를 확인해요. 에이아이에서 60 퍼센트를 계산해요.');
  assert.equal(spokenForm('2~4, 12,345, 7×6'), '2부터 4, 12,345, 7 곱하기 6');
  assert.deepEqual(speechChunks('가'.repeat(109) + '📝' + '가', 110).map(x => Array.from(x).length), [110, 1]);
});
