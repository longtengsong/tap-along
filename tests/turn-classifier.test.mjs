import assert from 'node:assert/strict';
import test from 'node:test';
import { ProviderRequestError } from '../src/main/services/provider-errors.ts';
import {
  createMockTurnClassifier,
  createTurnClassifier,
} from '../src/main/services/discipline/classifier.ts';

const page = {
  id: 1,
  title: '注意力与带宽',
  body: '注意力是一种有限资源，带宽决定了同时处理的任务量。',
  source: '课程',
  status: 'reading',
  parseStatus: 'pending',
  teachingRoundCount: 0,
  messages: [
    { role: 'user', text: '我先前的想法。', requestId: 'u1' },
    { role: 'teacher', text: '你指什么？', requestId: 't1' },
    { role: 'user', text: '我不太懂。', requestId: 'u2' },
  ],
};

const createClassifier = (respond) => {
  const calls = [];

  const classifier = createTurnClassifier({
    configService: { resolveActive: async () => ({ ok: true, config: {} }) },
    completion: {
      async complete(messages, options) {
        calls.push({ messages, options });
        return respond(messages.length, calls.length);
      },
    },
  });

  return { classifier, calls };
};

const valid = (label = 'progress') =>
  JSON.stringify({ label, sameSubQuestion: true });

test('成功分类应透传 requestId#classify 并用紧凑预算', async () => {
  const { classifier, calls } = createClassifier(() => valid('not_understood'));
  const result = await classifier.classify({
    page,
    sessionGoal: '为什么注意力是有限资源？',
    userText: '嗯，懂了',
    requestId: 'req-1',
  });

  assert.deepEqual(result, {
    ok: true,
    classification: { label: 'not_understood', sameSubQuestion: true },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.maxTokens, 120);
  assert.equal(calls[0].options.requestId, 'req-1#classify');
  const userMessage = calls[0].messages.at(-1).content;

  assert.match(userMessage, /<latest_user_message>嗯，懂了</);
  assert.match(userMessage, /<session_goal>为什么注意力是有限资源？</);
  // 近 8 轮历史注入。
  assert.match(userMessage, /<turn role="teacher">你指什么？</);
});

test('契约非法应重试一次，第二次合法则成功（§5.3）', async () => {
  const { classifier, calls } = createClassifier((_messageCount, callIndex) =>
    callIndex === 1 ? '完全不是 JSON' : valid('objection'),
  );
  const result = await classifier.classify({
    page,
    sessionGoal: null,
    userText: '我在跟随你的思路',
    requestId: 'req-2',
  });

  assert.ok(result.ok);
  assert.equal(result.classification.label, 'objection');
  assert.equal(calls.length, 2);
  // 重试消息附在原始消息之后（照 guidance-planner 先例）。
  assert.equal(calls[1].messages.length, calls[0].messages.length + 1);
  assert.match(calls[1].messages.at(-1).content, /invalid/);
});

test('契约连续两次非法应降级且不再重试', async () => {
  const { classifier, calls } = createClassifier(
    () => '{"label":"unknown","sameSubQuestion":true}',
  );
  const result = await classifier.classify({
    page,
    sessionGoal: null,
    userText: '随便说说',
    requestId: 'req-3',
  });

  assert.deepEqual(result, { ok: false, errorCode: 'TEACHER_NO_RESPONSE' });
  assert.equal(calls.length, 2);
});

test('传输类失败不重试，直接返回降级结果（§5.3）', async () => {
  const { classifier, calls } = createClassifier(() => {
    throw new ProviderRequestError('PROVIDER_TIMEOUT');
  });
  const result = await classifier.classify({
    page,
    sessionGoal: null,
    userText: '继续',
    requestId: 'req-4',
  });

  assert.deepEqual(result, { ok: false, errorCode: 'PROVIDER_TIMEOUT' });
  assert.equal(calls.length, 1);
});

test('非 Provider 错误应归一为 TEACHER_NO_RESPONSE 且不重试', async () => {
  const { classifier, calls } = createClassifier(() => {
    throw new Error('网络炸了');
  });
  const result = await classifier.classify({
    page,
    sessionGoal: null,
    userText: '继续',
    requestId: 'req-5',
  });

  assert.deepEqual(result, { ok: false, errorCode: 'TEACHER_NO_RESPONSE' });
  assert.equal(calls.length, 1);
});

test('历史注入应截取近 8 轮并按轮截 120 字', async () => {
  const longPage = {
    ...page,
    messages: Array.from({ length: 14 }, (_, index) => ({
      role: index % 2 === 0 ? 'user' : 'teacher',
      text: `第 ${index} 轮：${'很长的内容'.repeat(40)}`,
      requestId: `r${index}`,
    })),
  };
  const { classifier, calls } = createClassifier(() => valid());
  await classifier.classify({
    page: longPage,
    sessionGoal: null,
    userText: '最新一条',
    requestId: 'req-6',
  });

  const userMessage = calls[0].messages.at(-1).content;
  const turnMatches = userMessage.match(/<turn role="/g) ?? [];

  assert.equal(turnMatches.length, 8);
  // 每轮截 120 字。
  assert.doesNotMatch(userMessage, /第 0 轮/);
  assert.match(userMessage, /第 13 轮/);
});

test('当前轮消息应从 recent_turns 排除，避免与 latest_user_message 重复（F2）', async () => {
  const pageWithCurrent = {
    ...page,
    messages: [
      ...page.messages,
      // beginTeacherTurn 已把当前用户消息落盘，requestId 与本轮相同。
      { role: 'user', text: '嗯，懂了', requestId: 'u-cur' },
    ],
  };
  const { classifier, calls } = createClassifier(() => valid('not_understood'));
  await classifier.classify({
    page: pageWithCurrent,
    sessionGoal: null,
    userText: '嗯，懂了',
    requestId: 'u-cur',
  });

  const userMessage = calls[0].messages.at(-1).content;

  // 修复前：本轮消息在 recent_turns 末项与 latest_user_message 各出现一次。
  assert.equal(userMessage.split('嗯，懂了').length - 1, 1);
  assert.match(userMessage, /<latest_user_message>嗯，懂了</);
  assert.doesNotMatch(userMessage, /<turn role="user">嗯，懂了</);
  // 历史消息不受影响。
  assert.match(userMessage, /<turn role="teacher">你指什么？</);

  // requestId 不匹配时（如重放/审计路径）不误删历史。
  const { classifier: other, calls: otherCalls } = createClassifier(() =>
    valid(),
  );
  await other.classify({
    page: pageWithCurrent,
    sessionGoal: null,
    userText: '嗯，懂了',
    requestId: 'other-request',
  });

  assert.equal(
    otherCalls[0].messages.at(-1).content.split('嗯，懂了').length - 1,
    2,
  );
});

test('mock 分类器应返回预置分类或模拟无 Provider 降级（§1.3/§6.6）', async () => {
  const preset = createMockTurnClassifier({
    label: 'restated_or_satisfied',
    sameSubQuestion: true,
  });
  const presetResult = await preset.classify({
    page,
    sessionGoal: null,
    userText: '懂了',
  });

  assert.ok(presetResult.ok);
  assert.equal(presetResult.classification.label, 'restated_or_satisfied');

  const degraded = createMockTurnClassifier();
  const degradedResult = await degraded.classify({
    page,
    sessionGoal: null,
    userText: '懂了',
  });

  assert.deepEqual(degradedResult, {
    ok: false,
    errorCode: 'PROVIDER_NOT_CONFIGURED',
  });
});
