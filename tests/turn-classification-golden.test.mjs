import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

/**
 * 金标夹具离线 schema 校验（技术方案 §5.4/§9.2，CI 可跑）：
 * ≥30 例、七分类各 ≥3、必含三例、id 唯一、字段非空。
 * 在线准确率（≥0.80，两档位）由批 4 的 tools/prompts/eval-classifier-live.mjs
 * 执行，不在 CI 断言范围。
 */
const fixture = JSON.parse(
  readFileSync(
    new URL('./fixtures/turn-classification-golden.json', import.meta.url),
    'utf8',
  ),
);

const LABELS = [
  'progress',
  'not_understood',
  'term_question',
  'objection',
  'explain_request',
  'restated_or_satisfied',
  'topic_change_request',
];

test('夹具结构：schemaVersion、≥30 例、字段非空、id 唯一', () => {
  assert.equal(fixture.schemaVersion, 1);
  assert.ok(Array.isArray(fixture.cases));
  assert.ok(
    fixture.cases.length >= 30,
    `用例数应 ≥30，实际 ${fixture.cases.length}`,
  );
  assert.ok(
    typeof fixture.description === 'string' && fixture.description.trim(),
  );
  // 批 2 校准状态必须显式标注，避免被误当作批 4 定稿。
  assert.match(fixture.calibration ?? '', /draft-batch2/);

  const ids = new Set();

  for (const item of fixture.cases) {
    assert.ok(item.id && !ids.has(item.id), `id 应唯一且非空：${item.id}`);
    ids.add(item.id);
    assert.ok(typeof item.source === 'string' && item.source.trim());
    assert.ok(typeof item.sessionGoal === 'string' && item.sessionGoal.trim());
    assert.ok(typeof item.noteExcerpt === 'string');
    assert.ok(Array.isArray(item.history));
    assert.ok(
      item.history.every(
        (turn) =>
          (turn.role === 'user' || turn.role === 'teacher') &&
          typeof turn.text === 'string',
      ),
    );
    assert.ok(typeof item.userText === 'string' && item.userText.trim());
  }
});

test('七分类各 ≥3 例', () => {
  const counts = new Map(
    LABELS.map((label) => [
      label,
      fixture.cases.filter((item) => item.expected.label === label).length,
    ]),
  );

  for (const [label, count] of counts) {
    assert.ok(count >= 3, `${label} 应 ≥3 例，实际 ${count}`);
  }
});

test('必含三例：#59 t8 异议、空洞应答、半对半错边界（§5.4）', () => {
  const byId = new Map(fixture.cases.map((item) => [item.id, item]));

  const t8 = byId.get('gold-013');

  assert.ok(t8, '应包含 #59 t8 异议/挫败例');
  assert.equal(t8.expected.label, 'objection');
  assert.ok(t8.userText.includes('我在跟随你的思路'));

  const hollow = byId.get('gold-005');

  assert.ok(hollow, '应包含「嗯/懂了」空洞应答例');
  assert.equal(hollow.expected.label, 'not_understood');
  assert.match(hollow.userText, /^[嗯懂了明白，,、\s]+$/);

  const halfRight = byId.get('gold-001');

  assert.ok(halfRight, '应包含半对半错边界例');
  assert.equal(halfRight.expected.label, 'progress');
  assert.ok(/不太确定|不确定/.test(halfRight.userText));
});

test('期望字段契约：label 合法、sameSubQuestion 布尔、explainKind 仅 explain_request 携带', () => {
  for (const item of fixture.cases) {
    const { expected } = item;

    assert.ok(
      LABELS.includes(expected.label),
      `${item.id} 的 label 非法：${expected.label}`,
    );
    assert.equal(typeof expected.sameSubQuestion, 'boolean');

    if (expected.label === 'explain_request') {
      assert.ok(
        expected.explainKind === 'direct' || expected.explainKind === 'teach',
        `${item.id} 的 explain_request 应带 direct/teach`,
      );
    } else {
      assert.equal(expected.explainKind, undefined);
    }

    if (expected.reason !== undefined) {
      assert.ok(expected.reason.length <= 120);
    }
  }
});
