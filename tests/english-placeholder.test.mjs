// 英文占位行支持（2026-11-30，2.3.4）。
//
// 背景：`MARK_LINE` 之前只有中文（做/好/写/…），而它是 scrub 和密度判据唯一的口径——
// 结果英文用户的历史剥离一个字都剥不掉。这里把英文那一半钉住，两个方向都要测：
// ①英文占位要认得出（召回）；②正常英文不能被当成占位（误伤）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isPlaceholderLine, scrubDegenerateReasoning, stripPlaceholderLines } from '../src/index.js';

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

test('历史剥离保留后文按位置引用的八行英文状态', () => {
  const text = [
    'The next eight states encode the deployment checks in the specified order. Each line is data.',
    'Done.', 'Wait.', 'Fine.', 'Go.', 'Wait.', 'Done.', 'Go.', 'Fine.',
    'We must investigate the failing services at positions two and five before the migration.',
  ].join('\n');
  const messages = [{ role: 'assistant', content: [{ type: 'reasoning', text }] }];

  assert.deepEqual(stripPlaceholderLines(text), { text, dropped: 0 });
  assert.deepEqual(scrubDegenerateReasoning(messages, {}), { messages, removed: 0, stripped: 0 });
});

test('同一个英文占位词连续出现仍会剥离，大小写和尾标点不影响判定', () => {
  assert.deepEqual(stripPlaceholderLines('Done.\nDone.'), { text: '', dropped: 2 });
  const text = 'Keep this.\r\n[DONE!]\r\nDone.\r\nKeep that.\r\n';
  assert.deepEqual(stripPlaceholderLines(text), { text: 'Keep this.\r\nKeep that.\r\n', dropped: 2 });

  const messages = [{
    role: 'assistant',
    content: [{ type: 'reasoning', text: 'Done.\n'.repeat(6) + 'Check the deployment log.' }],
  }];
  const scrubbed = scrubDegenerateReasoning(messages, {});
  assert.equal(scrubbed.stripped, 6);
  assert.equal(scrubbed.messages[0].content[0].text, 'Check the deployment log.');
});

test('空行、正文和受保护的代码行都不为英文历史剥离提供邻行证据', () => {
  const text = [
    'Done.', '', 'Done.', 'Read the status above.', 'Done.', '    Done.',
    '```', 'Done.', '```', 'Done.',
  ].join('\n');
  assert.deepEqual(stripPlaceholderLines(text), { text, dropped: 0 });
  assert.deepEqual(stripPlaceholderLines('Done.\n好。\nDone.'), { text: 'Done.\nDone.', dropped: 1 });
});
