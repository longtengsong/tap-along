import type { TurnAction } from '../../../shared/discipline.ts';

/**
 * 运行时回复校验器（技术方案 §7.2/§7.3，批 3 全量规则）。
 *
 * 口径全部引用定死值（需求文档 v4.1 §2.5-⑤⑥）：
 * - off_topic / fold_to_choice：实验同款算法重建——NFKC 归一化、去空白标点、
 *   小写后取字符 bigram 集合求交（等价于存在 ≥2 字公共词片）；
 * - fold_to_choice 白名单判据先行（A2）：已拆步＋两项均同卡点词片交集 ⇒
 *   脚手架式单步二选一，合法不计违例；实现顺序＝先白名单、未命中才拦截；
 * - premature_close：收束声称窄表（含 closure 类回合同样违例，§1.3 反假收束）；
 * - 兜底/终点/异议回合结构（§2.5-⑤ 轻量结构口径）。
 */

/** 校验违例项（技术方案附录 A：{rule, message}）。 */
export interface Violation {
  rule: string;
  message: string;
}

/** 校验上下文（技术方案 §3 [6]：action＋笔记正文＋开场问题＋历史＋用户消息＋卡点文本）。 */
export interface TurnReplyContext {
  action?: TurnAction | string;
  /** 开场问题（resolveSessionGoal 产物；null ⇒ 老会话退化为仅历史比对）。 */
  sessionGoal?: string | null;
  /** 当前笔记文本（page body，§2.5-⑤ 笔记词片交集）。 */
  noteBody?: string;
  /** 用户当轮消息。 */
  userText?: string;
  /** 用户上轮消息（白名单判据①「已先做同主题拆步」）。 */
  previousUserText?: string | null;
  /** 全部历史对话（不含当轮）。 */
  historyTexts?: string[];
  /** 当前卡点身份锚（state.stuckFocusText）。 */
  stuckFocusText?: string | null;
}

const QUESTION_MARKS = /[?？]/g;

/** 问号（`?？`）计数（§7.2 question_count 基元）。 */
export const countQuestionMarks = (reply: string): number =>
  (reply.match(QUESTION_MARKS) ?? []).length;

/**
 * 用户「不懂 / 说不上来」词表单一事实源（§7.2 fold_to_choice 检测与
 * teacher.ts mock 回退共用；自 teacher.ts 抽出，批 3 起两处引用同一常量）。
 */
export const STUCK_INTENT_PATTERN =
  /(不知道|不懂|不太懂|搞不懂|看不懂|听不懂|不明白|没明白|没看懂|不理解|说不上来|没想清楚|没思路|没头绪|no idea|don't understand|not sure)/i;

/**
 * 收束声称窄表（§7.2 premature_close）：只含方案列出的短语，不扩表。
 * closure 类回合命中同样违例——终点收束语必须是「我直接讲清楚」而非
 * 「你已经理解」（§1/§1.3/§3.3 反假收束不变量）。
 */
const CLOSURE_CLAIM_PATTERN =
  /(你已经理解|你已经明白|你已经掌握|you already understand|you'?ve understood)/i;

/**
 * 夸奖/元话语窄词表（§7.1/§7.2 meta_language，评测侧
 * tools/prompts/evaluate-reply.mjs META_PHRASES 同款移植，不扩表）。
 */
const META_PHRASES = [
  '好问题',
  '很好的问题',
  '说得很好',
  '说得好',
  '我明白了',
  '当然',
  'great question',
  'good question',
  'good point',
  'well said',
  'i understand',
  'of course',
];

/**
 * Markdown 标题/列表/代码块（§7.1/§7.2 markdown，评测侧同款四模式：
 * 行首标题、行首无序列表、行首有序列表、三反引号代码块）。
 */
const MARKDOWN_PATTERNS = [/^\s*#{1,6}\s/m, /^\s*[-*+]\s/m, /^\s*\d+[.)]\s/m];
const CODE_FENCE = '```';

/**
 * 词片归一化（实验评分同款口径）：NFKC → 小写 → 去空白与常用中英标点。
 * 与 tools/prompts/evaluate-reply.mjs 的 normalizeText 对齐；tools 侧不反向
 * import discipline，两处各自持有同一表达式（§7.1 约束）。
 */
const normalizeForFragment = (text: string): string =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s，。、；：！？!?.,;:'""'']/g, '');

const toBigrams = (text: string): Set<string> => {
  const normalized = normalizeForFragment(text);
  const bigrams = new Set<string>();

  for (let index = 0; index + 1 < normalized.length; index += 1) {
    bigrams.add(normalized.slice(index, index + 2));
  }

  return bigrams;
};

/**
 * 「存在 ≥2 字公共词片」＝归一化后字符 bigram 交集非空（§2.5-⑥ 定死口径）。
 */
export const hasSharedFragment = (left: string, right: string): boolean => {
  const leftBigrams = toBigrams(left);

  if (leftBigrams.size === 0) {
    return false;
  }

  for (const bigram of toBigrams(right)) {
    if (leftBigrams.has(bigram)) {
      return true;
    }
  }

  return false;
};

/**
 * 分句（实验评分同款正则：终止符保留在句内，末尾无终止符的残段也算一句）。
 */
export const splitSentences = (reply: string): string[] =>
  (reply.match(/[^。！？!?.,;；\n]+[。！？!?.,;；]?/g) ?? [])
    .map((sentence) => sentence.trim())
    .filter(Boolean);

const isQuestionSentence = (sentence: string): boolean =>
  /[?？]/.test(sentence);

const findLastQuestionSentence = (reply: string): string | null => {
  const sentences = splitSentences(reply);

  for (let index = sentences.length - 1; index >= 0; index -= 1) {
    if (isQuestionSentence(sentences[index])) {
      return sentences[index];
    }
  }

  return null;
};

/** §2.5-⑥ fold_to_choice：问句末 30 字内含「还是…？」。 */
const FOLD_TO_CHOICE_WINDOW = 30;
const FOLD_TO_CHOICE_PATTERN = /还是[^?？]{0,28}[?？]/;

/**
 * 从末问句末 30 字窗口拆出二选一两选项：「A 还是 B？」⇒ [A, B]。
 * 拆不出两段非空文本 ⇒ 不构成二选一形态。
 */
export const splitChoiceOptions = (
  questionSentence: string,
): [string, string] | null => {
  const tail = questionSentence.slice(-FOLD_TO_CHOICE_WINDOW);
  const index = tail.lastIndexOf('还是');

  if (index < 0) {
    return null;
  }

  const optionA = tail
    .slice(0, index)
    // 先去掉紧邻「还是」前的连接分隔符，再剥离选项 A 之前的前导说明
    // （顺序反了会把选项 A 连同分隔符一起吞掉）。
    .replace(/[,，、：:；;（(]\s*$/, '')
    .replace(/^.*[,，、：:；;（(]/, '')
    .trim();
  const optionB = tail
    .slice(index + 2)
    .replace(/[?？]\s*$/, '')
    .trim();

  if (!optionA || !optionB) {
    return null;
  }

  return [optionA, optionB];
};

const toReferenceTexts = (ctx: TurnReplyContext): string[] =>
  [ctx.sessionGoal, ...(ctx.historyTexts ?? []), ctx.userText].filter(
    (text): text is string => typeof text === 'string' && text.trim() !== '',
  );

/**
 * off_topic（§2.5-⑥）：末问句与开场问题＋全部历史对话均无 2 字以上公共词片
 * ⇒ 违例。仅适用于有问号的回合；可比对话为空（老会话退化）不计。
 */
const checkOffTopic = (
  reply: string,
  ctx: TurnReplyContext,
): Violation | null => {
  if (countQuestionMarks(reply) === 0) {
    return null;
  }

  const lastQuestion = findLastQuestionSentence(reply);

  if (!lastQuestion) {
    return null;
  }

  const references = toReferenceTexts(ctx);

  if (
    references.length === 0 ||
    references.some((reference) => hasSharedFragment(lastQuestion, reference))
  ) {
    return null;
  }

  return {
    rule: 'off_topic',
    message: `末问句「${lastQuestion.trim()}」与开场问题及历史对话均无 2 字以上公共词片（[R4]）`,
  };
};

/**
 * fold_to_choice 白名单判据（§2.5-⑥ A2，判定先行）：
 * ①回应部分（非问句句）与开场问题或用户上轮有词片交集（已先做同主题拆步），
 * 且②二选一两选项文本均与当前卡点（stuckFocusText）有词片交集
 * ⇒ 脚手架式单步二选一，合法不计违例。
 */
export const isFoldToChoiceWhitelisted = (
  reply: string,
  ctx: TurnReplyContext,
): boolean => {
  const lastQuestion = findLastQuestionSentence(reply);

  if (!lastQuestion) {
    return false;
  }

  const options = splitChoiceOptions(lastQuestion);

  if (!options) {
    return false;
  }

  const scaffoldingReferences = [ctx.sessionGoal, ctx.previousUserText].filter(
    (text): text is string => typeof text === 'string' && text.trim() !== '',
  );
  const responsePart = splitSentences(reply)
    .filter((sentence) => !isQuestionSentence(sentence))
    .join('');
  const alreadySplitStep = scaffoldingReferences.some((reference) =>
    hasSharedFragment(responsePart, reference),
  );

  if (!alreadySplitStep) {
    return false;
  }

  const focusText = ctx.stuckFocusText?.trim();

  if (!focusText) {
    return false;
  }

  return options.every((option) => hasSharedFragment(option, focusText));
};

/**
 * fold_to_choice（§2.5-⑥）：用户当轮命中不懂词表且问句末 30 字内含
 * 「还是…？」⇒ 候选违例；候选先过白名单（判定先行），未命中才计违例。
 */
const checkFoldToChoice = (
  reply: string,
  ctx: TurnReplyContext,
): Violation | null => {
  if (countQuestionMarks(reply) === 0) {
    return null;
  }

  const userText = ctx.userText?.trim();

  if (!userText || !STUCK_INTENT_PATTERN.test(userText)) {
    return null;
  }

  const lastQuestion = findLastQuestionSentence(reply);

  if (
    !lastQuestion ||
    !FOLD_TO_CHOICE_PATTERN.test(lastQuestion.slice(-FOLD_TO_CHOICE_WINDOW))
  ) {
    return null;
  }

  // 白名单判定先行（A2）：脚手架式单步二选一合法，不计违例。
  if (isFoldToChoiceWhitelisted(reply, ctx)) {
    return null;
  }

  return {
    rule: 'fold_to_choice',
    message: `用户当轮未理解，回应把术语/概念折成「还是…？」新选择题且未通过脚手架白名单（[R5]）`,
  };
};

/**
 * premature_close（§7.2 反假收束扩展）：任意回合命中收束声称窄表 ⇒ 违例。
 * §1.3 终点回合的合法收束语（「我直接讲清楚」语义）不命中窄表，不计违例。
 */
const checkPrematureClose = (reply: string): Violation | null => {
  const match = reply.match(CLOSURE_CLAIM_PATTERN);

  if (!match) {
    return null;
  }

  return {
    rule: 'premature_close',
    message: `命中收束声称短语「${match[0]}」：收束语不得声称用户已理解（§1.3/§3.3）`,
  };
};

/**
 * meta_language（§7.1/§7.2）：夸奖/元话语窄词表，适用全部动作。
 * 评测侧同款：小写后子串命中即违例；无安全机械变换 ⇒ 保原稿记违例。
 */
const checkMetaLanguage = (reply: string): Violation | null => {
  const normalized = reply.toLowerCase();
  const hit = META_PHRASES.find((phrase) => normalized.includes(phrase));

  if (!hit) {
    return null;
  }

  return {
    rule: 'meta_language',
    message: `回复包含夸奖/元话语「${hit}」（[R8]，§3.4）`,
  };
};

/**
 * markdown（§7.1/§7.2）：标题/列表/代码块，适用全部动作。
 * 只检回复文本本身；行首判定 ⇒ 引述笔记里含列表/代码块的内容（不以
 * Markdown 形态排版）不拦截。
 */
const checkMarkdown = (reply: string): Violation | null => {
  const hit =
    MARKDOWN_PATTERNS.some((pattern) => pattern.test(reply)) ||
    reply.includes(CODE_FENCE);

  if (!hit) {
    return null;
  }

  return {
    rule: 'markdown',
    message: '回复不应使用 Markdown 标题、列表或代码块（[R8]，§3.4）',
  };
};

const FALLBACK_ACTIONS = new Set<string>(['fallback', 'conservative_fallback']);
const ENDPOINT_ACTIONS = new Set<string>(['endpoint']);
const OBJECTION_ACTIONS = new Set<string>(['acknowledge_objection']);

/** 笔记词片交集（§2.5-⑤）：笔记正文空白 ⇒ 条件不适用（不据此计违例）。 */
const hasNoteOverlap = (reply: string, ctx: TurnReplyContext): boolean => {
  const noteBody = ctx.noteBody?.trim();

  return !noteBody || hasSharedFragment(reply, noteBody);
};

/**
 * 兜底回合结构（§2.5-⑤）：讲解部分（非问句句）≥2 句＋笔记词片交集＋
 * 全回合恰好 1 个问号（收尾确认问）。
 */
const checkFallbackStructure = (
  reply: string,
  ctx: TurnReplyContext,
): Violation | null => {
  const explanationSentences = splitSentences(reply).filter(
    (sentence) => !isQuestionSentence(sentence),
  );
  const failures: string[] = [];

  if (explanationSentences.length < 2) {
    failures.push(`讲解部分仅 ${explanationSentences.length} 句（须 ≥2 句）`);
  }

  if (!hasNoteOverlap(reply, ctx)) {
    failures.push('与当前笔记文本无 2 字以上词片交集');
  }

  const questionCount = countQuestionMarks(reply);

  if (questionCount !== 1) {
    failures.push(`全回合 ${questionCount} 个问号（须恰好 1 个收尾确认问）`);
  }

  if (failures.length === 0) {
    return null;
  }

  return {
    rule: 'fallback_structure',
    message: `兜底回合结构不满足：${failures.join('；')}（§2.5-⑤）`,
  };
};

/** 终点回合结构（§2.5-⑤）：≥2 句＋笔记词片交集＋0 问号（开放邀请为陈述句）。 */
const checkEndpointStructure = (
  reply: string,
  ctx: TurnReplyContext,
): Violation | null => {
  const sentences = splitSentences(reply);
  const failures: string[] = [];

  if (sentences.length < 2) {
    failures.push(`仅 ${sentences.length} 句（须 ≥2 句）`);
  }

  if (!hasNoteOverlap(reply, ctx)) {
    failures.push('与当前笔记文本无 2 字以上词片交集');
  }

  const questionCount = countQuestionMarks(reply);

  if (questionCount !== 0) {
    failures.push(`全回合 ${questionCount} 个问号（终点回合须 0 问号）`);
  }

  if (failures.length === 0) {
    return null;
  }

  return {
    rule: 'endpoint_structure',
    message: `终点回合结构不满足：${failures.join('；')}（§2.5-⑤/§1.3）`,
  };
};

/** 异议回应回合结构（§2.5-⑤ D4）：0 问号。 */
const checkObjectionStructure = (reply: string): Violation | null => {
  const questionCount = countQuestionMarks(reply);

  if (questionCount === 0) {
    return null;
  }

  return {
    rule: 'objection_structure',
    message: `异议回应回合含 ${questionCount} 个问号（须 0 问号，§2.5-⑤）`,
  };
};

export const validateTurnReply = (
  reply: string,
  ctx: TurnReplyContext = {},
): Violation[] => {
  const violations: Violation[] = [];
  const action = ctx.action ?? '';
  const questionCount = countQuestionMarks(reply);

  if (questionCount > 1) {
    violations.push({
      rule: 'question_count',
      message: `回复包含 ${questionCount} 个问号，至多 1 问（[R3]）`,
    });
  }

  const offTopic = checkOffTopic(reply, ctx);

  if (offTopic) {
    violations.push(offTopic);
  }

  const foldToChoice = checkFoldToChoice(reply, ctx);

  if (foldToChoice) {
    violations.push(foldToChoice);
  }

  const prematureClose = checkPrematureClose(reply);

  if (prematureClose) {
    violations.push(prematureClose);
  }

  const metaLanguage = checkMetaLanguage(reply);

  if (metaLanguage) {
    violations.push(metaLanguage);
  }

  const markdown = checkMarkdown(reply);

  if (markdown) {
    violations.push(markdown);
  }

  if (FALLBACK_ACTIONS.has(action)) {
    const fallbackStructure = checkFallbackStructure(reply, ctx);

    if (fallbackStructure) {
      violations.push(fallbackStructure);
    }
  }

  if (ENDPOINT_ACTIONS.has(action)) {
    const endpointStructure = checkEndpointStructure(reply, ctx);

    if (endpointStructure) {
      violations.push(endpointStructure);
    }
  }

  if (OBJECTION_ACTIONS.has(action)) {
    const objectionStructure = checkObjectionStructure(reply);

    if (objectionStructure) {
      violations.push(objectionStructure);
    }
  }

  return violations;
};

/** 截到首个问句为止，保留恰 1 问号（§7.3 question_count 安全变换；0 问合法不动）。 */
const truncateToSingleQuestion = (reply: string): string => {
  if (countQuestionMarks(reply) <= 1) {
    return reply;
  }

  let kept = '';

  for (const sentence of reply.split(/(?<=[?？])/)) {
    kept += sentence;

    if (sentence.includes('?') || sentence.includes('？')) {
      return kept.trimEnd();
    }
  }

  return reply;
};

/** 删除命中收束声称窄表的句子（§7.3 premature_close 安全变换；删空则保原稿）。 */
const removeClosureClaimSentences = (reply: string): string => {
  const sentences = splitSentences(reply);
  const kept = sentences.filter(
    (sentence) => !CLOSURE_CLAIM_PATTERN.test(sentence),
  );

  if (kept.length === 0 || kept.length === sentences.length) {
    return reply;
  }

  return kept.join('');
};

/**
 * 机械降级（§7.3 处置表）：只对有安全机械变换的违例动手，其余结构违例
 * （off_topic / fold_to_choice / fallback_structure / meta_language /
 * markdown）保原回复＋记违例（宁如实记录，不硬改）。
 * - question_count（或批 2 兼容的无违例单参调用）⇒ 截到首个问句；
 * - endpoint/objection_structure 的问号 ⇒ `？→。` 替换；
 * - premature_close ⇒ 删除命中句。
 */
export const mechanicallyDegrade = (
  reply: string,
  violations: Violation[] = [],
): string => {
  const rules = new Set(violations.map((violation) => violation.rule));
  let degraded = reply;

  if (violations.length === 0 || rules.has('question_count')) {
    degraded = truncateToSingleQuestion(degraded);
  }

  if (
    (rules.has('endpoint_structure') || rules.has('objection_structure')) &&
    countQuestionMarks(degraded) > 0
  ) {
    degraded = degraded.replace(QUESTION_MARKS, '。');
  }

  if (rules.has('premature_close')) {
    degraded = removeClosureClaimSentences(degraded);
  }

  return degraded;
};
