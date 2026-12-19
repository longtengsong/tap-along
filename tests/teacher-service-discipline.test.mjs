import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  allocateDatabasePath,
  closeDatabase,
  openDatabase,
} from '../src/main/db/client.ts';
import { PagesRepository } from '../src/main/db/pages.ts';
import { createTurnDiscipline } from '../src/main/services/discipline/coordinator.ts';
import { mechanicallyDegrade } from '../src/main/services/discipline/reply-validator.ts';
import { parseDisciplineState } from '../src/main/services/discipline/state.ts';
import { TeacherService } from '../src/main/services/teacher.ts';

const createEnvironment = async (t, { classify } = {}) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'tap-along-svc-'));
  const db = openDatabase(allocateDatabasePath(directory));
  const repository = new PagesRepository(db);

  t.after(async () => {
    closeDatabase(db);
    await rm(directory, { recursive: true, force: true });
  });

  const classifierCalls = [];
  const classifier = {
    async classify(input) {
      classifierCalls.push(input);

      return classify
        ? classify(classifierCalls.length, input)
        : {
            ok: true,
            classification: { label: 'progress', sameSubQuestion: true },
          };
    },
  };
  const inspectorRecords = [];
  const inspector = {
    recordDiscipline(requestId, discipline) {
      inspectorRecords.push({ requestId, discipline });
    },
  };
  const page = repository.create('注意力是有限资源。', '课程', {
    text: '为什么注意力是有限资源？',
    requestId: 'opening',
  });
  const coordinator = createTurnDiscipline({ classifier, repository });

  return {
    directory,
    db,
    repository,
    page,
    classifierCalls,
    inspector,
    inspectorRecords,
    coordinator,
  };
};

const createGenerator = (script) => {
  const calls = [];

  return {
    calls,
    generator: async function* (input) {
      calls.push(input);
      const reply =
        typeof script === 'function' ? script(calls.length, input) : script;
      const characters = Array.from(reply);

      for (let index = 0; index < characters.length; index += 3) {
        await new Promise((resolve) => setTimeout(resolve, 1));
        yield characters.slice(index, index + 3).join('');
      }
    },
  };
};

const collectEvents = () => {
  const events = [];

  return { events, emit: (event) => events.push(event) };
};

const runTurn = async (service, page, userText, requestId, emit) => {
  const outcome = service.start({ pageId: page.id, userText, requestId }, emit);

  assert.equal(outcome.result.ok, true);
  return outcome.completion;
};

const readState = (repository, pageId) =>
  parseDisciplineState(repository.findDisciplineState(pageId));

test('reflect 轮应各调分类一次，裁决随回合推进，状态同事务落盘', async (t) => {
  const environment = await createEnvironment(t, {
    classify: () => ({
      ok: true,
      classification: { label: 'not_understood', sameSubQuestion: true },
    }),
  });
  // 回复锚定开场问题（off_topic 放行）：每轮恰好一次生成调用，calls 索引稳定。
  const { calls, generator } = createGenerator(
    '回应一部分。这一步注意力用在哪里？',
  );
  const service = new TeacherService(
    environment.repository,
    generator,
    undefined,
    environment.coordinator,
    environment.inspector,
  );
  const { events, emit } = collectEvents();

  const firstDone = await runTurn(
    service,
    environment.page,
    '不知道，没想明白',
    'u1',
    emit,
  );

  assert.equal(firstDone.ok, true);
  assert.equal(firstDone.suggestClose, false);
  assert.equal(environment.classifierCalls.length, 1);
  assert.equal(environment.classifierCalls[0].requestId, 'u1');
  assert.equal(calls[0].disciplinePlan.action, 'break_down');
  assert.equal(calls[0].disciplinePlan.sessionGoal, '为什么注意力是有限资源？');

  const stateAfterFirst = readState(
    environment.repository,
    environment.page.id,
  );

  assert.equal(stateAfterFirst.status, 'decomposing');
  assert.equal(stateAfterFirst.stuckConsecutive, 1);
  assert.equal(stateAfterFirst.stuckFocusText, '不知道，没想明白');

  const secondDone = await runTurn(
    service,
    environment.page,
    '还是不懂',
    'u2',
    emit,
  );

  assert.equal(secondDone.ok, true);
  assert.equal(environment.classifierCalls.length, 2);
  assert.equal(calls[1].disciplinePlan.action, 'fallback');
  assert.equal(calls[1].disciplinePlan.injectInstruction, true);

  const stateAfterSecond = readState(
    environment.repository,
    environment.page.id,
  );

  assert.equal(stateAfterSecond.status, 'fallback_active');
  assert.equal(stateAfterSecond.stuckConsecutive, 2);

  // chunk 事件两轮都正常转发（第一稿流式不受影响）。
  const chunkEvents = events.filter((event) => 'chunk' in event);

  assert.ok(chunkEvents.length > 0);
});

test('降级轮 suggestClose 恒 false 且压制收束启发式；两连降级进入保守模式', async (t) => {
  const environment = await createEnvironment(t, {
    classify: () => ({ ok: false, errorCode: 'PROVIDER_NOT_CONFIGURED' }),
  });
  const { calls, generator } = createGenerator('正常推进的回应。你在想什么？');
  const service = new TeacherService(
    environment.repository,
    generator,
    undefined,
    environment.coordinator,
    environment.inspector,
  );
  const { emit } = collectEvents();

  // 用户文本带明确收住意图（hasCloseIntent 命中），降级轮必须整体压制。
  const firstDone = await runTurn(
    service,
    environment.page,
    '先到这吧',
    'u1',
    emit,
  );

  assert.equal(firstDone.ok, true);
  assert.equal(firstDone.suggestClose, false);
  assert.equal(calls[0].disciplinePlan.action, 'degraded_progress');
  assert.equal(calls[0].disciplinePlan.closureAllowed, false);
  assert.deepEqual(
    readState(environment.repository, environment.page.id).degradedStreak,
    1,
  );
  assert.deepEqual(environment.inspectorRecords[0].discipline, {
    label: 'degraded',
    action: 'degraded_progress',
    degraded: true,
    stateSnapshot: environment.inspectorRecords[0].discipline.stateSnapshot,
  });

  const secondDone = await runTurn(
    service,
    environment.page,
    '够了',
    'u2',
    emit,
  );

  assert.equal(secondDone.suggestClose, false);
  assert.equal(calls[1].disciplinePlan.action, 'conservative_fallback');
  assert.equal(
    readState(environment.repository, environment.page.id).degradedStreak,
    2,
  );
});

test('research 轮应绕过分类器，仅刷新 lastTurnAt', async (t) => {
  const environment = await createEnvironment(t);
  const research = {
    async route() {
      return { mode: 'research', queries: ['注意力'] };
    },
    async search() {
      return [
        {
          source: {
            index: 1,
            title: '来源标题',
            url: 'https://example.com/a',
            domain: 'example.com',
          },
          snippet: '外部证据内容',
        },
      ];
    },
  };
  const { calls, generator } = createGenerator('联网回答内容 [1]。');
  const service = new TeacherService(
    environment.repository,
    generator,
    research,
    environment.coordinator,
    environment.inspector,
  );
  const { emit } = collectEvents();

  const done = await runTurn(
    service,
    environment.page,
    '帮我查查注意力',
    'u1',
    emit,
  );

  assert.equal(done.ok, true);
  assert.equal(done.mode, 'answer');
  // research 模式轮不进状态机：分类零调用。
  assert.equal(environment.classifierCalls.length, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].disciplinePlan, undefined);

  // 但活跃会话不被 24h 过期误清：lastTurnAt 已刷新。
  const touched = readState(environment.repository, environment.page.id);

  assert.ok(touched.lastTurnAt > 0);
});

test('违例重试流不应 emit chunk，done 事件以修复稿整体替换（§7.3）', async (t) => {
  const environment = await createEnvironment(t);
  const firstDraft = '第一稿回应。你是选 A？还是选 B？为什么？';
  // 修复稿锚定开场问题（off_topic 放行），单问，chain 断言聚焦重试机制本身。
  const fixedDraft = '注意力是有限的，你选哪一个？';
  const { calls, generator } = createGenerator((call) =>
    call === 1 ? firstDraft : fixedDraft,
  );
  const service = new TeacherService(
    environment.repository,
    generator,
    undefined,
    environment.coordinator,
    environment.inspector,
  );
  const { events, emit } = collectEvents();

  const done = await runTurn(
    service,
    environment.page,
    '我觉得是这样那样',
    'u1',
    emit,
  );

  assert.equal(done.ok, true);
  assert.equal(done.reply, fixedDraft);

  // chunk 只转发第 1 稿；修复稿不经流式出现（不拼接残影）。
  const chunkText = events
    .filter((event) => 'chunk' in event)
    .map((event) => event.chunk)
    .join('');

  assert.equal(chunkText, firstDraft);

  // 重试流独立 requestId（两稿均可审计），并携带违例说明。
  assert.equal(calls[1].requestId, 'u1#retry');
  assert.deepEqual(calls[1].disciplineViolations, [
    '回复包含 3 个问号，至多 1 问（[R3]）',
  ]);

  // 落盘的是修复稿。
  const persisted = environment.repository
    .findById(environment.page.id)
    .messages.filter((message) => message.role === 'teacher');

  assert.equal(persisted.at(-1).text, fixedDraft);
  assert.equal(
    environment.inspectorRecords[0].discipline.violations,
    undefined,
  );
  assert.notEqual(
    environment.inspectorRecords[0].discipline.mechanicallyDegraded,
    true,
  );
});

test('重试仍违例应机械降级截到单问，并记入请求记录', async (t) => {
  const environment = await createEnvironment(t);
  const violatingDraft = '你选 A？你选 B？还是都行？';
  const { generator } = createGenerator(() => violatingDraft);
  const service = new TeacherService(
    environment.repository,
    generator,
    undefined,
    environment.coordinator,
    environment.inspector,
  );
  const { emit } = collectEvents();

  const done = await runTurn(
    service,
    environment.page,
    '我觉得是这样那样',
    'u1',
    emit,
  );

  assert.equal(done.reply, mechanicallyDegrade(violatingDraft));
  assert.equal(done.reply, violatingDraft.split('？')[0] + '？');

  const record = environment.inspectorRecords[0].discipline;

  assert.equal(record.mechanicallyDegraded, true);
  // 批 3 起「还是选 B？」末问句无词片锚 ⇒ question_count＋off_topic 双违例。
  assert.equal(record.violations.length, 2);
  assert.match(record.violations[0], /question_count/);
  assert.match(record.violations[1], /off_topic/);
});

/** F1 回归证据：第 6 轮（≥CLOSE_ROUND_LIMIT）非降级轮 suggestClose 走启发式为 true。 */
test('第 6 轮 progress 分类下 suggestClose 走收束启发式为 true（F1）', async (t) => {
  const environment = await createEnvironment(t);
  const { calls, generator } = createGenerator('回应一部分。你想到哪一步了？');
  const service = new TeacherService(
    environment.repository,
    generator,
    undefined,
    environment.coordinator,
    environment.inspector,
  );
  const { emit } = collectEvents();

  // 直接把轮次推到 CLOSE_ROUND_LIMIT（6）：启发式 OR 条件的触发现场。
  environment.db
    .prepare('UPDATE pages SET teaching_round_count = 6 WHERE id = ?')
    .run(environment.page.id);

  const done = await runTurn(
    service,
    environment.page,
    '我觉得是这样那样',
    'u1',
    emit,
  );

  assert.equal(done.ok, true);
  assert.equal(environment.classifierCalls.length, 1);
  assert.equal(calls[0].disciplinePlan.action, 'advance');
  assert.equal(calls[0].disciplinePlan.suggestClose, false);
  assert.equal(calls[0].disciplinePlan.closureAllowed, false);
  // 非降级轮：启发式 OR 生效 → suggestClose=true（修复前该分支不可达）。
  assert.equal(done.suggestClose, true);
});

/** F1 回归证据：同页降级轮 suggestClose 恒 false（§2.5-④ 整体压制启发式）。 */
test('降级轮在第 6 轮启发式满足时仍应恒 false（F1）', async (t) => {
  const environment = await createEnvironment(t, {
    classify: () => ({ ok: false, errorCode: 'PROVIDER_NOT_CONFIGURED' }),
  });
  const { generator } = createGenerator('正常推进的回应。你在想什么？');
  const service = new TeacherService(
    environment.repository,
    generator,
    undefined,
    environment.coordinator,
    environment.inspector,
  );
  const { emit } = collectEvents();

  environment.db
    .prepare('UPDATE pages SET teaching_round_count = 6 WHERE id = ?')
    .run(environment.page.id);

  const done = await runTurn(
    service,
    environment.page,
    '我觉得是这样那样',
    'u1',
    emit,
  );

  assert.equal(done.ok, true);
  assert.equal(done.suggestClose, false);
});

/** F5 回归证据：裁决基础设施故障按降级处置（禁收束＋不落盘状态）。 */
test('状态读取故障应按降级处置：禁收束、状态不被合成态覆写（F5）', async (t) => {
  const environment = await createEnvironment(t);
  const { calls, generator } = createGenerator('正常推进的回应。你在想什么？');
  const brokenCoordinator = createTurnDiscipline({
    classifier: environment.classifier,
    repository: {
      findDisciplineState() {
        throw new Error('磁盘读取失败');
      },
    },
  });
  const service = new TeacherService(
    environment.repository,
    generator,
    undefined,
    brokenCoordinator,
    environment.inspector,
  );
  const { emit } = collectEvents();

  // 先落一个真实状态，验证故障轮不会把它覆写成合成初始态。
  const realState = JSON.stringify({
    status: 'decomposing',
    stuckConsecutive: 1,
    fallbackUnresolved: 0,
    endpointCount: 2,
    stuckFocusText: '卡点',
    degradedStreak: 0,
    lastTurnAt: 1_700_000_000_000,
  });

  environment.repository.completeTeacherTurn(
    environment.page.id,
    '占位回应？',
    false,
    'seed-1',
    realState,
  );

  const done = await runTurn(service, environment.page, '先到这吧', 'u1', emit);

  assert.equal(done.ok, true);
  // 修复前：infra 异常退回无纪律路径，启发式 suggestClose=true（方向反保守）。
  assert.equal(done.suggestClose, false);
  assert.equal(calls[0].disciplinePlan.action, 'degraded_progress');
  // 真实状态保持原样（不落盘合成态即冻结）。
  assert.equal(
    environment.repository.findDisciplineState(environment.page.id),
    realState,
  );
  // 审计记录降级但无合成快照。
  assert.equal(environment.inspectorRecords[0].discipline.label, 'degraded');
  assert.equal(
    environment.inspectorRecords[0].discipline.stateSnapshot,
    undefined,
  );
});

/** F8 回归证据：重试流为空时第一稿必须套机械变换。 */
test('重试流为空应对第一稿机械降级截到单问（F8）', async (t) => {
  const environment = await createEnvironment(t);
  const firstDraft = '第一稿回应。你是选 A？还是选 B？为什么？';
  const { generator } = createGenerator((call) =>
    call === 1 ? firstDraft : '',
  );
  const service = new TeacherService(
    environment.repository,
    generator,
    undefined,
    environment.coordinator,
    environment.inspector,
  );
  const { emit } = collectEvents();

  const done = await runTurn(
    service,
    environment.page,
    '我觉得是这样那样',
    'u1',
    emit,
  );

  assert.equal(done.ok, true);
  // 修复前：第一稿（3 个问号）原样放行；修复后截到恰 1 问。
  assert.equal(done.reply, mechanicallyDegrade(firstDraft));
  assert.equal(done.reply, '第一稿回应。你是选 A？');

  const record = environment.inspectorRecords[0].discipline;

  assert.equal(record.mechanicallyDegraded, true);
  assert.equal(record.violations.length, 1);
  assert.match(record.violations[0], /question_count/);

  const persisted = environment.repository
    .findById(environment.page.id)
    .messages.filter((message) => message.role === 'teacher');

  assert.equal(persisted.at(-1).text, done.reply);
});

test('未装配纪律协调器时应维持既有行为（向后兼容）', async (t) => {
  const environment = await createEnvironment(t);
  const { calls, generator } = createGenerator('既有回复。你在想什么？');
  const service = new TeacherService(environment.repository, generator);
  const { emit } = collectEvents();

  const done = await runTurn(service, environment.page, '先到这吧', 'u1', emit);

  assert.equal(done.ok, true);
  // 既有收束启发式照旧生效。
  assert.equal(done.suggestClose, true);
  assert.equal(calls[0].disciplinePlan, undefined);
  assert.equal(environment.classifierCalls.length, 0);
  assert.equal(
    environment.repository.findDisciplineState(environment.page.id),
    null,
  );
});

test('coordinator.inspect 应先白名单后拦截并产出机械降级稿（§7.2/§7.3）', async (t) => {
  const environment = await createEnvironment(t);
  const coordinator = environment.coordinator;
  const ctx = {
    action: 'break_down',
    sessionGoal: '为什么注意力是有限资源？',
    noteBody: environment.page.body,
    userText: '不知道，这两个我分不清',
    previousUserText: '注意力没法集中，放不回书本',
    stuckFocusText: '注意力放不回书本，环境干扰和任务太难都让我分心',
    historyTexts: ['注意力放不回书本，环境干扰和任务太难都让我分心'],
  };

  // 白名单先行：脚手架式单步二选一不计 fold_to_choice。
  const whitelisted = coordinator.inspect({
    reply:
      '我们先把放不回书本拆小。放不回书本时，你先调环境干扰，还是先换任务？',
    ctx,
  });

  assert.deepEqual(whitelisted.violations, []);
  assert.equal(whitelisted.degradedReply.includes('还是先换任务？'), true);
  assert.equal(whitelisted.mechanicallyDegraded, false);

  // 未过白名单 ⇒ 拦截；无安全变换 ⇒ 保原稿。
  const intercepted = coordinator.inspect({
    reply: '你是想休息，还是想换个问题？',
    ctx,
  });

  assert.deepEqual(
    intercepted.violations.map((violation) => violation.rule),
    ['off_topic', 'fold_to_choice'],
  );
  assert.equal(intercepted.degradedReply, '你是想休息，还是想换个问题？');
  assert.equal(intercepted.mechanicallyDegraded, false);

  // 有安全变换的复合违例：截到首个问句后问号替换为句号。
  const composed = coordinator.inspect({
    reply: '注意力像一桶水。你懂了吗？还是需要再讲一遍？',
    ctx: { ...ctx, action: 'endpoint' },
  });

  // 「还是需要再讲一遍？」残段同构成「还是…？」候选；白名单②缺选项 A ⇒ 拦截。
  assert.deepEqual(
    composed.violations.map((violation) => violation.rule),
    ['question_count', 'off_topic', 'fold_to_choice', 'endpoint_structure'],
  );
  assert.equal(composed.degradedReply, '注意力像一桶水。你懂了吗。');
  assert.equal(composed.mechanicallyDegraded, true);
});

test('终点回合问号应机械降级为句号并整体替换（§7.3 ？→。）', async (t) => {
  const environment = await createEnvironment(t, {
    classify: () => ({
      ok: true,
      classification: {
        label: 'explain_request',
        sameSubQuestion: true,
        explainKind: 'direct',
      },
    }),
  });
  const draft = '注意力像一桶水，一次只能倒一个杯子。还想确认一下吗？';
  const { calls, generator } = createGenerator(draft);
  const service = new TeacherService(
    environment.repository,
    generator,
    undefined,
    environment.coordinator,
    environment.inspector,
  );
  const { events, emit } = collectEvents();

  const done = await runTurn(
    service,
    environment.page,
    '别问了，直接讲完吧',
    'u1',
    emit,
  );

  assert.equal(done.ok, true);
  assert.equal(calls[0].disciplinePlan.action, 'endpoint');
  // 重试仍违例 ⇒ 机械降级：问号替换为句号（终点回合 0 问号）。
  assert.equal(
    done.reply,
    '注意力像一桶水，一次只能倒一个杯子。还想确认一下吗。',
  );
  assert.equal(
    environment.inspectorRecords[0].discipline.mechanicallyDegraded,
    true,
  );
  assert.ok(
    environment.inspectorRecords[0].discipline.violations.some((violation) =>
      violation.includes('endpoint_structure'),
    ),
  );
  assert.equal(
    environment.inspectorRecords[0].discipline.stateSnapshot.status,
    'after_endpoint',
  );

  const chunkText = events
    .filter((event) => 'chunk' in event)
    .map((event) => event.chunk)
    .join('');

  // 重试流不 emit chunk：UI 只见过第一稿。
  assert.equal(chunkText, draft);
});

test('机械降级轮应计入降级 streak 通道，两连降级进入保守模式（§7.3 接线）', async (t) => {
  const environment = await createEnvironment(t, {
    classify: (round) =>
      round === 1
        ? {
            ok: true,
            classification: { label: 'progress', sameSubQuestion: true },
          }
        : { ok: false, errorCode: 'PROVIDER_NOT_CONFIGURED' },
  });
  const violatingDraft = '你选 A？你选 B？';
  const { generator } = createGenerator(violatingDraft);
  const service = new TeacherService(
    environment.repository,
    generator,
    undefined,
    environment.coordinator,
    environment.inspector,
  );
  const { emit } = collectEvents();

  // 第 1 轮：分类成功但机械降级收场 ⇒ 落盘 degradedStreak 计 1（§7.3 同构接线）。
  const firstDone = await runTurn(
    service,
    environment.page,
    '我觉得是这样那样',
    'u1',
    emit,
  );

  assert.equal(firstDone.ok, true);
  assert.equal(firstDone.reply, '你选 A？');
  assert.equal(
    readState(environment.repository, environment.page.id).degradedStreak,
    1,
  );
  assert.equal(
    environment.inspectorRecords[0].discipline.stateSnapshot.degradedStreak,
    1,
  );

  // 第 2 轮：分类降级 ⇒ T17 在 streak 1+1 上触发保守模式（复用批 2 派生门）。
  const secondDone = await runTurn(
    service,
    environment.page,
    '够了',
    'u2',
    emit,
  );

  assert.equal(secondDone.suggestClose, false);
  assert.equal(
    readState(environment.repository, environment.page.id).degradedStreak,
    2,
  );
  assert.equal(
    environment.inspectorRecords[1].discipline.action,
    'conservative_fallback',
  );
});
