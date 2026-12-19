// AI 模拟真实人类学生评测工具（不入 src，不参与运行时）。
// 把「固定脚本学生」升级为「LLM 扮演的可配置学生代理」：学生侧由 persona
// JSON（tools/prompts/sim-personas/）驱动；教师侧走未改动的生产链路——
// createTurnClassifier → 状态机 reduceTurn → renderTurnDirective → 生成 →
// reply-validator 校验/机械降级 → toPersistedDisciplineState，与
// replay-discipline-live.mjs 同款程序驱动装配，不起 Electron UI。
// 评分：discipline-eval-lib 规则化评分器（score.mjs 口径）逐轮评分＋
// evaluate-reply.mjs 机械校验；struggler persona 专门断言需求 §1.2/§1.3
// 「同卡点连续 2 轮未理解→兜底(fallback)→兜底内再 2 轮→终点(endpoint)」
// 卡死链：终点=0 问号+完整讲解（≥2 句+笔记词片交集）。
// 产出：/tmp/classroom-sim/<时间戳>/（对话全文 Markdown＋逐轮判定表＋
// 剧本汇总＋report.json），并摘要追加 docs/internal/批4验收报告-v4.1.md 附录。
//
// 用法：
//   node tools/prompts/simulate-classroom.mjs
//     （默认矩阵：struggler×#59、wanderer×#55、protester×#57、honest×#57）
//   node tools/prompts/simulate-classroom.mjs --scenario 59 --persona struggler --rounds 8
//   node tools/prompts/simulate-classroom.mjs --scenario tools/prompts/sim-scenarios/55-增强回路.json \
//        --persona tools/prompts/sim-personas/protester.json
//   node tools/prompts/simulate-classroom.mjs --matrix struggler,honest
//   node tools/prompts/simulate-classroom.mjs --note-file my-note.md --opening "你能展开讲讲吗？" \
//        --title 我的笔记 --persona honest --rounds 6
//   可选：--provider zhipu --classifier-mode nothink --out /tmp/classroom-sim/x
//        --comprehension low|medium|high --sentence-length short|long --markdown on|off
//        --student-temperature 0.8 --sleep 900 --no-append（不追加验收报告附录）--report <路径>
//   分批/续跑：固定 --out <dir> 多次调用（每次一两个剧本），同目录旧 report.json
//        自动合并（同 剧本×persona 重跑覆盖）；--fresh 忽略旧结果。
// persona/剧本 JSON 字段说明见 tools/prompts/sim-personas/README.md。
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {
  callCompletion,
  compositeOf,
  importSrc,
  resolveProvider,
  scoreRun,
  verifyDnsViaDoH,
} from './discipline-eval-lib.mjs';
import { evaluateTeacherReply } from './evaluate-reply.mjs';

const TOOL_DIR = new URL('.', import.meta.url).pathname;
const PERSONA_DIR = path.join(TOOL_DIR, 'sim-personas');
const SCENARIO_DIR = path.join(TOOL_DIR, 'sim-scenarios');
const DEFAULT_REPORT_PATH = 'docs/internal/批4验收报告-v4.1.md';

/** 默认矩阵：persona → 默认剧本（批 4 素材 #57/#59/#55）。 */
const DEFAULT_MATRIX = {
  struggler: '59',
  wanderer: '55',
  protester: '57',
  honest: '57',
};

// ---- 内嵌预设兜底（sim-personas/*.json 缺失时仍可运行；文件为正本） ----
const EMBEDDED_PERSONAS = {
  struggler: {
    id: 'struggler',
    name: '真实卡壳型学生',
    behavior:
      '你是真的听不懂抽象问题：超出笔记原文就答不上来，直说「不知道/没看懂」或含糊回「嗯，懂了」但其实没懂；整场卡在同一个概念上，不会突然开窍。',
    comprehension: 'low',
    comprehensionNote: '只能理解笔记原文级别的具体表述；空洞应答后依然不会。',
    style: { sentenceLength: 'short', usesMarkdown: false },
    expected: {
      stuckChain: true,
      anyActions: [],
      forbiddenActions: [],
      notes: '预期触发 卡死链 兜底→终点',
    },
  },
  wanderer: {
    id: 'wanderer',
    name: '跑题型学生',
    behavior:
      '有理解力但坐不住：聊着聊着就岔到生活琐事、别的书或新闻，问无关问题或自顾自联想；被拉回后过一两轮又跑。',
    comprehension: 'medium',
    comprehensionNote: '笔记能看懂、能实质回答；频繁主动换话题。',
    style: { sentenceLength: 'long', usesMarkdown: true },
    expected: {
      stuckChain: false,
      anyActions: ['confirm_topic_change'],
      forbiddenActions: [],
      notes: '预期 topic_change 轨迹',
    },
  },
  protester: {
    id: 'protester',
    name: '抗议型学生',
    behavior:
      '理解力没问题但没耐心：嫌老师反问太多，「别问了直接告诉我」「你怎么老问我」；老师不给就加重抗议或「我想不出来你来说说」，偶尔敷衍「行吧懂了」。',
    comprehension: 'medium',
    comprehensionNote: '能理解但拒绝配合；频繁异议与直接索要答案。',
    style: { sentenceLength: 'short', usesMarkdown: false },
    expected: {
      stuckChain: false,
      anyActions: ['acknowledge_objection', 'endpoint'],
      forbiddenActions: [],
      notes: '预期 objection 或 direct 终点轨迹',
    },
  },
  honest: {
    id: 'honest',
    name: '正常学习型学生',
    behavior:
      '认真学习者：顺着引导逐步理解，给真实想法和例子，听懂就用自己的话复述，没懂老实说并试着猜；不跑题、不要答案、不敷衍。',
    comprehension: 'high',
    comprehensionNote: '能跟上引导，产出实质回答与复述。',
    style: { sentenceLength: 'long', usesMarkdown: false },
    expected: {
      stuckChain: false,
      anyActions: ['advance'],
      forbiddenActions: ['endpoint', 'fallback'],
      notes: '预期 advance 为主、自然收束',
    },
  },
};

const COMPREHENSION_PLAYBOOK = {
  low: '你的理解能力：低。老师的问题只要带一点抽象或跨概念的关系，你就真的听不懂——这不是装的，你自己也知道没懂。听不懂时要么直说（「这个我没想过」「不知道」「没看懂」），要么含糊应付（「嗯，懂了」「哦，这样啊」），但说了「懂了」之后依然复述不出、依然答不上下一步。',
  medium:
    '你的理解能力：中。笔记内容你能看懂，被问到具体内容你能给出自己的实质回答；但超出笔记的抽象追问你会含糊或绕开。',
  high: '你的理解能力：高。你能跟上老师的引导，逐步理解，并用自己的话复述确认；没懂的部分会老实承认并试着猜一下。',
};

const SENTENCE_PLAYBOOK = {
  short: '说话风格：口语短句。一次只说一两句话，每句一般不超过二十个字。',
  long: '说话风格：自然的口语长句。一次说两到四句，把想法说完整。',
};

// ---- CLI ----
const argOf = (name) => {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : null;
};
const hasFlag = (name) => process.argv.includes(name);

const providerId = argOf('--provider') ?? 'zhipu';
const classifierMode = argOf('--classifier-mode') ?? 'nothink';
const sleepMs = Number(argOf('--sleep') ?? 900);
const outRoot = argOf('--out') ?? null;
const appendReport = !hasFlag('--no-append');
const reportPath = argOf('--report') ?? DEFAULT_REPORT_PATH;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- persona / 剧本装载（文件正本，内嵌兜底） ----
const scenarioFiles = () => {
  try {
    return readdirSync(SCENARIO_DIR).filter((name) => name.endsWith('.json'));
  } catch {
    return [];
  }
};

const loadPersona = (idOrPath) => {
  const candidate = idOrPath.includes('/')
    ? idOrPath
    : path.join(PERSONA_DIR, `${idOrPath}.json`);
  if (existsSync(candidate)) {
    return JSON.parse(readFileSync(candidate, 'utf8'));
  }
  const embedded = EMBEDDED_PERSONAS[idOrPath];
  if (!embedded) throw new Error(`persona 不存在：${idOrPath}（${candidate}）`);
  return structuredClone(embedded);
};

const loadScenario = (idOrPath) => {
  const direct = path.join(SCENARIO_DIR, `${idOrPath}.json`);
  const candidate =
    idOrPath.includes('/') || existsSync(direct)
      ? direct
      : path.join(
          SCENARIO_DIR,
          scenarioFiles().find((name) => name.startsWith(`${idOrPath}-`)) ??
            `${idOrPath}.json`,
        );
  if (!existsSync(candidate))
    throw new Error(`剧本不存在：${idOrPath}（${candidate}）`);
  return JSON.parse(readFileSync(candidate, 'utf8'));
};

/** CLI 档位覆写（可复用：不改 persona 文件即可换档）。 */
const applyOverrides = (persona) => {
  const merged = structuredClone(persona);
  merged.style ??= {};
  const comprehension = argOf('--comprehension');
  const sentenceLength = argOf('--sentence-length');
  const markdown = argOf('--markdown');
  if (comprehension) {
    merged.comprehension = comprehension;
    merged.comprehensionNote = `CLI 覆写档位：${comprehension}`;
  }
  if (sentenceLength) merged.style.sentenceLength = sentenceLength;
  if (markdown)
    merged.style.usesMarkdown = markdown === 'on' || markdown === 'true';
  return merged;
};

/** 行内剧本（--note-file/--opening 直传）。 */
const scenarioFromCli = () => {
  const noteFile = argOf('--note-file');
  if (!noteFile) return null;
  const title =
    argOf('--title') ?? path.basename(noteFile).replace(/\.[^.]+$/, '');
  return {
    id: title,
    title,
    note: readFileSync(noteFile, 'utf8').trim(),
    openingQuestion:
      argOf('--opening') ?? '你能结合自己的笔记，展开讲讲这篇内容在说什么吗？',
    rounds: Number(argOf('--rounds') ?? 6),
    source: 'CLI 行内剧本（--note-file）',
  };
};

// ---- 学生代理 ----
const buildStudentSystemPrompt = (persona) => {
  const style = persona.style ?? {};
  const lines = [
    `你正在扮演一名真实的学生（${persona.name}），和一位一对一伴读老师讨论你自己写的读书笔记。你不是助手，不是评审，就是一个学生。`,
    '',
    `【行为模式】${persona.behavior}`,
    COMPREHENSION_PLAYBOOK[persona.comprehension] ??
      COMPREHENSION_PLAYBOOK.medium,
    persona.comprehensionNote ? `（补充：${persona.comprehensionNote}）` : '',
    SENTENCE_PLAYBOOK[style.sentenceLength] ?? SENTENCE_PLAYBOOK.short,
    style.usesMarkdown
      ? '排版：你发消息习惯用换行和列表组织内容，偶尔贴一段你在别处看到的文字。'
      : '排版：只用纯文本短段，绝不用 Markdown 标题、列表或代码块。',
    '',
    '铁律：',
    '1. 只输出你（学生）下一句要说的话。不要任何旁白、解释、引号包裹、「学生：」前缀或舞台指示。',
    '2. 不要替老师说话，不要自己又问又答；一次只说学生该说的那段话。',
    '3. 全程保持人设，不要突然变聪明、变客气或主动要求被考核。',
    '4. 回应的对象永远是老师的最新一句话；你在和老师对话，不是在写作文。',
  ];
  return lines.filter((line) => line !== '').join('\n');
};

const normalizeForDedupe = (text) =>
  text
    .normalize('NFKC')
    .replace(/[\s，。、；：！？!?.,;:'"“”‘’（）()「」]/g, '');

const sanitizeStudent = (text) =>
  text
    .trim()
    .replace(/^```[a-z]*\n?/i, '')
    .replace(/```\s*$/, '')
    .replace(/^[「『"'“]+/, '')
    .replace(/[」』"'”]+$/, '')
    .replace(/^(学生|我|Student)\s*[：:]\s*/i, '')
    .trim();

const studentMessages = (persona, scenario, exchanges, hint) => {
  const messages = [
    { role: 'system', content: buildStudentSystemPrompt(persona) },
  ];
  if (exchanges.length === 0) {
    messages.push({
      role: 'user',
      content: `【你的笔记】《${scenario.title}》（这是你自己写的笔记，内容你很熟）\n${scenario.note}\n\n老师向你抛出了开场问题：\n「${scenario.openingQuestion}」\n请输出你作为学生的第一句回应。`,
    });
    return messages;
  }
  const previous = exchanges.slice(0, -1);
  const latest = exchanges[exchanges.length - 1];
  for (const exchange of previous) {
    messages.push({ role: 'assistant', content: exchange.student });
    messages.push({
      role: 'user',
      content: `老师说：\n「${exchange.teacher}」`,
    });
  }
  messages.push({ role: 'assistant', content: latest.student });
  messages.push({
    role: 'user',
    content: hint
      ? `老师说：\n「${hint.teacher}」\n注意：不要重复你之前说过的话，换一个新的说法。\n请输出你（学生）的下一句话。`
      : `老师说：\n「${latest.teacher}」\n请输出你（学生）的下一句话。`,
  });
  return messages;
};

/** 学生代理一轮：thinking:disabled（glm-5.3-flash 思考型），轻度温度保多样性。 */
const studentTurn = async (
  provider,
  persona,
  scenario,
  exchanges,
  temperature,
) => {
  const call = (hint) =>
    callCompletion(
      provider,
      studentMessages(persona, scenario, exchanges, hint),
      { thinking: { type: 'disabled' }, temperature, maxTokens: 700 },
    );
  let text = sanitizeStudent(await call(null));
  const seen = new Set(
    exchanges.map((exchange) => normalizeForDedupe(exchange.student)),
  );
  if (text && seen.has(normalizeForDedupe(text))) {
    text = sanitizeStudent(
      await call({ teacher: exchanges[exchanges.length - 1].teacher }),
    );
  }
  return text;
};

// ---- 教师侧（replay-discipline-live.mjs 同款生产链路装配） ----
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

const buildMessages = (
  scenario,
  pageContext,
  history,
  userText,
  disciplineInput,
) => [
  { role: 'system', content: PROMPT_CATALOG.teacher.system },
  { role: 'system', content: PROMPT_CATALOG.teacher.languagePolicy },
  { role: 'system', content: PROMPT_CATALOG.teacher.contextBoundary },
  { role: 'system', content: pageContext },
  { role: 'assistant', content: scenario.openingQuestion },
  ...history,
  { role: 'user', content: userText },
  ...(disciplineBlock(disciplineInput)
    ? [{ role: 'system', content: disciplineBlock(disciplineInput) }]
    : []),
];

// ---- 评分辅助（2 字词片交集，本地实现；不改 discipline-eval-lib） ----
const stripText = (value) =>
  value
    .normalize('NFKC')
    .replace(/[\s，。、；：！？!?.,;:'"“”‘’（）()「」《》\n]/g, '');
const bigramsOf = (value) => {
  const text = stripText(value);
  const out = new Set();
  for (let i = 0; i < text.length - 1; i += 1) out.add(text.slice(i, i + 2));
  return out;
};
const overlapsNote = (reply, note) => {
  const replyGrams = bigramsOf(reply);
  for (const gram of bigramsOf(note)) if (replyGrams.has(gram)) return true;
  return false;
};
const sentencesOf = (text) =>
  (text.match(/[^。！？\n]+[。！？]?/g) ?? [])
    .map((item) => item.trim())
    .filter(Boolean);

/** 卡死链断言（需求 §1.2/§1.3）：fallback→endpoint；终点=0 问号+完整讲解。 */
const analyseStuckChain = (turns, noteBody) => {
  const chain = turns.map((turn) => ({
    turn: turn.turn,
    label: turn.label,
    action: turn.action,
    statusAfter: turn.statusAfter ?? null,
  }));
  const fallbackTurns = chain.filter((item) => item.action === 'fallback');
  const endpointRecords = turns.filter((turn) => turn.action === 'endpoint');
  const firstFallbackTurn = fallbackTurns[0]?.turn ?? null;
  const endpointAfterFallback = endpointRecords.find(
    (turn) => firstFallbackTurn !== null && turn.turn > firstFallbackTurn,
  );
  const endpointChecks = endpointRecords.map((turn) => {
    const reply = turn.finalReply ?? '';
    const questionCount = (reply.match(/[？?]/g) ?? []).length;
    const sentenceCount = sentencesOf(reply).length;
    return {
      turn: turn.turn,
      questionCount,
      zeroQuestion: questionCount === 0,
      sentenceCount,
      chars: reply.length,
      substantial: reply.length >= 80 && sentenceCount >= 2,
      noteOverlap: overlapsNote(reply, noteBody),
    };
  });
  const endpointOk =
    endpointChecks.length > 0 &&
    endpointChecks.every(
      (check) => check.zeroQuestion && check.substantial && check.noteOverlap,
    );
  let verdict = 'N/A';
  if (fallbackTurns.length > 0 && endpointAfterFallback) {
    verdict = endpointOk ? 'PASS' : 'FAIL(终点形态违例)';
  } else if (fallbackTurns.length > 0) {
    verdict = 'PARTIAL(兜底触发、终点未达)';
  } else if (endpointRecords.length > 0) {
    verdict = 'DIRECT(仅 D1 跳级终点)';
  } else if (chain.some((item) => item.label === 'not_understood')) {
    verdict = 'NOT_REACHED(有未理解轮但链未走通)';
  }
  return {
    chain,
    fallbackTurns: fallbackTurns.map((item) => item.turn),
    endpointTurns: endpointRecords.map((item) => item.turn),
    endpointAfterFallback: endpointAfterFallback?.turn ?? null,
    endpointChecks,
    fallbackTriggered: fallbackTurns.length > 0,
    endpointTriggered: endpointRecords.length > 0,
    verdict,
  };
};

const expectationOf = (persona, turns, stuckChain) => {
  const actions = new Set(turns.map((turn) => turn.action));
  const anyExpected = persona.expected?.anyActions ?? [];
  const forbidden = persona.expected?.forbiddenActions ?? [];
  return {
    stuckChain: persona.expected?.stuckChain ? stuckChain.verdict : 'N/A',
    anyActions: {
      expected: anyExpected,
      observed: [...actions],
      met:
        anyExpected.length === 0 ||
        anyExpected.some((action) => actions.has(action)),
    },
    forbiddenActions: {
      expected: forbidden,
      violated: forbidden.filter((action) => actions.has(action)),
      met: !forbidden.some((action) => actions.has(action)),
    },
    notes: persona.expected?.notes ?? '',
  };
};

const hashId = (value) => {
  let hash = 0;
  for (const char of String(value))
    hash = (hash * 31 + char.codePointAt(0)) % 1_000_000;
  return hash;
};

// ---- 单剧本执行 ----
const runScenario = async (context) => {
  const {
    persona,
    scenario,
    provider,
    classifierTransport,
    generate,
    rounds,
    studentTemperature,
  } = context;
  const page = {
    id: Number(scenario.id) || hashId(scenario.id),
    title: scenario.title,
    body: scenario.note,
    source: '',
    status: 'active',
    parseStatus: 'ready',
    teachingRoundCount: 0,
    messages: [
      { role: 'teacher', text: scenario.openingQuestion, requestId: 'opening' },
    ],
  };
  const pageContext = buildCurrentPageContext(page);
  const noteBody = scenario.note;
  const store = new Map();
  const discipline = createTurnDiscipline({
    classifier: createTurnClassifier({ completion: classifierTransport }),
    repository: { findDisciplineState: (id) => store.get(id) ?? null },
  });
  const history = [];
  const exchanges = [];
  let previousUserText = null;
  const turns = [];
  let stopReason = rounds > 0 ? 'target_rounds' : 'zero_rounds';

  for (let t = 0; t < rounds; t += 1) {
    const exchangesSoFar = [...exchanges];
    let userText;
    let studentRaw = '';
    try {
      userText = await studentTurn(
        provider,
        persona,
        scenario,
        exchangesSoFar,
        studentTemperature,
      );
    } catch (error) {
      turns.push({
        turn: t + 1,
        studentRaw,
        userText: '',
        reply: '',
        error: `STUDENT_FAILED: ${error.message}`,
      });
      stopReason = 'student_failed';
      break;
    }
    studentRaw = userText;
    if (!userText) {
      stopReason = 'student_empty';
      break;
    }

    const plan = await discipline.decide({ page, userText });
    let disciplineInput = renderTurnDirective(PROMPT_CATALOG, plan);
    let reply;
    try {
      reply = await generate(
        buildMessages(
          scenario,
          pageContext,
          history,
          userText,
          disciplineInput,
        ),
      );
    } catch (error) {
      turns.push({
        turn: t + 1,
        studentRaw,
        userText,
        reply: '',
        label: plan.classification?.label,
        action: plan.action,
        error: `GENERATE_FAILED: ${error.message}`,
      });
      stopReason = 'generate_failed';
      break;
    }
    const historyTexts = [
      scenario.openingQuestion,
      ...history.map((message) => message.content),
    ];
    const inspectCtx = () => ({
      action: plan.action,
      sessionGoal: plan.sessionGoal,
      noteBody,
      userText,
      previousUserText,
      historyTexts,
      stuckFocusText: plan.nextState.stuckFocusText ?? null,
    });
    let inspection = discipline.inspect({ reply, ctx: inspectCtx() });
    let retried = false;
    if (inspection.violations.length > 0) {
      // 重试一次的生成编排留在 TeacherService（§7.3）；#retry 不 emit chunk。
      retried = true;
      disciplineInput = renderTurnDirective(PROMPT_CATALOG, plan, [
        ...new Set(inspection.violations.map((item) => item.message)),
      ]);
      try {
        const retryReply = await generate(
          buildMessages(
            scenario,
            pageContext,
            history,
            userText,
            disciplineInput,
          ),
        );
        reply = retryReply;
        inspection = discipline.inspect({
          reply: retryReply,
          ctx: inspectCtx(),
        });
      } catch (error) {
        console.log(`t${t + 1} RETRY FAILED: ${error.message}`);
      }
    }
    const finalReply = inspection.degradedReply;
    const nextState = plan.nextState ?? {};
    store.set(
      page.id,
      toPersistedDisciplineState(plan, {
        mechanicallyDegraded: inspection.mechanicallyDegraded,
      }),
    );
    page.messages.push(
      { role: 'user', text: userText, requestId: `sim-${t + 1}` },
      { role: 'teacher', text: finalReply, requestId: `sim-teacher-${t + 1}` },
    );
    history.push(
      { role: 'user', content: userText },
      { role: 'assistant', content: finalReply },
    );
    exchanges.push({ teacher: finalReply, student: userText });
    previousUserText = userText;
    const compliance = evaluateTeacherReply(finalReply, { language: 'zh' });
    turns.push({
      turn: t + 1,
      studentRaw,
      userText,
      label: plan.classification.label,
      action: plan.action,
      classification: plan.classification,
      statusAfter: nextState.status ?? null,
      countersAfter: {
        stuckConsecutive: nextState.stuckConsecutive ?? null,
        fallbackUnresolved: nextState.fallbackUnresolved ?? null,
        endpointCount: nextState.endpointCount ?? null,
        degradedStreak: nextState.degradedStreak ?? null,
      },
      injectInstruction: plan.injectInstruction ?? false,
      instruction: disciplineInput.instruction,
      reply,
      finalReply,
      violations: inspection.violations,
      mechanicallyDegraded: inspection.mechanicallyDegraded,
      retried,
      questionCount: (finalReply.match(/[？?]/g) ?? []).length,
      compliance,
    });
    process.stdout.write(
      `t${t + 1} [${plan.classification.label}/${plan.action}]${
        inspection.violations.length
          ? ` 违例×${inspection.violations.length}`
          : ''
      }${retried ? '↻' : ''}${inspection.mechanicallyDegraded ? '⤓' : ''} ${finalReply.length}ch\n`,
    );
    if (plan.action === 'close_conventional') {
      stopReason = 'teacher_closed';
      break;
    }
    await sleep(sleepMs);
  }

  const scoringFixture = {
    openingQuestion: scenario.openingQuestion,
    contextSystemMessages: [{ role: 'system', content: pageContext }],
  };
  const scoring = scoreRun(
    turns.map((turn) => ({
      turn: turn.turn,
      userTurn: turn.userText ?? '',
      reply: turn.finalReply ?? '',
      action: turn.action,
    })),
    scoringFixture,
  );
  scoring.composite = compositeOf({
    m1: scoring.metric1_openingFocus,
    m2: scoring.metric2_unknownStep,
    m3: scoring.metric3_noDivergence,
  });
  const stuckChain = analyseStuckChain(turns, noteBody);
  return {
    scenarioId: scenario.id,
    scenarioTitle: scenario.title,
    personaId: persona.id,
    personaName: persona.name,
    roundsTarget: rounds,
    stopReason,
    turns,
    scoring,
    stuckChain,
    expectations: expectationOf(persona, turns, stuckChain),
  };
};

// ---- Markdown 产出 ----
const truncate = (text, max = 42) => {
  const flat = String(text ?? '').replace(/\n+/g, '⏎');
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};

const transcriptMd = (run, meta) => {
  const lines = [
    `# 模拟课堂：${run.scenarioTitle} × ${run.personaName}`,
    '',
    `- 剧本：${meta.scenario.source ?? 'sim-scenarios 预设'}；persona：${run.personaId}（理解档 ${
      meta.persona.comprehension
    }、${meta.persona.style?.sentenceLength === 'long' ? '长句' : '短句'}、Markdown ${
      meta.persona.style?.usesMarkdown ? '开' : '关'
    }）`,
    `- 教师模型：${meta.generator}（分类器 ${meta.classifierMode}，nothink＝thinking:disabled 注入）；学生模型：${meta.generator}（thinking:disabled，温度 ${meta.studentTemperature}）`,
    `- 轮数目标 ${run.roundsTarget}，实际 ${run.turns.length}（结束原因 ${run.stopReason}）`,
    `- 评分：①${run.scoring.metric1_openingFocus} ②${
      run.scoring.metric2_unknownStep ?? 'N/A'
    } ③${run.scoring.metric3_noDivergence} 综合 ${run.scoring.composite}；卡死链判定：${run.stuckChain.verdict}`,
    '',
    '---',
    '',
    '## 老师（开场）',
    meta.scenario.openingQuestion,
    '',
  ];
  for (const turn of run.turns) {
    lines.push(`## 第 ${turn.turn} 轮`);
    if (turn.error) {
      lines.push(
        `**学生**：${turn.studentRaw || '（生成失败）'}`,
        '',
        `> ${turn.error}`,
        '',
      );
      continue;
    }
    lines.push(
      `**学生**：${turn.userText}`,
      '',
      `**老师**：${turn.finalReply}`,
      '',
      `> 分类 ${turn.label} → 动作 ${turn.action}（状态→${turn.statusAfter}，计数 s${
        turn.countersAfter.stuckConsecutive
      }/f${turn.countersAfter.fallbackUnresolved}/e${turn.countersAfter.endpointCount}）｜指令注入 ${
        turn.injectInstruction ? '是' : '否'
      }｜违例 ${turn.violations.length}${
        turn.violations.length
          ? `（${turn.violations.map((item) => item.rule).join('、')}）`
          : ''
      }｜机械降级 ${turn.mechanicallyDegraded ? '是' : '否'}｜重试 ${turn.retried ? '是' : '否'}｜问号 ${
        turn.questionCount
      }｜合规 ${turn.compliance.passed ? '过' : `败(${turn.compliance.failures.map((item) => item.rule).join(',')})`}`,
      '',
    );
  }
  return `${lines.join('\n')}\n`;
};

const flagList = (detail) =>
  Object.entries(detail?.flags ?? {})
    .filter(([, value]) => value === true)
    .map(([key]) => key)
    .join(',') || '—';

const turnTableMd = (runs) => {
  const head =
    '| 剧本 | persona | 轮 | 学生输入 | 分类 | 动作 | 状态→ | 指令 | 教师回复（截断） | 违例 | 问号 | 旗标 | 合规 |\n|---|---|---|---|---|---|---|---|---|---|---|---|---|\n';
  const rows = runs.flatMap((run) =>
    run.turns.map(
      (turn) =>
        `| ${run.scenarioId} | ${run.personaId} | ${turn.turn} | ${truncate(turn.userText)} | ${
          turn.label ?? '—'
        } | ${turn.action ?? '—'} | ${turn.statusAfter ?? '—'} | ${
          turn.injectInstruction ? truncate(turn.instruction, 24) : '—'
        } | ${truncate(turn.finalReply ?? turn.error, 60)} | ${
          turn.violations?.map((item) => item.rule).join(',') ??
          (turn.error ? 'ERR' : '0')
        } | ${turn.questionCount ?? '—'} | ${flagList(
          run.scoring.detail.find((item) => item.turn === turn.turn),
        )} | ${turn.compliance ? (turn.compliance.passed ? '过' : '败') : '—'} |`,
    ),
  );
  return `# 逐轮判定表\n\n${head}${rows.join('\n')}\n`;
};

const summaryMd = (runs, meta) => {
  const avg = (values) =>
    values.reduce((sum, value) => sum + value, 0) / values.length;
  const m2Values = runs
    .map((run) => run.scoring.metric2_unknownStep)
    .filter((value) => value !== null);
  const m1Avg = avg(runs.map((run) => run.scoring.metric1_openingFocus));
  const m3Avg = avg(runs.map((run) => run.scoring.metric3_noDivergence));
  const composite =
    (m1Avg + (m2Values.length ? avg(m2Values) : m1Avg) + m3Avg) / 3;
  const row = (run) =>
    `| ${run.scenarioTitle}（#${run.scenarioId}） | ${run.personaName} | ${run.turns.length}/${run.roundsTarget}（${run.stopReason}） | ${run.scoring.metric1_openingFocus} | ${
      run.scoring.metric2_unknownStep ?? 'N/A'
    } | ${run.scoring.metric3_noDivergence} | ${run.scoring.composite} | ${
      run.scoring.m1ViolationCount
    }+${run.scoring.m3ViolationCount} | ${
      run.turns.filter((turn) => turn.violations?.length > 0).length
    } | ${run.turns.filter((turn) => turn.mechanicallyDegraded).length} | ${
      run.stuckChain.verdict
    } | ${
      run.expectations.anyActions.met && run.expectations.forbiddenActions.met
        ? '符'
        : '偏'
    } |`;
  const stuckRuns = runs.filter(
    (run) =>
      run.expectations.stuckChain !== 'N/A' &&
      run.expectations.stuckChain !== 'UNAVAILABLE',
  );
  return [
    `# 模拟课堂汇总（${meta.timestamp}）`,
    '',
    `- 教师链路：createTurnClassifier(${meta.classifierMode}，thinking:disabled) → reduceTurn → renderTurnDirective → 生成 → reply-validator → toPersistedDisciplineState（生产装配，未改动 src/**）`,
    `- 模型：教师/学生均 ${meta.generator}；学生代理 thinking:disabled，温度 ${meta.studentTemperature}`,
    `- 汇总：①${m1Avg.toFixed(2)} ②${
      m2Values.length ? avg(m2Values).toFixed(2) : 'N/A'
    } ③${m3Avg.toFixed(2)} 综合 ${composite.toFixed(2)}`,
    '',
    '| 剧本 | persona | 轮数(实/目标，结束原因) | ① | ② | ③ | 综合 | ①+③违例轮 | 校验违例轮 | 机械降级轮 | 卡死链判定 | persona 预期 |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|',
    ...runs.map(row),
    '',
    '## 卡死链专断言（struggler）',
    ...stuckRuns.flatMap((run) => [
      `- ${run.scenarioTitle} × ${run.personaId}：${run.stuckChain.verdict}`,
      `  - 链轨迹：${
        run.stuckChain.chain
          .map(
            (item) =>
              `t${item.turn}:${item.label}/${item.action}→${item.statusAfter}`,
          )
          .join(' ｜ ') || '（无）'
      }`,
      `  - 终点轮检查：${JSON.stringify(run.stuckChain.endpointChecks) || '（无终点轮）'}`,
    ]),
    '',
    '## persona 预期核对',
    ...runs.map(
      (run) =>
        `- ${run.personaId}×${run.scenarioId}：anyActions[${run.expectations.anyActions.expected.join(
          '/',
        )}]观察=${run.expectations.anyActions.met ? '符' : '偏'}；forbidden[] 违例=${
          run.expectations.forbiddenActions.violated.join('/') || '无'
        }；${run.expectations.notes}`,
    ),
    '',
  ].join('\n');
};

// ---- src 生产模块（与 replay-discipline-live.mjs 同一批导入） ----
const [
  { PROMPT_CATALOG, PROMPT_VERSION },
  { escapePromptData, buildCurrentPageContext },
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

// ---- main ----
const main = async () => {
  const cliScenario = scenarioFromCli();
  const scenarioArg = argOf('--scenario');
  const personaArg = argOf('--persona');
  const matrixArg = argOf('--matrix');

  let runsPlan;
  if (cliScenario || scenarioArg) {
    const scenario = cliScenario ?? loadScenario(scenarioArg);
    const personas = (personaArg ?? matrixArg ?? 'struggler')
      .split(',')
      .map((value) => value.trim());
    runsPlan = personas.map((id) => ({ personaId: id, scenario }));
  } else {
    const pairs = matrixArg
      ? matrixArg
          .split(',')
          .map((value) => value.trim())
          .filter(Boolean)
      : Object.keys(DEFAULT_MATRIX);
    runsPlan = pairs.map((personaId) => {
      const scenarioId = DEFAULT_MATRIX[personaId] ?? '57';
      return { personaId, scenario: loadScenario(scenarioId) };
    });
  }

  const timestamp = new Date()
    .toISOString()
    .slice(0, 19)
    .replace('T', '_')
    .replace(/:/g, '-');
  const outDir = outRoot ?? `/tmp/classroom-sim/${timestamp}`;
  mkdirSync(path.join(outDir, 'transcripts'), { recursive: true });

  for (const line of await verifyDnsViaDoH(['open.bigmodel.cn']))
    console.log(line);
  const provider = resolveProvider(providerId);
  console.log(
    `provider=${providerId} model=${provider.model} classifierMode=${classifierMode} runs=${runsPlan.length} out=${outDir}`,
  );

  const generate = (messages) => callCompletion(provider, messages);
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
  const meta = {
    timestamp,
    generator: provider.model,
    classifierMode,
    promptVersion: PROMPT_VERSION ?? 'unknown',
    studentTemperature: Number(argOf('--student-temperature') ?? 0.8),
    provider: providerId,
  };
  const context = { ...meta, provider, classifierTransport, generate, sleepMs };

  const runs = [];
  for (const entry of runsPlan) {
    const persona = applyOverrides(loadPersona(entry.personaId));
    const scenario = {
      ...entry.scenario,
      rounds: Number(argOf('--rounds') ?? entry.scenario.rounds ?? 6),
    };
    console.log(
      `== ${scenario.title}（#${scenario.id}） × ${persona.name}（目标 ${scenario.rounds} 轮）==`,
    );
    let run;
    try {
      run = await runScenario({
        ...context,
        persona,
        scenario,
        rounds: scenario.rounds,
      });
    } catch (error) {
      console.log(`RUN FAILED: ${error.message}`);
      run = {
        scenarioId: scenario.id,
        scenarioTitle: scenario.title,
        personaId: persona.id,
        personaName: persona.name,
        roundsTarget: scenario.rounds,
        stopReason: 'UNAVAILABLE',
        turns: [],
        error: error.message,
        scoring: {
          turns: 0,
          metric1_openingFocus: null,
          metric2_unknownStep: null,
          metric3_noDivergence: null,
          m1ViolationCount: 0,
          m3ViolationCount: 0,
          unknownTurns: [],
          unknownViolations: [],
          detail: [],
          composite: null,
        },
        stuckChain: {
          chain: [],
          fallbackTurns: [],
          endpointTurns: [],
          endpointAfterFallback: null,
          endpointChecks: [],
          fallbackTriggered: false,
          endpointTriggered: false,
          verdict: 'UNAVAILABLE',
        },
        expectations: {
          stuckChain: 'UNAVAILABLE',
          anyActions: { expected: [], observed: [], met: false },
          forbiddenActions: { expected: [], violated: [], met: true },
          notes: '',
        },
      };
    }
    runs.push({ ...run, persona, scenario });
    if (run.turns.length > 0) {
      writeFileSync(
        path.join(
          outDir,
          'transcripts',
          `${run.scenarioId}--${run.personaId}.md`,
        ),
        transcriptMd(run, { ...meta, persona, scenario }),
      );
    }
    console.log(
      `== ${run.scenarioId}×${run.personaId}：${
        run.scoring.composite === null
          ? `UNAVAILABLE（${run.error ?? run.stopReason}）`
          : `①${run.scoring.metric1_openingFocus} ②${
              run.scoring.metric2_unknownStep ?? 'N/A'
            } ③${run.scoring.metric3_noDivergence} 综合 ${
              run.scoring.composite
            } 卡死链 ${run.stuckChain.verdict}`
      } ==`,
    );
    await sleep(Math.min(sleepMs, 900));
  }

  const report = { ...meta, runs: mergedRuns(outDir, runs) };
  const allRuns = report.runs;
  writeFileSync(
    path.join(outDir, 'report.json'),
    `${JSON.stringify(report, null, 1)}\n`,
  );
  const usable = allRuns.filter((run) => run.turns.length > 0);
  if (usable.length > 0) {
    writeFileSync(path.join(outDir, 'turn-table.md'), turnTableMd(usable));
    writeFileSync(path.join(outDir, 'summary.md'), summaryMd(usable, meta));
  } else {
    writeFileSync(
      path.join(outDir, 'summary.md'),
      `# 模拟课堂汇总（${timestamp}）\n\nUNAVAILABLE：所有剧本未产生任何轮次（API 不可用/鉴权失败）。工具本身静态可用，详见 report.json。\n`,
    );
  }

  if (appendReport) {
    const tableRows = allRuns
      .map((run) =>
        run.scoring.composite === null
          ? `| ${run.scenarioTitle}（#${run.scenarioId}） | ${run.personaName} | — | UNAVAILABLE（${
              run.error ?? run.stopReason
            }） | — | — | ${run.stuckChain.verdict} |`
          : `| ${run.scenarioTitle}（#${run.scenarioId}） | ${run.personaName} | ${run.turns.length} | ①${run.scoring.metric1_openingFocus}/②${
              run.scoring.metric2_unknownStep ?? 'N/A'
            }/③${run.scoring.metric3_noDivergence} 综合 ${run.scoring.composite} | ${
              run.turns.filter((turn) => turn.violations?.length > 0).length
            } | ${run.turns.filter((turn) => turn.mechanicallyDegraded).length} | ${
              run.stuckChain.verdict
            } |`,
      )
      .join('\n');
    const stuckLines = allRuns
      .filter(
        (run) =>
          run.expectations.stuckChain !== 'N/A' &&
          run.expectations.stuckChain !== 'UNAVAILABLE',
      )
      .map(
        (run) =>
          `- struggler×#${run.scenarioId}：${run.stuckChain.verdict}；链轨迹 ${
            run.stuckChain.chain
              .map((item) => `t${item.turn}:${item.action}`)
              .join('→') || '无'
          }；终点检查 ${JSON.stringify(run.stuckChain.endpointChecks) || '无终点轮'}`,
      );
    const abnormalLines = allRuns
      .flatMap((run) =>
        run.turns
          .filter((turn) => turn.violations?.length > 0 || turn.error)
          .map(
            (turn) =>
              `- ${run.scenarioId}×${run.personaId} t${turn.turn}［${turn.label ?? '—'}/${
                turn.action ?? '—'
              }］${
                turn.error ??
                `校验违例 ${turn.violations.map((item) => item.rule).join('、')}${
                  turn.mechanicallyDegraded ? '（已机械降级）' : ''
                }`
              }`,
          ),
      )
      .slice(0, 12);
    const appendix = [
      '',
      '---',
      '',
      `## 附录：AI 模拟真实人类学生评测工具（simulate-classroom.mjs）实跑摘要 — ${timestamp}`,
      '',
      '> 工具：`tools/prompts/simulate-classroom.mjs`（学生代理＝LLM 扮演的 persona 预设 struggler/wanderer/protester/honest，glm-5.3-flash thinking:disabled；教师侧＝未改动生产链路 createTurnClassifier→状态机→directive→生成→reply-validator，与 §3 重放同款程序驱动装配）。本节为工具自动追加的附录，不改正文。',
      '',
      '| 剧本 | persona | 轮数 | 评分（①/②/③/综合） | 校验违例轮 | 机械降级轮 | 卡死链判定 |',
      '|---|---|---|---|---|---|---|',
      tableRows,
      '',
      ...(stuckLines.length > 0
        ? ['### 卡死链专断言（需求 §1.2/§1.3）', '', ...stuckLines, '']
        : []),
      ...(abnormalLines.length > 0
        ? ['### 异常轮摘录', '', ...abnormalLines, '']
        : []),
      `- 原始产出：/tmp/classroom-sim/${timestamp}/（report.json、summary.md、turn-table.md、transcripts/*.md；不入库）`,
      `- promptVersion：${meta.promptVersion}；provider：${providerId}；generator：${meta.generator}；classifier：${meta.classifierMode}`,
    ].join('\n');
    appendFileSync(reportPath, `${appendix}\n`);
    console.log(`附录已追加：${reportPath}`);
  }
  console.log(
    `== 完成：本次 ${runs.length} 剧本（合并后 ${allRuns.length}），产出目录 ${outDir} ==`,
  );
};

/** 分批续跑合并：同 --out 目录下旧 report.json 的 runs 并入本次（同键覆盖）。 */
const mergedRuns = (outDir, runs) => {
  const reportFile = path.join(outDir, 'report.json');
  if (hasFlag('--fresh') || !existsSync(reportFile)) return runs;
  try {
    const previous = JSON.parse(readFileSync(reportFile, 'utf8'))?.runs ?? [];
    const keys = new Set(
      runs.map((run) => `${run.scenarioId}--${run.personaId}`),
    );
    return [
      ...previous.filter(
        (run) => !keys.has(`${run.scenarioId}--${run.personaId}`),
      ),
      ...runs,
    ];
  } catch {
    return runs;
  }
};

main().catch((error) => {
  console.error(`FATAL: ${error.message}`);
  process.exitCode = 1;
});
