// 英文占位行支持（2026-11-30，2.3.4）。
//
// 背景：`MARK_LINE` 之前只有中文（做/好/写/…），而它是 scrub 和密度判据唯一的口径——
// 结果英文用户的历史剥离一个字都剥不掉。这里把英文那一半钉住，两个方向都要测：
// ①英文占位要认得出（召回）；②正常英文不能被当成占位（误伤）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isPlaceholderLine } from '../src/index.js';

test('英文占位行认得出来（带各种标点、大小写、括号）', () => {
  const should = [
    'OK.', 'okay.', 'Okay!', 'OK', 'Done.', 'Sure.', 'Next.', 'Go.',
    'Hmm.', 'Hmmm!', 'Wait.', 'Alright.', 'Fine.',
    '(OK.)', '[Go.]', 'okay…',
  ];
  for (const s of should) {
    assert.ok(isPlaceholderLine(s), `应该认出：${JSON.stringify(s)}`);
  }
});

test('正常英文句子不算占位（含那几个有歧义的词）', () => {
  const shouldNot = [
    'Then we plug x into the second equation.',
    'The radius is 4.',
    'So we get the answer.',
    'Well, that works.',
    'Right.',            // 歧义：可以是真的在说「对」。故意不放进词表
    'Yes.', 'No.',       // 正常推理里太常见
    'Let me check the second case.',
    'Okay, so x must be positive.',  // 带正文的不能算
    'Go through each term carefully.',
  ];
  for (const s of shouldNot) {
    assert.ok(!isPlaceholderLine(s), `不该认出：${JSON.stringify(s)}`);
  }
});

test('中文占位行不受影响（回归）', () => {
  for (const s of ['做。', '好。', '嗯。', '写。', '继续。', '（调用）']) {
    assert.ok(isPlaceholderLine(s), `应该认出：${JSON.stringify(s)}`);
  }
  for (const s of ['好，那我们先看第二段代码。', '做完了。', '嗯，这里要改。']) {
    assert.ok(!isPlaceholderLine(s), `不该认出：${JSON.stringify(s)}`);
  }
});
