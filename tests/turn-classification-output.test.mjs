import assert from 'node:assert/strict';
import test from 'node:test';
import {
  TurnClassificationError,
  parseTurnClassificationOutput,
} from '../src/main/services/validators/turn-classification.ts';

test('应解析合法七分类输出', () => {
  const labels = [
    'progress',
    'not_understood',
    'term_question',
    'objection',
    'explain_request',
    'restated_or_satisfied',
    'topic_change_request',
  ];

  for (const label of labels) {
    const parsed = parseTurnClassificationOutput(
      JSON.stringify({
        label,
        sameSubQuestion: true,
        ...(label === 'explain_request' ? { explainKind: 'teach' } : {}),
      }),
    );

    assert.equal(parsed.label, label);
    assert.equal(parsed.sameSubQuestion, true);
    assert.equal(
      parsed.explainKind,
      label === 'explain_request' ? 'teach' : undefined,
    );
  }
});

test('explain_request 应携带 explainKind，其余标签可省略', () => {
  const parsed = parseTurnClassificationOutput(
    JSON.stringify({
      label: 'explain_request',
      sameSubQuestion: false,
      explainKind: 'direct',
    }),
  );

  assert.equal(parsed.explainKind, 'direct');
});

test('应容忍代码围栏并剥离噪声文本', () => {
  const parsed = parseTurnClassificationOutput(
    '```json\n{"label":"objection","sameSubQuestion":true,"reason":"抗议"}\n```',
  );

  assert.equal(parsed.label, 'objection');
  assert.equal(parsed.reason, '抗议');
});

test('应截断超长 reason', () => {
  const parsed = parseTurnClassificationOutput(
    JSON.stringify({
      label: 'progress',
      sameSubQuestion: true,
      reason: 'x'.repeat(200),
    }),
  );

  assert.equal(parsed.reason.length, 120);
});

test('枚举外 label 应抛契约错误', () => {
  assert.throws(
    () =>
      parseTurnClassificationOutput(
        JSON.stringify({ label: 'confused', sameSubQuestion: true }),
      ),
    TurnClassificationError,
  );
});

test('缺失或非布尔 sameSubQuestion 应抛契约错误（§5.3 必填布尔）', () => {
  assert.throws(
    () => parseTurnClassificationOutput(JSON.stringify({ label: 'progress' })),
    TurnClassificationError,
  );
  assert.throws(
    () =>
      parseTurnClassificationOutput(
        JSON.stringify({ label: 'progress', sameSubQuestion: 'yes' }),
      ),
    TurnClassificationError,
  );
});

test('explain_request 缺 explainKind 应抛契约错误', () => {
  assert.throws(
    () =>
      parseTurnClassificationOutput(
        JSON.stringify({ label: 'explain_request', sameSubQuestion: true }),
      ),
    TurnClassificationError,
  );
});

test('非法 explainKind 应抛契约错误', () => {
  assert.throws(
    () =>
      parseTurnClassificationOutput(
        JSON.stringify({
          label: 'term_question',
          sameSubQuestion: true,
          explainKind: 'maybe',
        }),
      ),
    TurnClassificationError,
  );
});

test('非 JSON、无对象与损坏 JSON 应抛契约错误', () => {
  assert.throws(
    () => parseTurnClassificationOutput('不是 JSON'),
    TurnClassificationError,
  );
  assert.throws(
    () => parseTurnClassificationOutput('{"label": broken}'),
    TurnClassificationError,
  );
  assert.throws(
    () => parseTurnClassificationOutput('[]'),
    TurnClassificationError,
  );
});
