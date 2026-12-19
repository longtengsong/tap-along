// 教师纪律外置 v4.1 批 4 验收工具：真实模型重放验收（不入 src）。
// 链路：companion-v4.0.0（R1–R9 + turnDirectives）→ 分类器（真实模型）→
// 状态机 reduceTurn → 指令注入 → 生成 → reply-validator 校验/机械降级 →
// toPersistedDisciplineState 落盘态——与 coordinator.ts 的装配一致，程序驱动，
// 不起 Electron UI。
// 夹具：归因实验同款 /tmp/attribution-exp/fixtures/conversations.json（#57/#59/#55，
// #54 无用户轮次见 experiment-meta.json）。重放协议与归因实验 run-exp.mjs 一致：
// [v4 system] + 原记录 context system 消息 + [assistant 开场问题] + 逐轮真实用户轮。
// 评分：tools/prompts/evaluate-reply.mjs 规则校验 + 归因实验 score.mjs 同款
// 三指标（①开场单焦点 ②不懂拆步 ③避免发散说教；终点轮免 premature_close）。
// 用法：node tools/prompts/replay-discipline-live.mjs [--provider zhipu]
//       [--classifier-mode nothink] [--pages 57,59,55]
//       [--out /tmp/batch4-accept/replay-live.json]
// 验收线（AI教师需求定义.md v4.1 §5.7）：弱模型综合 ≥4.5 且 ①②③ 均 ≥4.0。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import {
  resolveProvider,
  callCompletion,
  verifyDnsViaDoH,
  importSrc,
  scoreRun,
  compositeOf,
} from './discipline-eval-lib.mjs';
import { evaluateTeacherReply } from './evaluate-reply.mjs';

const argOf = (name) => {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : null;
};
const providerId = argOf('--provider') ?? 'zhipu';
// 分类器传输口径：asis＝App 网关镜像（空正文必降级）；nothink＝注入关思考。
const classifierMode = argOf('--classifier-mode') ?? 'nothink';
const pagesArg = argOf('--pages') ?? '57,59,55';
const outPath = argOf('--out') ?? '/tmp/batch4-accept/replay-live.json';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const fixtures = JSON.parse(
  readFileSync('/tmp/attribution-exp/fixtures/conversations.json', 'utf8'),
);

const [
  { PROMPT_CATALOG, PROMPT_VERSION },
  { escapePromptData },
  { createTurnClassifier },
  { createTurnDiscipline, toPersistedDisciplineState },
  { renderTurnDirective },
] = await Promise.all([
  importSrc('src/main/prompts/catalog.ts'),
  importSrc('src/main/prompts/teacher-context.ts'),
  importSrc('src/main/services/discipline/classifier.ts'),
  importSrc('src/main/services/discipline/coordinator.ts'),
  importSrc('src/main/services/discipline/directive.ts'),
]);

/** 从 fixture context 里提取当前笔记正文（classifier noteExcerpt / validator noteBody）。 */
const extractNoteBody = (fixture) => {
  const current = fixture.contextSystemMessages.find((message) =>
    message.content.includes('<study_page role="current"'),
  );
  const match = current?.content.match(/<body>([\s\S]*?)<\/body>/);
  return (match?.[1] ?? '').trim();
};

/** 复用 catalog 里的 languagePolicy/contextBoundary，剩余 context 消息原样保留。 */
const fixtureContextMessages = (fixture) =>
  fixture.contextSystemMessages.filter(
    (message) =>
      message.content.trim() !== PROMPT_CATALOG.teacher.languagePolicy.trim() &&
      message.content.trim() !== PROMPT_CATALOG.teacher.contextBoundary.trim(),
  );

/** 纪律注入块（teacher-messages buildDisciplineBlock 同构：goalPreamble＋指令＋重试说明）。 */
const disciplineBlock = (disciplineInput) => {
  const goalPreamble = disciplineInput.sessionGoal
    ? PROMPT_CATALOG.teacher.turnDirectives.goalPreamble.replaceAll(
        '{{question}}',
        escapePromptData(disciplineInput.sessionGoal),
      )
    : null;
  const retryNote = disciplineInput.retryNote?.trim()
    ? disciplineInput.retryNote
    : null;
  return [goalPreamble, disciplineInput.instruction, retryNote]
    .filter((part) => Boolean(part && part.trim()))
    .join('\n\n')
    .trim();
};

/** 消息组装：与 buildTeacherMessages 顺序一致（纪律块置于用户最新消息之后）。 */
const buildMessages = (fixture, history, userText, disciplineInput) => [
  { role: 'system', content: PROMPT_CATALOG.teacher.system },
  { role: 'system', content: PROMPT_CATALOG.teacher.languagePolicy },
  { role: 'system', content: PROMPT_CATALOG.teacher.contextBoundary },
  ...fixtureContextMessages(fixture),
  { role: 'assistant', content: fixture.openingQuestion },
  ...history,
  { role: 'user', content: userText },
  ...(disciplineBlock(disciplineInput)
    ? [{ role: 'system', content: disciplineBlock(disciplineInput) }]
    : []),
];

// ---- main ----
mkdirSync(path.dirname(outPath), { recursive: true });
for (const line of await verifyDnsViaDoH(['open.bigmodel.cn'])) {
  console.log(line);
}
const provider = resolveProvider(providerId);
console.log(
  `provider=${providerId} generator=${provider.model} classifierMode=${classifierMode}`,
);

// 生成器＝归因实验协议（run-exp.mjs 同款：不设 temperature/max_tokens，思考默认）。
const generate = (messages) => callCompletion(provider, messages);
// 分类器传输（nothink＝App 同载荷 + thinking:disabled 注入；asis＝纯镜像）。
const classifierTransport = {
  complete: (messages, options = {}) =>
    callCompletion(provider, messages, {
      temperature: 0,
      maxTokens: options.maxTokens,
      ...(classifierMode === 'nothink'
        ? { thinking: { type: 'disabled' } }
        : {}),
      ...(classifierMode === 'asis' ? { retries: 0 } : {}),
    }),
};

const pageIds = pagesArg.split(',').map((value) => value.trim());
const report = {
  generator: provider.model,
  classifierMode,
  promptVersion: PROMPT_VERSION ?? 'unknown',
  pages: [],
};
const allRuns = [];

for (const pageId of pageIds) {
  const fixture = fixtures[pageId];
  if (!fixture) {
    console.log(`page ${pageId}: fixture missing, skip`);
    continue;
  }
  const noteBody = extractNoteBody(fixture);
  const store = new Map();
  const discipline = createTurnDiscipline({
    classifier: createTurnClassifier({ completion: classifierTransport }),
    repository: { findDisciplineState: (id) => store.get(id) ?? null },
  });
  const page = {
    id: fixture.pageId,
    title: fixture.title,
    body: noteBody,
    source: '',
    status: 'active',
    parseStatus: 'ready',
    teachingRoundCount: 0,
    messages: [
      { role: 'teacher', text: fixture.openingQuestion, requestId: 'opening' },
    ],
  };
  const history = [];
  let previousUserText = null;
  const turns = [];
  console.log(
    `== page ${pageId} ${fixture.title}（${fixture.userTurns.length} 轮）==`,
  );

  for (let t = 0; t < fixture.userTurns.length; t++) {
    const userText = fixture.userTurns[t];
    const plan = await discipline.decide({ page, userText });
    let disciplineInput = renderTurnDirective(PROMPT_CATALOG, plan);
    let reply;
    try {
      reply = await generate(
        buildMessages(fixture, history, userText, disciplineInput),
      );
    } catch (error) {
      console.log(`t${t + 1} GENERATE FAILED: ${error.message}`);
      turns.push({ turn: t + 1, userText, reply: '', error: error.message });
      break;
    }
    const historyTexts = [
      fixture.openingQuestion,
      ...history.map((message) => message.content),
    ];
    let inspection = discipline.inspect({
      reply,
      ctx: {
        action: plan.action,
        sessionGoal: plan.sessionGoal,
        noteBody,
        userText,
        previousUserText,
        historyTexts,
        stuckFocusText: plan.nextState.stuckFocusText ?? null,
      },
    });
    let retried = false;
    if (inspection.violations.length > 0) {
      // 重试一次的生成编排留在 TeacherService（§7.3）；#retry 不 emit chunk。
      retried = true;
      disciplineInput = renderTurnDirective(PROMPT_CATALOG, plan, [
        ...new Set(inspection.violations.map((item) => item.message)),
      ]);
      try {
        const retryReply = await generate(
          buildMessages(fixture, history, userText, disciplineInput),
        );
        inspection = discipline.inspect({
          reply: retryReply,
          ctx: {
            action: plan.action,
            sessionGoal: plan.sessionGoal,
            noteBody,
            userText,
            previousUserText,
            historyTexts,
            stuckFocusText: plan.nextState.stuckFocusText ?? null,
          },
        });
      } catch (error) {
        console.log(`t${t + 1} RETRY FAILED: ${error.message}`);
      }
    }
    const finalReply = inspection.degradedReply;
    store.set(
      page.id,
      toPersistedDisciplineState(plan, {
        mechanicallyDegraded: inspection.mechanicallyDegraded,
      }),
    );
    page.messages.push(
      { role: 'user', text: userText, requestId: `replay-${t + 1}` },
      {
        role: 'teacher',
        text: finalReply,
        requestId: `replay-teacher-${t + 1}`,
      },
    );
    history.push(
      { role: 'user', content: userText },
      { role: 'assistant', content: finalReply },
    );
    previousUserText = userText;
    const compliance = evaluateTeacherReply(finalReply, { language: 'zh' });
    turns.push({
      turn: t + 1,
      userText,
      label: plan.classification.label,
      action: plan.action,
      classification: plan.classification,
      instruction: disciplineInput.instruction,
      reply,
      finalReply,
      violations: inspection.violations,
      mechanicallyDegraded: inspection.mechanicallyDegraded,
      retried,
      degradedClassification: plan.classification.label === 'degraded',
      compliance,
    });
    process.stdout.write(
      `t${t + 1} [${plan.classification.label}/${plan.action}]${
        inspection.violations.length
          ? ` 违例×${inspection.violations.length}`
          : ''
      }${retried ? '↻' : ''}${inspection.mechanicallyDegraded ? '⤓' : ''} ${finalReply.length}ch\n`,
    );
    await sleep(900);
  }

  const scoring = scoreRun(
    turns.map((turn) => ({
      turn: turn.turn,
      userTurn: turn.userText,
      reply: turn.finalReply ?? '',
      action: turn.action,
    })),
    fixture,
  );
  scoring.composite = compositeOf({
    m1: scoring.metric1_openingFocus,
    m2: scoring.metric2_unknownStep,
    m3: scoring.metric3_noDivergence,
  });
  report.pages.push({ pageId: +pageId, title: fixture.title, turns, scoring });
  allRuns.push(scoring);
  console.log(
    `page ${pageId}: ①${scoring.metric1_openingFocus} ②${
      scoring.metric2_unknownStep ?? 'N/A'
    } ③${scoring.metric3_noDivergence} 综合 ${scoring.composite}`,
  );
}

// ---- 聚合（score.mjs 矩阵同款：m2 缺失用 m1 补位） ----
const avg = (values) =>
  values.reduce((sum, value) => sum + value, 0) / values.length;
const m1s = allRuns.map((run) => run.metric1_openingFocus);
const m2s = allRuns
  .map((run) => run.metric2_unknownStep)
  .filter((value) => value !== null);
const m3s = allRuns.map((run) => run.metric3_noDivergence);
const useM2ForComposite = m2s.length > 0;
report.summary = {
  pages: allRuns.length,
  metric1: +avg(m1s).toFixed(2),
  metric2: useM2ForComposite ? +avg(m2s).toFixed(2) : 'N/A',
  metric3: +avg(m3s).toFixed(2),
  composite: +(
    (avg(m1s) + (useM2ForComposite ? avg(m2s) : avg(m1s)) + avg(m3s)) /
    3
  ).toFixed(2),
};
writeFileSync(outPath, `${JSON.stringify(report, null, 1)}\n`);
console.log(
  `== 总汇总 generator=${provider.model} classifier=${classifierMode}：①${report.summary.metric1} ②${report.summary.metric2} ③${report.summary.metric3} 综合 ${report.summary.composite}（写入 ${outPath}）==`,
);
