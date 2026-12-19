import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DAY_BOUNDARY_MS,
  ENDPOINT_BUDGET_THRESHOLD,
  FALLBACK_TRIGGER_THRESHOLD,
  ENDPOINT_THRESHOLD,
  SINGLE_STUCK_POINT_LIMIT,
  createInitialDisciplineState,
  isConservative,
  parseDisciplineState,
  reduceTurn,
  serializeDisciplineState,
} from '../src/main/services/discipline/state.ts';

const NOW = 1_700_000_000_000;

const state = (overrides = {}) => ({
  ...createInitialDisciplineState(),
  // 默认视作「上一轮刚落盘」的状态，避免测试构造的中间态被 24h 过期清零。
  lastTurnAt: NOW,
  ...overrides,
});

const notUnderstood = (sameSubQuestion = true) => ({
  label: 'not_understood',
  sameSubQuestion,
});

/** §5.5-①：同一卡点连续 2 轮未理解 ⇒ 兜底触发（本轮即渲染兜底回合，T2→T3）。 */
test('同一卡点连续 2 轮未理解应触发兜底（T2/T3）', () => {
  const first = reduceTurn(
    state(),
    notUnderstood(true),
    NOW,
    null,
    '不知道，没想明白',
  );

  assert.equal(first.action, 'break_down');
  assert.equal(first.nextState.status, 'decomposing');
  assert.equal(first.nextState.stuckConsecutive, 1);
  assert.equal(first.nextState.stuckFocusText, '不知道，没想明白');
  assert.equal(first.nextState.fallbackUnresolved, 0);

  const second = reduceTurn(first.nextState, notUnderstood(true), NOW + 1);

  assert.equal(second.action, 'fallback');
  assert.equal(second.nextState.status, 'fallback_active');
  assert.equal(second.nextState.stuckConsecutive, FALLBACK_TRIGGER_THRESHOLD);
  assert.equal(second.nextState.fallbackUnresolved, 0);
  assert.equal(second.suggestClose, false);
  assert.equal(second.injectInstruction, true);
});

/** §5.5-②：兜底内再 2 轮未理解 ⇒ 终点；终点阈值＝兜底触发+2；兜底回合单独计数（T6/T7）。 */
test('兜底内再 2 轮未理解应触发终点（T6/T7）', () => {
  const fallback = reduceTurn(
    state({ status: 'fallback_active' }),
    notUnderstood(true),
    NOW,
    null,
    '还是不懂',
  );

  assert.equal(fallback.action, 'fallback');
  assert.equal(fallback.nextState.fallbackUnresolved, 1);
  assert.equal(fallback.nextState.status, 'fallback_active');

  const endpoint = reduceTurn(fallback.nextState, notUnderstood(true), NOW + 1);

  assert.equal(endpoint.action, 'endpoint');
  assert.equal(endpoint.nextState.status, 'after_endpoint');
  assert.equal(endpoint.nextState.endpointCount, 1);
  assert.equal(endpoint.nextState.stuckConsecutive, 0);
  assert.equal(endpoint.nextState.fallbackUnresolved, 0);
  assert.equal(endpoint.suggestClose, true);
  assert.equal(endpoint.closureAllowed, true);
  assert.equal(ENDPOINT_THRESHOLD, 2);
});

/** §5.5-③：术语提问/异议回合不计数、不重置（T9/T10）。 */
test('术语提问与异议回合不计数不重置（T9/T10）', () => {
  const stuck = state({
    status: 'decomposing',
    stuckConsecutive: 1,
    stuckFocusText: '旧卡点',
  });

  const clarify = reduceTurn(
    stuck,
    { label: 'term_question', sameSubQuestion: true },
    NOW,
  );

  assert.equal(clarify.action, 'clarify');
  assert.equal(clarify.nextState.status, 'decomposing');
  assert.equal(clarify.nextState.stuckConsecutive, 1);
  assert.equal(clarify.nextState.stuckFocusText, '旧卡点');

  const objection = reduceTurn(
    stuck,
    { label: 'objection', sameSubQuestion: true },
    NOW,
  );

  assert.equal(objection.action, 'acknowledge_objection');
  assert.equal(objection.nextState.stuckConsecutive, 1);
  assert.equal(objection.injectInstruction, true);
  assert.equal(objection.suggestClose, false);
});

/** §5.5-④：正常推进重置当前卡点计数（T1），兜底中证实跟上同样回单问推进（T5）。 */
test('正常推进应重置卡点计数（T1/T5）', () => {
  const progress = { label: 'progress', sameSubQuestion: true };

  const fromDecomposing = reduceTurn(
    state({
      status: 'decomposing',
      stuckConsecutive: 1,
      stuckFocusText: '卡点',
      degradedStreak: 1,
    }),
    progress,
    NOW,
  );

  assert.equal(fromDecomposing.action, 'advance');
  assert.equal(fromDecomposing.nextState.status, 'advancing');
  assert.equal(fromDecomposing.nextState.stuckConsecutive, 0);
  assert.equal(fromDecomposing.nextState.stuckFocusText, null);
  assert.equal(fromDecomposing.nextState.degradedStreak, 0);

  const fromFallback = reduceTurn(
    state({ status: 'fallback_active', fallbackUnresolved: 1 }),
    progress,
    NOW,
  );

  assert.equal(fromFallback.action, 'advance');
  assert.equal(fromFallback.nextState.status, 'advancing');
  assert.equal(fromFallback.nextState.fallbackUnresolved, 0);
});

/** §5.5-⑤：空洞应答计「未理解」（分类面判定；状态机按 not_understood 计数）。 */
test('空洞应答应按未理解计数（§2.5-①）', () => {
  const hollow = reduceTurn(
    state(),
    notUnderstood(true),
    NOW,
    null,
    '嗯，懂了',
  );

  assert.equal(hollow.action, 'break_down');
  assert.equal(hollow.nextState.stuckConsecutive, 1);
  assert.equal(hollow.nextState.stuckFocusText, '嗯，懂了');
});

/** §5.5-⑥：显式请求讲解跳级——direct ⇒ 终点、teach ⇒ 兜底，均跳过全部计轮（T12/T13）。 */
test('显式请求讲解应跳过计轮直入终点或兜底（T12/T13）', () => {
  const direct = reduceTurn(
    state({ stuckConsecutive: 1, stuckFocusText: '卡点' }),
    { label: 'explain_request', sameSubQuestion: true, explainKind: 'direct' },
    NOW,
  );

  assert.equal(direct.action, 'endpoint');
  assert.equal(direct.nextState.status, 'after_endpoint');
  assert.equal(direct.nextState.endpointCount, 1);
  assert.equal(direct.nextState.stuckConsecutive, 0);
  assert.equal(direct.suggestClose, true);

  const teach = reduceTurn(
    state({
      status: 'decomposing',
      stuckConsecutive: 1,
      stuckFocusText: '卡点',
    }),
    { label: 'explain_request', sameSubQuestion: true, explainKind: 'teach' },
    NOW,
  );

  assert.equal(teach.action, 'fallback');
  assert.equal(teach.nextState.status, 'fallback_active');
  // 跳过计轮：stuck 保持原值，兜底计数从 0 起算（§2.5-①）。
  assert.equal(teach.nextState.stuckConsecutive, 1);
  assert.equal(teach.nextState.fallbackUnresolved, 0);
});

/** §5.5-⑦：卡点切换丢弃旧计数重计（§2.5-③ 采纳简化，T4/T8）。 */
test('卡点切换应丢弃旧计数重计（T4/T8）', () => {
  const switchInDecomposing = reduceTurn(
    state({
      status: 'decomposing',
      stuckConsecutive: 1,
      stuckFocusText: '旧卡点',
    }),
    notUnderstood(false),
    NOW,
    null,
    '另一个概念我没懂',
  );

  assert.equal(switchInDecomposing.action, 'break_down');
  assert.equal(switchInDecomposing.nextState.status, 'decomposing');
  assert.equal(switchInDecomposing.nextState.stuckConsecutive, 1);
  assert.equal(
    switchInDecomposing.nextState.stuckFocusText,
    '另一个概念我没懂',
  );

  const switchInFallback = reduceTurn(
    state({
      status: 'fallback_active',
      stuckConsecutive: 2,
      fallbackUnresolved: 1,
      stuckFocusText: '旧卡点',
    }),
    notUnderstood(false),
    NOW,
    null,
    '换了个不懂的点',
  );

  assert.equal(switchInFallback.action, 'break_down');
  assert.equal(switchInFallback.nextState.status, 'decomposing');
  assert.equal(switchInFallback.nextState.stuckConsecutive, 1);
  assert.equal(switchInFallback.nextState.fallbackUnresolved, 0);
  assert.equal(SINGLE_STUCK_POINT_LIMIT, 4);
});

/** §5.5-⑧：降级禁收束＋计数冻结；连续 2 轮降级 ⇒ 保守模式；恢复后按冻结计数继续（T16/T17/T18）。 */
test('降级轮禁收束冻结计数，连续 2 轮进入保守模式（T16/T17/T18）', () => {
  const frozen = state({
    status: 'decomposing',
    stuckConsecutive: 1,
    stuckFocusText: '卡点',
    endpointCount: 2,
  });

  const first = reduceTurn(frozen, 'degraded', NOW);

  assert.equal(first.action, 'degraded_progress');
  assert.equal(first.suggestClose, false);
  assert.equal(first.closureAllowed, false);
  assert.equal(first.injectInstruction, false);
  // 计数冻结：不增不清。
  assert.equal(first.nextState.stuckConsecutive, 1);
  assert.equal(first.nextState.endpointCount, 2);
  assert.equal(first.nextState.degradedStreak, 1);
  assert.equal(isConservative(first.nextState), false);

  const second = reduceTurn(first.nextState, 'degraded', NOW + 1);

  assert.equal(second.action, 'conservative_fallback');
  assert.equal(second.suggestClose, false);
  assert.equal(second.closureAllowed, false);
  assert.equal(second.injectInstruction, true);
  assert.equal(second.nextState.degradedStreak, 2);
  assert.equal(isConservative(second.nextState), true);

  const third = reduceTurn(second.nextState, 'degraded', NOW + 2);

  assert.equal(third.action, 'conservative_fallback');
  assert.equal(third.nextState.degradedStreak, 3);

  // 分类恢复 ⇒ 退出保守模式，从冻结计数继续：stuck=1 + 未理解 ⇒ T3 兜底。
  const recovered = reduceTurn(
    second.nextState,
    notUnderstood(true),
    NOW + 3,
    null,
    '还是不懂',
  );

  assert.equal(recovered.action, 'fallback');
  assert.equal(recovered.nextState.degradedStreak, 0);
  assert.equal(recovered.nextState.stuckConsecutive, 2);
  assert.equal(recovered.nextState.status, 'fallback_active');
});

/** §5.5-⑨：会话终点次数 ≥3 ⇒ 下一次收束附建议换问题（C5 预算，budgetSuggestion 派生）。 */
test('终点次数达到 3 后下一次收束应附建议换问题（C5）', () => {
  const restated = { label: 'restated_or_satisfied', sameSubQuestion: true };

  const before = reduceTurn(state({ endpointCount: 2 }), restated, NOW);

  assert.equal(before.action, 'close_conventional');
  assert.equal(before.budgetSuggestion, false);

  const after = reduceTurn(
    state({ endpointCount: ENDPOINT_BUDGET_THRESHOLD }),
    restated,
    NOW,
  );

  assert.equal(after.action, 'close_conventional');
  assert.equal(after.budgetSuggestion, true);
  assert.equal(after.suggestClose, true);

  const endpointWithBudget = reduceTurn(
    state({
      status: 'fallback_active',
      fallbackUnresolved: 1,
      endpointCount: 3,
    }),
    notUnderstood(true),
    NOW,
  );

  assert.equal(endpointWithBudget.action, 'endpoint');
  assert.equal(endpointWithBudget.budgetSuggestion, true);

  // 推进轮永不携带预算建议（派生量只挂收束类动作）。
  const advance = reduceTurn(state({ endpointCount: 5 }), restated, NOW);

  assert.equal(advance.action, 'close_conventional');
  assert.equal(advance.budgetSuggestion, true);

  const plainAdvance = reduceTurn(
    state({ endpointCount: 5 }),
    {
      label: 'progress',
      sameSubQuestion: true,
    },
    NOW,
  );

  assert.equal(plainAdvance.action, 'advance');
  assert.equal(plainAdvance.budgetSuggestion, false);
  assert.equal(plainAdvance.suggestClose, false);
});

/** §5.5-⑩（§4 D5）：间隔 >24h 清连续计数与降级 streak，保留 endpointCount 与终点后状态。 */
test('24h 过期应清连续计数、保留累计（T18/D5）', () => {
  const stale = state({
    status: 'decomposing',
    stuckConsecutive: 1,
    fallbackUnresolved: 1,
    endpointCount: 3,
    stuckFocusText: '卡点',
    degradedStreak: 2,
    lastTurnAt: NOW,
  });

  // 恰好 24h 整：未超限，不触发过期（连续口径生效 → T3 兜底）。
  const withinBoundary = reduceTurn(
    stale,
    notUnderstood(true),
    NOW + DAY_BOUNDARY_MS,
  );

  assert.equal(withinBoundary.action, 'fallback');

  // 超过 24h：连续计数清零（降级 streak 也清），endpointCount 保留。
  const expired = reduceTurn(
    stale,
    notUnderstood(true),
    NOW + DAY_BOUNDARY_MS + 1,
  );

  assert.equal(expired.action, 'break_down');
  assert.equal(expired.nextState.status, 'decomposing');
  assert.equal(expired.nextState.stuckConsecutive, 1);
  assert.equal(expired.nextState.fallbackUnresolved, 0);
  assert.equal(expired.nextState.degradedStreak, 0);
  assert.equal(expired.nextState.endpointCount, 3);

  // after_endpoint 保留：过期不把已关闭的问题拉回推进。
  const closed = reduceTurn(
    state({
      status: 'after_endpoint',
      endpointCount: 1,
      lastTurnAt: NOW,
    }),
    { label: 'progress', sameSubQuestion: true },
    NOW + DAY_BOUNDARY_MS + 1,
  );

  assert.equal(closed.action, 'after_endpoint_reply');
  assert.equal(closed.nextState.status, 'after_endpoint');
});

/** §1.3「之后」：终点后内容类回合不再计数、不回单问推进（T15）。 */
test('终点后的内容类回合应按关闭态回应（T15）', () => {
  const closed = state({ status: 'after_endpoint', endpointCount: 1 });

  const reply = reduceTurn(closed, notUnderstood(true), NOW);

  assert.equal(reply.action, 'after_endpoint_reply');
  assert.equal(reply.nextState.stuckConsecutive, 0);
  assert.equal(reply.nextState.endpointCount, 1);

  const progress = reduceTurn(
    closed,
    {
      label: 'progress',
      sameSubQuestion: true,
    },
    NOW,
  );

  assert.equal(progress.action, 'after_endpoint_reply');

  // 终点后「直接告知」（T12 any 行）仍生效：再次计终点次数。
  const direct = reduceTurn(
    closed,
    {
      label: 'explain_request',
      sameSubQuestion: true,
      explainKind: 'direct',
    },
    NOW,
  );

  assert.equal(direct.action, 'endpoint');
  assert.equal(direct.nextState.endpointCount, 2);
});

/** T14：请求转向＝新会话语义；卡点计数清零（endpointCount 按字段口径保留）。 */
test('请求转向应清卡点计数并确认换线（T14）', () => {
  const plan = reduceTurn(
    state({
      status: 'fallback_active',
      stuckConsecutive: 2,
      fallbackUnresolved: 1,
      stuckFocusText: '卡点',
      endpointCount: 2,
    }),
    { label: 'topic_change_request', sameSubQuestion: false },
    NOW,
  );

  assert.equal(plan.action, 'confirm_topic_change');
  assert.equal(plan.suggestClose, true);
  assert.equal(plan.closureAllowed, true);
  assert.equal(plan.nextState.stuckConsecutive, 0);
  assert.equal(plan.nextState.fallbackUnresolved, 0);
  assert.equal(plan.nextState.stuckFocusText, null);
  assert.equal(plan.nextState.endpointCount, 2);
  // 预算建议不进换线确认（派生量只挂 T11/T7/T12）。
  assert.equal(plan.budgetSuggestion, false);
});

/** 序列化/解析往返与严格校验（技术方案 §4.5）。 */
test('序列化解析往返，非法输入回初始态', () => {
  const full = state({
    status: 'fallback_active',
    stuckConsecutive: 2,
    fallbackUnresolved: 1,
    endpointCount: 3,
    stuckFocusText: '卡点原文',
    degradedStreak: 1,
    lastTurnAt: NOW,
  });

  assert.deepEqual(parseDisciplineState(serializeDisciplineState(full)), full);
  assert.deepEqual(parseDisciplineState(null), createInitialDisciplineState());
  assert.deepEqual(parseDisciplineState(''), createInitialDisciplineState());
  assert.deepEqual(
    parseDisciplineState('not-json'),
    createInitialDisciplineState(),
  );
  assert.deepEqual(parseDisciplineState('[]'), createInitialDisciplineState());
  assert.deepEqual(
    parseDisciplineState(
      JSON.stringify({ status: 'bogus', stuckConsecutive: 0 }),
    ),
    createInitialDisciplineState(),
  );
  assert.deepEqual(
    parseDisciplineState(JSON.stringify({ ...full, stuckConsecutive: -1 })),
    createInitialDisciplineState(),
  );
  assert.deepEqual(
    parseDisciplineState(JSON.stringify({ ...full, stuckFocusText: 42 })),
    createInitialDisciplineState(),
  );
});

/** 初始态与保守派生的基础口径。 */
test('初始态为推进态且非保守', () => {
  const initial = createInitialDisciplineState();

  assert.equal(initial.status, 'advancing');
  assert.equal(initial.lastTurnAt, 0);
  assert.equal(isConservative(initial), false);
  assert.equal(isConservative(state({ degradedStreak: 2 })), true);
});
