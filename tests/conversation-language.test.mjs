import assert from 'node:assert/strict';
import test from 'node:test';
import {
  detectLatestLanguage,
  extractContentKeyword,
  findRecentLanguage,
  resolveMockReplyLanguage,
} from '../src/shared/conversation-language.ts';
import { PROMPT_CATALOG } from '../src/main/prompts/index.ts';

test('语言检测应识别中文、英文、其他文字和无语言信号', () => {
  assert.equal(detectLatestLanguage('这个问题怎么理解？'), 'zh');
  assert.equal(detectLatestLanguage('How should I understand this?'), 'en');
  assert.equal(detectLatestLanguage('これは質問です'), 'other');
  assert.equal(detectLatestLanguage('123 😊'), 'unknown');
});

test('中英文混合时应优先中文', () => {
  assert.equal(detectLatestLanguage('请用 English 解释 attention'), 'zh');
  assert.equal(detectLatestLanguage('English 和中文 mixed'), 'zh');
});

test('无语言信号时应沿用最近一条有效用户语言', () => {
  assert.equal(findRecentLanguage(['English', '123', '😊']), 'en');
  assert.equal(findRecentLanguage(['中文', '123']), 'zh');
  assert.equal(findRecentLanguage(['123', '😊']), null);
  assert.equal(resolveMockReplyLanguage('😊', ['English thought']), 'en');
  assert.equal(
    resolveMockReplyLanguage('中文想法', ['English thought']),
    'zh-CN',
  );
});

test('关键词提取应保留各语言的自然词序', () => {
  assert.equal(extractContentKeyword('注意力像带宽。'), '注意力像带宽');
  assert.equal(
    extractContentKeyword('Attention is a limited resource.'),
    'Attention is a limited resource',
  );
});

test('中文关键词应截取首个完整短句而不是前六个字', () => {
  // #54 真实案例：首句第一个短句完整保留（19 字），不在词中间截断
  assert.equal(
    extractContentKeyword(
      '反馈其实是系统中各种要素之间的相互关联，是构成系统的信息要件。因为种种原因，反馈有可能会失效。',
    ),
    '反馈其实是系统中各种要素之间的相互关联',
  );
  // 首个短句超过 24 字符时截断到 24
  assert.equal(
    extractContentKeyword(
      '系统思考的第一课是看清反馈回路如何在时间延迟中塑造行为，值得反复琢磨。',
    ),
    '系统思考的第一课是看清反馈回路如何在时间延迟中塑',
  );
  // 守护 lstrip 语义：前导分隔标点先剥离再取首段，防中间态（无剥前导标点的 split+slice24）回归为默认词；
  // 对 HEAD 旧码（去标点后取前六字）中性——新旧树咬合由下方引号/心流/emoji 用例承担
  assert.equal(extractContentKeyword('，这个问题很难。'), '这个问题很难');
  assert.equal(
    extractContentKeyword('“引号开头也算分隔”后面的内容'),
    '引号开头也算分隔',
  );
  assert.equal(extractContentKeyword('“心流”是一种状态'), '心流');
  // 空串 / 纯标点时仍回退默认关键词
  assert.equal(extractContentKeyword(''), '这一点');
  assert.equal(extractContentKeyword('？！'), '这一点');
  // emoji 位于第 24 个码点时完整保留，不产生孤立代理对（旧树按 UTF-16 截断必 FAIL）
  assert.equal(
    extractContentKeyword('汉'.repeat(23) + '😀' + '后文'),
    '汉'.repeat(23) + '😀',
  );
  // 超出 24 码点的 emoji 干净丢弃，无代理对残片
  const cleanDrop = extractContentKeyword('汉'.repeat(24) + '😀');
  assert.equal(cleanDrop, '汉'.repeat(24));
  assert.doesNotMatch(cleanDrop, /[\uD800-\uDFFF]/);
  // 英文按词截取的行为保持不变
  assert.equal(
    extractContentKeyword('Attention is a limited resource.', 'en'),
    'Attention is a limited resource',
  );
});

test('真实模型 Prompt 应要求跟随最新用户语言并中文优先', () => {
  assert.match(PROMPT_CATALOG.teacher.system, /respond substantively/);
  assert.match(
    PROMPT_CATALOG.teacher.system,
    /at most one concrete follow-up question/,
  );
  assert.match(PROMPT_CATALOG.teacher.system, /the session's guiding question/);
  assert.doesNotMatch(
    PROMPT_CATALOG.teacher.system,
    /Do not change the subject/,
  );
  assert.match(PROMPT_CATALOG.teacher.system, /Do not answer for the user/);
  assert.doesNotMatch(PROMPT_CATALOG.teacher.system, /respond in Chinese/);
  assert.match(PROMPT_CATALOG.teacher.languagePolicy, /user writes their/);
  assert.match(PROMPT_CATALOG.teacher.languagePolicy, /quoted notes/);
  assert.match(PROMPT_CATALOG.teacher.languagePolicy, /user-authored wording/);
  assert.match(PROMPT_CATALOG.teacher.languagePolicy, /Chinese and English/);
  assert.match(PROMPT_CATALOG.teacher.languagePolicy, /respond in Chinese/);
  assert.match(
    PROMPT_CATALOG.teacher.languagePolicy,
    /Do not use the application UI language/,
  );
  assert.match(PROMPT_CATALOG.teacher.resume, /body-only compressed context/);
  assert.match(PROMPT_CATALOG.teacher.resume, /respond in one to three/);
  assert.match(PROMPT_CATALOG.teacher.resume, /at most one concrete question/);
  assert.doesNotMatch(PROMPT_CATALOG.teacher.resume, /respond in Chinese/);
  assert.match(PROMPT_CATALOG.teacher.maintenance, /action is an edit/);
  assert.match(PROMPT_CATALOG.teacher.maintenance, /action is an append/);
  assert.match(
    PROMPT_CATALOG.teacher.maintenance,
    /at most one concrete question/,
  );
  assert.doesNotMatch(PROMPT_CATALOG.teacher.maintenance, /respond in Chinese/);
});
