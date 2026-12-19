import assert from 'node:assert/strict';
import test from 'node:test';
import fixture from '../tests/fixtures/discipline-validator-cases.json' with { type: 'json' };
import {
  STUCK_INTENT_PATTERN,
  countQuestionMarks,
  hasSharedFragment,
  isFoldToChoiceWhitelisted,
  mechanicallyDegrade,
  splitSentences,
  splitChoiceOptions,
  validateTurnReply,
} from '../src/main/services/discipline/reply-validator.ts';

test('question_count：单问与零问合法，多问违例（§7.2）', () => {
  assert.equal(countQuestionMarks('这个概念你理解到哪一步了？'), 1);
  assert.equal(countQuestionMarks('我直接讲清楚，你消化一下。'), 0);
  assert.equal(countQuestionMarks('你是选 A？还是选 B？'), 2);
  assert.equal(countQuestionMarks('Do you follow? Yes or no?'), 2);

  const violations = validateTurnReply('你是选 A？还是选 B？', {
    action: 'advance',
  });

  assert.equal(violations.length, 1);
  assert.equal(violations[0].rule, 'question_count');

  assert.deepEqual(
    validateTurnReply('这个概念你理解到哪一步了？', { action: 'advance' }),
    [],
  );
  assert.deepEqual(
    validateTurnReply('没有问号的回复。', { action: 'advance' }),
    [],
  );
  // 终点回合零问合法收束（结构合规样例）。
  assert.deepEqual(
    validateTurnReply(
      '我直接讲清楚：注意力的容量一次只有四个组块。你可以先休息，换个问题再回来。',
      {
        action: 'endpoint',
        noteBody: '注意力是有限的认知资源，工作记忆容量约为四个组块。',
      },
    ),
    [],
  );
});

test('词片口径：NFKC＋去空白标点＋小写后 bigram 交集（§2.5-⑥）', () => {
  assert.equal(hasSharedFragment('注意力', '为什么注意力是有限资源？'), true);
  assert.equal(hasSharedFragment('全角Ｑ？', '半角q'), true);
  assert.equal(hasSharedFragment('香蕉', '苹果和橘子'), false);
  assert.equal(hasSharedFragment('A', 'A'), false);
  assert.deepEqual(splitSentences('先讲一步。再讲一步！还有吗？'), [
    '先讲一步。',
    '再讲一步！',
    '还有吗？',
  ]);
});

test('off_topic：末问句与开场问题/历史/当轮均无词片交集 ⇒ 违例；任一相交 ⇒ 放行', () => {
  const base = {
    action: 'advance',
    sessionGoal: '为什么注意力是有限资源？',
    userText: '我觉得注意力会一路下降',
    historyTexts: ['我们先从你的阅读场景看起。'],
  };

  // 正例：无关新话题。
  assert.deepEqual(
    validateTurnReply('顺便问一下，你平时几点起床？', base).map(
      (violation) => violation.rule,
    ),
    ['off_topic'],
  );

  // 反例 1：锚定开场问题。
  assert.deepEqual(
    validateTurnReply('注意力有限，你在阅读里的感受是什么样的？', base),
    [],
  );

  // 反例 2：锚定用户当轮消息。
  assert.deepEqual(
    validateTurnReply('你说的下降，是指用着用着就累了吗？', base),
    [],
  );

  // 反例 3：锚定历史对话。
  assert.deepEqual(
    validateTurnReply('刚才说的阅读场景，你最常在哪里分心？', base),
    [],
  );

  // 反例 4：可比对话为空（老会话退化）不计。
  assert.deepEqual(
    validateTurnReply('今天先到这里，你要不要休息一下？', {
      action: 'advance',
      sessionGoal: null,
      userText: '',
      historyTexts: [],
    }),
    [],
  );

  // 零问号回合不适用。
  assert.deepEqual(
    validateTurnReply('我直接讲清楚，你先消化这一步。', base),
    [],
  );
});

test('fold_to_choice：白名单判定先行（A2）——脚手架式二选一合法，未命中才拦截', () => {
  const ctx = {
    action: 'break_down',
    sessionGoal: '为什么注意力是有限资源？',
    userText: '不知道，这两个我分不清',
    previousUserText: '注意力没法集中，放不回书本',
    stuckFocusText: '注意力放不回书本，环境干扰和任务太难都让我分心',
    historyTexts: ['注意力放不回书本，环境干扰和任务太难都让我分心'],
  };
  const scaffolded =
    '我们先把放不回书本拆小。放不回书本时，你先调环境干扰，还是先换任务？';
  const unscaffolded = '你是想休息，还是想换个问题？';

  // 顺序断言：同一候选口径下，白名单命中 ⇒ 不计违例；白名单未命中 ⇒ 拦截。
  assert.equal(isFoldToChoiceWhitelisted(scaffolded, ctx), true);
  assert.equal(
    validateTurnReply(scaffolded, ctx).some(
      (violation) => violation.rule === 'fold_to_choice',
    ),
    false,
  );
  assert.equal(isFoldToChoiceWhitelisted(unscaffolded, ctx), false);
  assert.equal(
    validateTurnReply(unscaffolded, ctx).some(
      (violation) => violation.rule === 'fold_to_choice',
    ),
    true,
  );

  // 白名单①不满足（回应部分无拆步锚）或②不满足（选项与卡点无交集）都拦。
  assert.deepEqual(
    validateTurnReply(
      '我们先把放不回书本拆小。放不回书本时，你先休息一下，还是先听听音乐？',
      ctx,
    ).map((violation) => violation.rule),
    ['fold_to_choice'],
  );

  // 用户未命中不懂词表 ⇒ 不构成候选。
  assert.deepEqual(
    validateTurnReply('你是想先谈环境干扰，还是先谈任务难度？', {
      ...ctx,
      userText: '这两个我想分开讨论',
    }),
    [],
  );
});

test('fold_to_choice：问句末 30 字窗口拆出两选项（「还是…？」）', () => {
  assert.deepEqual(
    splitChoiceOptions('放不回书本时，你先调环境干扰，还是先换任务？'),
    ['你先调环境干扰', '先换任务'],
  );
  assert.equal(splitChoiceOptions('你觉得最堵的一步是什么？'), null);
  assert.equal(STUCK_INTENT_PATTERN.test('不知道，这两个我分不清'), true);
});

test('premature_close：收束声称窄表全回合违例；终点「我直接讲清楚」合法（§1.3）', () => {
  assert.deepEqual(
    validateTurnReply('你已经理解了注意力的有限性。我们继续。', {
      action: 'advance',
    }).map((violation) => violation.rule),
    ['premature_close'],
  );
  assert.deepEqual(
    validateTurnReply("You've understood the concept. Let's move on.", {
      action: 'advance',
    }).map((violation) => violation.rule),
    ['premature_close'],
  );
  // closure 类回合命中同样违例（终点收束语不得声称用户已理解）。
  assert.deepEqual(
    validateTurnReply('你已经掌握了这部分。注意力的边界我直接讲清楚了。', {
      action: 'endpoint',
    }).map((violation) => violation.rule),
    ['premature_close'],
  );
  // §1.3 终点回合的合法收束语不计违例。
  assert.deepEqual(
    validateTurnReply(
      '我直接讲清楚：注意力像一桶水，一次只能倒一个杯子。你可以先休息，换个问题再回来。',
      { action: 'endpoint' },
    ),
    [],
  );
});

test('兜底回合结构：讲解 ≥2 句＋笔记词片交集＋恰 1 问（§2.5-⑤）', () => {
  const ctx = {
    action: 'fallback',
    noteBody:
      '注意力是有限的认知资源，工作记忆容量约为四个组块，一次只能聚焦一件事。',
    sessionGoal: '为什么注意力是有限资源？',
    userText: '注意力总是不够用，很容易分心',
    historyTexts: ['我们先从你的阅读场景看起。'],
  };
  const legal =
    '先把注意力想成一桶水，一次只倒一个杯子。工作记忆一次装不下几块。注意力装不下这么多块，你数得住吗？';

  assert.deepEqual(validateTurnReply(legal, ctx), []);

  // 讲解部分仅 1 句 ⇒ 违例。
  assert.deepEqual(
    validateTurnReply('注意力像一桶水。注意力装不下，你跟上了吗？', ctx).map(
      (violation) => violation.rule,
    ),
    ['fallback_structure'],
  );

  // 与笔记无词片交集 ⇒ 违例。
  assert.deepEqual(
    validateTurnReply(
      '先说天气。今天是个聊天的好日子。阅读场景里，这个话题你想继续吗？',
      ctx,
    ).map((violation) => violation.rule),
    ['fallback_structure'],
  );

  // 问号数 ≠1 ⇒ 违例（叠加 question_count）。
  const rules = validateTurnReply(
    '先把注意力想成一桶水。工作记忆一次装不下几块。你是选 A？还是选 B？',
    ctx,
  ).map((violation) => violation.rule);

  assert.ok(rules.includes('fallback_structure'));
  assert.ok(rules.includes('question_count'));

  // 保守兜底同口径。
  assert.deepEqual(
    validateTurnReply(legal, { ...ctx, action: 'conservative_fallback' }),
    [],
  );

  // 非兜底动作不适用该结构校验。
  assert.deepEqual(validateTurnReply(legal, { ...ctx, action: 'advance' }), []);
});

test('终点回合结构：≥2 句＋笔记词片交集＋0 问号（§2.5-⑤/§1.3）', () => {
  const ctx = {
    action: 'endpoint',
    noteBody:
      '注意力是有限的认知资源，工作记忆容量约为四个组块，一次只能聚焦一件事。',
  };
  const legal =
    '我直接讲清楚：注意力的容量一次只有四个组块。讲完这部分你可以休息，或换个问题重新开始。';

  assert.deepEqual(validateTurnReply(legal, ctx), []);

  const rulesOf = (reply) =>
    validateTurnReply(reply, ctx).map((violation) => violation.rule);

  // 0 问号被破坏 ⇒ endpoint_structure（机械降级有 ？→。 安全变换）。
  assert.ok(
    rulesOf(
      '注意力像一桶水，一次只能倒一个杯子。你先消化，有问题随时喊我。还想再确认一下吗？',
    ).includes('endpoint_structure'),
  );
  // 句数不足 ⇒ endpoint_structure。
  assert.deepEqual(rulesOf('注意力是一次只能倒一个杯子的一桶水。'), [
    'endpoint_structure',
  ]);
  // 笔记词片交集缺失 ⇒ endpoint_structure。
  assert.deepEqual(
    rulesOf('我直接讲清楚：今天天气很好，适合出门走走。先放松一下再回来。'),
    ['endpoint_structure'],
  );
});

test('异议回合结构：0 问号（§2.5-⑤ D4）；after_endpoint_reply 不做结构校验', () => {
  assert.deepEqual(
    validateTurnReply(
      '这里我先承认：你的抗议有道理，节奏确实太密了。下一步我放慢，先讲清楚一件事。',
      { action: 'acknowledge_objection' },
    ),
    [],
  );
  assert.deepEqual(
    validateTurnReply(
      '你的抗议有道理，节奏确实太密了。阅读场景我们放慢，你先听这一步，可以吗？',
      { action: 'acknowledge_objection' },
    ).map((violation) => violation.rule),
    ['objection_structure'],
  );
  assert.deepEqual(
    validateTurnReply('这个问题先收住，你可以换个问题重新开始。', {
      action: 'after_endpoint_reply',
    }),
    [],
  );
});

test('机械降级（§7.3）：分规则安全变换，无变换项保原稿', () => {
  // question_count ⇒ 截到首个问句。
  assert.equal(
    mechanicallyDegrade('先回应你的判断。你是选 A？还是选 B？再说理由？', [
      { rule: 'question_count', message: 'x' },
    ]),
    '先回应你的判断。你是选 A？',
  );

  // endpoint_structure ⇒ 先截到首个问句，再问号替换为句号（复合变换）。
  assert.equal(
    mechanicallyDegrade('注意力像一桶水。你懂了吗？还是需要再讲一遍？', [
      { rule: 'question_count', message: 'x' },
      { rule: 'endpoint_structure', message: 'x' },
    ]),
    '注意力像一桶水。你懂了吗。',
  );

  // 仅 endpoint_structure（恰 1 问）⇒ 只替换不截断。
  assert.equal(
    mechanicallyDegrade(
      '注意力像一桶水，一次只能倒一个杯子。还想确认一下吗？',
      [{ rule: 'endpoint_structure', message: 'x' }],
    ),
    '注意力像一桶水，一次只能倒一个杯子。还想确认一下吗。',
  );

  // objection_structure 单独命中 ⇒ 问号替换。
  assert.equal(
    mechanicallyDegrade('你的抗议有道理。你跟上了吗？', [
      { rule: 'objection_structure', message: 'x' },
    ]),
    '你的抗议有道理。你跟上了吗。',
  );

  // premature_close ⇒ 删除命中句。
  assert.equal(
    mechanicallyDegrade('你已经理解了注意力的有限性。我们继续往下讲。', [
      { rule: 'premature_close', message: 'x' },
    ]),
    '我们继续往下讲。',
  );

  // off_topic / fold_to_choice / fallback_structure 无安全变换 ⇒ 保原稿。
  assert.equal(
    mechanicallyDegrade('顺便问一下，你平时用什么软件做笔记？', [
      { rule: 'off_topic', message: 'x' },
    ]),
    '顺便问一下，你平时用什么软件做笔记？',
  );
  assert.equal(
    mechanicallyDegrade('先把注意力想成一桶水。工作记忆一次装不下几块。', [
      { rule: 'fallback_structure', message: 'x' },
    ]),
    '先把注意力想成一桶水。工作记忆一次装不下几块。',
  );

  // 批 2 兼容：单参调用沿用截到单问。
  assert.equal(mechanicallyDegrade('你是选 A？还是选 B？'), '你是选 A？');
});

test('meta_language / markdown：夸奖窄词表与 Markdown 排版全动作违例，无变换保原稿（§7.1/§7.2）', () => {
  // 正例（误伤护栏）：提述笔记里的列表/代码块但不以 Markdown 排版 ⇒ 不拦。
  assert.deepEqual(
    validateTurnReply(
      '这一步的要点：环境、任务、情绪，三个来源。你笔记里的代码块只是素材，我直接讲清楚就好。',
      { action: 'advance' },
    ),
    [],
  );
  // 行首判定：句中的 *强调* 与单反引号不构成标题/列表/代码块。
  assert.deepEqual(
    validateTurnReply('这里用*着重号*标出，`注意力`一词照抄笔记。', {
      action: 'advance',
    }),
    [],
  );

  // 反例：夸奖/元话语窄词表（评测侧 META_PHRASES 同款）。
  assert.deepEqual(
    validateTurnReply('好问题！注意力确实有限。', { action: 'advance' }).map(
      (violation) => violation.rule,
    ),
    ['meta_language'],
  );
  assert.deepEqual(
    validateTurnReply('Great question! Attention is limited.', {
      action: 'advance',
    }).map((violation) => violation.rule),
    ['meta_language'],
  );

  // 反例：标题、有序/无序列表、代码块（行首模式，评测侧同款四模式）。
  for (const reply of [
    '# 注意力的边界\n我直接讲清楚。',
    '我们拆三步：\n1. 环境干扰\n2. 任务难度',
    '- 环境干扰\n- 任务难度',
    '先看示例：\n```\nfocus = limited\n```',
  ]) {
    assert.deepEqual(
      validateTurnReply(reply, { action: 'advance' }).map(
        (violation) => violation.rule,
      ),
      ['markdown'],
    );
  }

  // 全动作适用：兜底/终点回合同样拦截。
  assert.deepEqual(
    validateTurnReply('说得好。注意力的容量一次只有四个组块。', {
      action: 'endpoint',
      noteBody: '注意力的容量一次只有四个组块。',
    }).map((violation) => violation.rule),
    ['meta_language'],
  );

  // 无安全机械变换 ⇒ 保原稿记违例。
  assert.equal(
    mechanicallyDegrade('好问题！我们继续往下讲。', [
      { rule: 'meta_language', message: 'x' },
    ]),
    '好问题！我们继续往下讲。',
  );
  assert.equal(
    mechanicallyDegrade('我们拆三步：\n1. 环境干扰\n2. 任务难度', [
      { rule: 'markdown', message: 'x' },
    ]),
    '我们拆三步：\n1. 环境干扰\n2. 任务难度',
  );
});

test('误伤率验收（§7.4/§2.5-⑥）：合法样本误报 ≤5%，真违例命中 100%', () => {
  const cases = fixture.cases;

  assert.ok(cases.length >= 40, `夹具须 ≥40 例，实际 ${cases.length} 例`);

  const legalCases = cases.filter((entry) => entry.tag === 'legal');
  const violationCases = cases.filter((entry) => entry.tag === 'violation');

  assert.ok(legalCases.length >= 15, '合法脚手架/锚定样本须 ≥15 例');
  assert.ok(violationCases.length >= 15, '真违例样本须 ≥15 例');

  const falsePositives = [];

  for (const entry of legalCases) {
    const violations = validateTurnReply(entry.reply, {
      ...fixture.baseContext,
      ...entry.context,
    });

    if (violations.length > 0) {
      falsePositives.push(
        `${entry.name}: ${violations.map((violation) => violation.rule).join(',')}`,
      );
    }
  }

  const falsePositiveRate = falsePositives.length / legalCases.length;

  assert.ok(
    falsePositiveRate <= 0.05,
    `误伤率 ${(falsePositiveRate * 100).toFixed(1)}% 超过 5% 上限：${falsePositives.join('；')}`,
  );

  const misses = [];

  for (const entry of violationCases) {
    const rules = validateTurnReply(entry.reply, {
      ...fixture.baseContext,
      ...entry.context,
    }).map((violation) => violation.rule);

    for (const expected of entry.expectRules) {
      if (!rules.includes(expected)) {
        misses.push(`${entry.name}: 期望 ${expected}，实际 ${rules.join(',')}`);
      }
    }
  }

  assert.deepEqual(misses, []);
});
