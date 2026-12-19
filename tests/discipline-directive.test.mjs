import assert from 'node:assert/strict';
import test from 'node:test';
import { PROMPT_CATALOG } from '../src/main/prompts/catalog.ts';
import {
  buildMaintenanceTeacherMessages,
  buildTeacherMessages,
} from '../src/main/prompts/teacher-messages.ts';
import {
  BUDGET_SUGGESTION_TEXT,
  renderTurnDirective,
  resolveSessionGoal,
} from '../src/main/services/discipline/directive.ts';
import { createInitialDisciplineState } from '../src/main/services/discipline/state.ts';

const page = {
  id: 1,
  title: '注意力与带宽',
  body: '注意力是一种有限资源。',
  source: '课程',
  status: 'reading',
  parseStatus: 'pending',
  teachingRoundCount: 0,
  messages: [
    {
      role: 'teacher',
      text: '为什么注意力是有限资源？',
      requestId: 'guidance-open-1',
    },
    { role: 'user', text: '不知道', requestId: 'u1' },
  ],
};

const plan = (overrides = {}) => ({
  action: 'advance',
  nextState: createInitialDisciplineState(),
  sessionGoal: '为什么注意力是有限资源？',
  injectInstruction: false,
  budgetSuggestion: false,
  suggestClose: false,
  closureAllowed: false,
  classification: { label: 'progress', sameSubQuestion: true },
  ...overrides,
});

test('默认推进轮不应注入回合指令', () => {
  const directive = renderTurnDirective(PROMPT_CATALOG, plan());

  assert.equal(directive.instruction, null);
  assert.equal(directive.sessionGoal, '为什么注意力是有限资源？');
  assert.equal(directive.retryNote, undefined);
  assert.deepEqual(
    renderTurnDirective(PROMPT_CATALOG, plan({ action: 'break_down' })),
    directive,
  );
  assert.deepEqual(
    renderTurnDirective(PROMPT_CATALOG, plan({ action: 'clarify' })),
    directive,
  );
  assert.deepEqual(
    renderTurnDirective(PROMPT_CATALOG, plan({ action: 'degraded_progress' })),
    directive,
  );
});

test('兜底/保守兜底/终点/异议/收束/换线/终点后应渲染对应指令模板', () => {
  const cases = [
    ['fallback', '讲解兜底'],
    ['conservative_fallback', '讲解兜底'],
    ['endpoint', '这个问题我直接讲清楚'],
    ['acknowledge_objection', '承认'],
    ['close_conventional', '讨论可以结束'],
    ['confirm_topic_change', '换一个问题重新开始'],
    ['after_endpoint_reply', '已直接讲清并关闭'],
  ];

  for (const [action, marker] of cases) {
    const directive = renderTurnDirective(
      PROMPT_CATALOG,
      plan({
        action,
        injectInstruction: true,
        ...(action === 'endpoint' || action === 'close_conventional'
          ? { suggestClose: true, closureAllowed: true }
          : {}),
      }),
    );

    assert.ok(
      directive.instruction?.includes(marker),
      `${action} 应含模板标记`,
    );
    // 预算建议默认不注入。
    assert.ok(!directive.instruction.includes('换个问题重新开始？'));
  }
});

test('budgetSuggestion 句位应在触发时填入定死建议句（C5）', () => {
  const directive = renderTurnDirective(
    PROMPT_CATALOG,
    plan({
      action: 'endpoint',
      injectInstruction: true,
      budgetSuggestion: true,
      suggestClose: true,
      closureAllowed: true,
    }),
  );

  assert.ok(directive.instruction?.includes(BUDGET_SUGGESTION_TEXT));
  assert.equal(
    BUDGET_SUGGESTION_TEXT,
    '今天直接讲了不少——要不要换个问题重新开始？',
  );
});

test('违例重试应渲染 retryNote 并拼接违例说明', () => {
  const directive = renderTurnDirective(PROMPT_CATALOG, plan(), [
    'question_count: 回复包含 2 个问号，至多 1 问（[R3]）',
  ]);

  assert.ok(directive.retryNote?.includes('question_count'));
  assert.ok(directive.retryNote?.includes('[Rn]'));
});

test('resolveSessionGoal 应优先 guidance 生成的问题，退回开场/首条教师消息', () => {
  assert.equal(resolveSessionGoal(page), '为什么注意力是有限资源？');

  const openingOnly = {
    ...page,
    messages: [
      { role: 'teacher', text: '开场邀请句', requestId: 'opening' },
      { role: 'user', text: '嗯', requestId: 'u1' },
    ],
  };

  assert.equal(resolveSessionGoal(openingOnly), '开场邀请句');

  const plainTeacher = {
    ...page,
    messages: [
      { role: 'teacher', text: '老会话第一条', requestId: 't0' },
      { role: 'user', text: '好', requestId: 'u0' },
    ],
  };

  assert.equal(resolveSessionGoal(plainTeacher), '老会话第一条');

  const noTeacher = {
    ...page,
    messages: [{ role: 'user', text: '嗨', requestId: 'u9' }],
  };

  assert.equal(resolveSessionGoal(noTeacher), null);
});

test('goalPreamble 应转义会话目标中的标记字符（F6）', () => {
  const messages = buildTeacherMessages(
    {
      page,
      userText: '不知道',
      discipline: { sessionGoal: '为什么会<变硬>&呢？', instruction: null },
    },
    PROMPT_CATALOG,
  );

  const block = messages.at(-1).content;

  assert.match(block, /为什么会&lt;变硬&gt;&amp;呢？/);
  assert.ok(!block.includes('<变硬>'));
  assert.ok(!block.includes('&呢'));
});

test('ask 模式注入块应位于消息最末尾，resume/maintenance 不消费', () => {
  const messages = buildTeacherMessages(
    {
      page,
      userText: '不知道',
      discipline: {
        sessionGoal: '为什么注意力是有限资源？',
        instruction: PROMPT_CATALOG.teacher.turnDirectives.fallback.replaceAll(
          '{{budgetSuggestion}}',
          '',
        ),
      },
    },
    PROMPT_CATALOG,
  );

  const last = messages.at(-1);

  assert.equal(last.role, 'system');
  assert.match(last.content, /唯一目标是帮用户理解/);
  assert.match(last.content, /讲解兜底/);
  // 用户正文保持纯净：最新用户消息在注入块之前。
  const lastUserIndex = messages.map((m) => m.role).lastIndexOf('user');

  assert.ok(lastUserIndex < messages.length - 1);

  const resumeMessages = buildTeacherMessages(
    {
      page,
      userText: '继续',
      contextPage: { ...page, id: 2, title: '上下文页' },
      discipline: {
        sessionGoal: '为什么注意力是有限资源？',
        instruction: '兜底',
      },
    },
    PROMPT_CATALOG,
  );

  assert.ok(
    resumeMessages.every((message) => !message.content.includes('讲解兜底')),
  );

  const maintenanceMessages = buildMaintenanceTeacherMessages(
    {
      page,
      userText: '改了一下笔记',
      maintenanceKind: 'edit',
      discipline: {
        sessionGoal: '为什么注意力是有限资源？',
        instruction: '兜底',
      },
    },
    PROMPT_CATALOG,
  );

  assert.ok(
    maintenanceMessages.every(
      (message) => !message.content.includes('讲解兜底'),
    ),
  );
});
