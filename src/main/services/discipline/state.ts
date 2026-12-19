import type {
  DegradedClassification,
  DisciplineState,
  DisciplineStatus,
  DisciplineTurnPlan,
  TurnAction,
  TurnClassification,
} from '../../../shared/discipline.ts';

/**
 * C2 状态机（技术方案 §4）：纯函数 reducer＋序列化/解析＋24h 过期。
 * 不发请求、不碰 db；所有 §2.5 定死参数只在这里引用，不重设。
 */

/** §1.2 触发①＝同一卡点连续 2 轮「未理解」（§2.5-② 兜底触发）。 */
export const FALLBACK_TRIGGER_THRESHOLD = 2;
/** §1.3 终点阈值＝兜底触发+2（硬约束 ≥ 兜底触发+1；兜底回合单独计数）。 */
export const ENDPOINT_THRESHOLD = 2;
/** 单卡点引导尝试上限 4 轮＝2+2 导出（§4.2 派生量），不另设计数器。 */
export const SINGLE_STUCK_POINT_LIMIT =
  FALLBACK_TRIGGER_THRESHOLD + ENDPOINT_THRESHOLD;
/** §1.3 C5：会话级终点触发 ≥3 ⇒ 下一次收束附建议换问题句。 */
export const ENDPOINT_BUDGET_THRESHOLD = 3;
/** §4 D5：会话间隔 >24h ⇒ 连续计数清零（累计与终点次数保留）。 */
export const DAY_BOUNDARY_MS = 24 * 60 * 60 * 1000;
/** §4.1 卡点身份锚截断长度。 */
export const STUCK_FOCUS_TEXT_LIMIT = 120;

const DISCIPLINE_STATUSES = new Set<DisciplineStatus>([
  'advancing',
  'decomposing',
  'fallback_active',
  'after_endpoint',
]);

export const createInitialDisciplineState = (): DisciplineState => ({
  status: 'advancing',
  stuckConsecutive: 0,
  fallbackUnresolved: 0,
  endpointCount: 0,
  stuckFocusText: null,
  degradedStreak: 0,
  lastTurnAt: 0,
});

/** 保守模式＝派生态：degradedStreak ≥ 2（§4.1，不持久化）。 */
export const isConservative = (state: DisciplineState): boolean =>
  state.degradedStreak >= FALLBACK_TRIGGER_THRESHOLD;

const isCountingField = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= 0 &&
  value <= Number.MAX_SAFE_INTEGER;

/**
 * 严格校验解析：非法/缺字段 → 初始态（技术方案 §4.5）。
 * db 层只透传字符串，解析失败的后果是计数清零重来，与 24h 过期同语义。
 */
export const parseDisciplineState = (raw: string | null): DisciplineState => {
  if (raw === null || raw.trim() === '') {
    return createInitialDisciplineState();
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(raw);
  } catch {
    return createInitialDisciplineState();
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return createInitialDisciplineState();
  }

  const candidate = parsed as Record<string, unknown>;

  if (
    !DISCIPLINE_STATUSES.has(candidate.status as DisciplineStatus) ||
    !isCountingField(candidate.stuckConsecutive) ||
    !isCountingField(candidate.fallbackUnresolved) ||
    !isCountingField(candidate.endpointCount) ||
    !isCountingField(candidate.degradedStreak) ||
    !isCountingField(candidate.lastTurnAt) ||
    !(
      candidate.stuckFocusText === null ||
      typeof candidate.stuckFocusText === 'string'
    )
  ) {
    return createInitialDisciplineState();
  }

  return {
    status: candidate.status as DisciplineStatus,
    stuckConsecutive: candidate.stuckConsecutive,
    fallbackUnresolved: candidate.fallbackUnresolved,
    endpointCount: candidate.endpointCount,
    stuckFocusText: candidate.stuckFocusText,
    degradedStreak: candidate.degradedStreak,
    lastTurnAt: candidate.lastTurnAt,
  };
};

export const serializeDisciplineState = (state: DisciplineState): string =>
  JSON.stringify({
    status: state.status,
    stuckConsecutive: state.stuckConsecutive,
    fallbackUnresolved: state.fallbackUnresolved,
    endpointCount: state.endpointCount,
    stuckFocusText: state.stuckFocusText,
    degradedStreak: state.degradedStreak,
    lastTurnAt: state.lastTurnAt,
  });

/** §4 D5（载入口径）：间隔 >24h ⇒ 连续计数清零；after_endpoint 保留；endpointCount 保留。 */
const applyDayBoundary = (
  state: DisciplineState,
  now: number,
): DisciplineState => {
  if (now - state.lastTurnAt <= DAY_BOUNDARY_MS) {
    return state;
  }

  return {
    ...state,
    status: state.status === 'after_endpoint' ? 'after_endpoint' : 'advancing',
    stuckConsecutive: 0,
    fallbackUnresolved: 0,
    degradedStreak: 0,
  };
};

/** §4.2 派生量：endpointCount ≥3 ⇒ 下一次收束（T11/T7/T12）附建议换问题句。 */
const budgetSuggestionFor = (
  endpointCount: number,
  action: TurnAction,
): boolean =>
  endpointCount >= ENDPOINT_BUDGET_THRESHOLD &&
  (action === 'endpoint' || action === 'close_conventional');

const closePlan = (
  endpointCount: number,
  action: TurnAction,
): {
  injectInstruction: boolean;
  budgetSuggestion: boolean;
  suggestClose: boolean;
  closureAllowed: boolean;
} => ({
  injectInstruction: true,
  budgetSuggestion: budgetSuggestionFor(endpointCount, action),
  suggestClose: true,
  closureAllowed: true,
});

const noClosePlan = (injectInstruction: boolean) => ({
  injectInstruction,
  budgetSuggestion: false,
  suggestClose: false,
  closureAllowed: false,
});

/** 卡点身份锚：本轮「未理解」的用户消息原文（截 120 字）。 */
const toFocusText = (userText: string): string | null =>
  userText.trim().slice(0, STUCK_FOCUS_TEXT_LIMIT) || null;

/**
 * 转移表 T1–T18＋24h 过期（技术方案 §4.2，逐条映射需求文档定死规则）。
 * 纯函数；classification 为 'degraded' 时进入 §2.5-④ 降级分支（T16/T17）。
 * userText 仅供 stuckFocusText 记录卡点身份锚（附录 A 签名上的可选扩展）。
 */
export const reduceTurn = (
  state: DisciplineState,
  classification: TurnClassification | DegradedClassification | 'degraded',
  now: number,
  sessionGoal: string | null = null,
  userText = '',
): DisciplineTurnPlan => {
  const previous = applyDayBoundary(state, now);
  const at = now;

  // T16/T17：分类降级——全部计数冻结（不增不清），degradedStreak 继续累计；
  // 禁发一切收束指令（suggestClose/closureAllowed 恒 false，§2.5-④）。
  if (classification === 'degraded' || classification.label === 'degraded') {
    const degradedStreak = previous.degradedStreak + 1;
    const conservative = degradedStreak >= FALLBACK_TRIGGER_THRESHOLD;

    return {
      action: conservative ? 'conservative_fallback' : 'degraded_progress',
      nextState: {
        ...previous,
        degradedStreak,
        lastTurnAt: at,
      },
      sessionGoal,
      ...(conservative ? noClosePlan(true) : noClosePlan(false)),
      classification: { label: 'degraded' },
    };
  }

  // T18：分类成功（含保守模式恢复）⇒ degradedStreak 清零，从冻结计数继续。
  const base: DisciplineState = {
    ...previous,
    degradedStreak: 0,
    lastTurnAt: at,
  };
  const label = classification.label;

  // after_endpoint（T15）：该问题已关闭，任意内容类分类不再计数、不回单问推进；
  // 仅「直接告知」（T12）与「请求转向」（T14）按 any 行照常生效。
  if (
    previous.status === 'after_endpoint' &&
    !(
      (label === 'explain_request' &&
        classification.explainKind === 'direct') ||
      label === 'topic_change_request'
    )
  ) {
    return {
      action: 'after_endpoint_reply',
      nextState: base,
      sessionGoal,
      ...noClosePlan(true),
      classification,
    };
  }

  switch (label) {
    // T1 正常推进（含半对半错）：重置当前卡点计数（§2.5-①）。
    case 'progress': {
      return {
        action: 'advance',
        nextState: {
          ...base,
          status: 'advancing',
          stuckConsecutive: 0,
          fallbackUnresolved: 0,
          stuckFocusText: null,
        },
        sessionGoal,
        ...noClosePlan(false),
        classification,
      };
    }

    case 'not_understood': {
      if (previous.status === 'fallback_active') {
        // T8：卡点切换 ⇒ 丢弃旧计数（含兜底计数），兜底对象随旧卡点消失（§2.5-③）。
        if (!classification.sameSubQuestion) {
          return {
            action: 'break_down',
            nextState: {
              ...base,
              status: 'decomposing',
              stuckConsecutive: 1,
              fallbackUnresolved: 0,
              stuckFocusText: toFocusText(userText),
            },
            sessionGoal,
            ...noClosePlan(false),
            classification,
          };
        }

        const fallbackUnresolved = previous.fallbackUnresolved + 1;

        if (fallbackUnresolved < ENDPOINT_THRESHOLD) {
          // T6：兜底内未理解（含空洞应答）⇒ 单独计数、不重讲（§1.2/§2.5-②）。
          return {
            action: 'fallback',
            nextState: {
              ...base,
              status: 'fallback_active',
              fallbackUnresolved,
            },
            sessionGoal,
            ...noClosePlan(true),
            classification,
          };
        }

        // T7：兜底内再 2 轮 ⇒ 终点；endpointCount+1；本轮 suggestClose=true（§1.3）。
        return {
          action: 'endpoint',
          nextState: {
            ...base,
            status: 'after_endpoint',
            endpointCount: previous.endpointCount + 1,
            stuckConsecutive: 0,
            fallbackUnresolved: 0,
            stuckFocusText: null,
          },
          sessionGoal,
          ...closePlan(base.endpointCount, 'endpoint'),
          classification,
        };
      }

      // T3：拆步中同一卡点再未理解 ⇒ 兜底触发（本轮即渲染兜底回合，§1.2）。
      if (previous.status === 'decomposing' && classification.sameSubQuestion) {
        return {
          action: 'fallback',
          nextState: {
            ...base,
            status: 'fallback_active',
            stuckConsecutive: FALLBACK_TRIGGER_THRESHOLD,
            fallbackUnresolved: 0,
            stuckFocusText: toFocusText(userText),
          },
          sessionGoal,
          ...noClosePlan(true),
          classification,
        };
      }

      // T2/T4：首个未理解（advancing）或卡点切换（decomposing＋SS=false）⇒ 计 1 轮拆步；
      // §2.5-③ 采纳简化：切换即丢弃旧计数。
      return {
        action: 'break_down',
        nextState: {
          ...base,
          status: 'decomposing',
          stuckConsecutive: 1,
          fallbackUnresolved: 0,
          stuckFocusText: toFocusText(userText),
        },
        sessionGoal,
        ...noClosePlan(false),
        classification,
      };
    }

    // T9 术语提问：不计数、不重置（澄清豁免回合，R6 基础渲染）。
    case 'term_question': {
      return {
        action: 'clarify',
        nextState: base,
        sessionGoal,
        ...noClosePlan(false),
        classification,
      };
    }

    // T10 异议/挫败：不计数、不重置；注入回应异议指令（0 问号，D4）。
    case 'objection': {
      return {
        action: 'acknowledge_objection',
        nextState: base,
        sessionGoal,
        ...noClosePlan(true),
        classification,
      };
    }

    // T11 已复述/满足：计数清零；常规收束（§3.3 判据路径①）。
    case 'restated_or_satisfied': {
      return {
        action: 'close_conventional',
        nextState: {
          ...base,
          status: 'advancing',
          stuckConsecutive: 0,
          fallbackUnresolved: 0,
          stuckFocusText: null,
        },
        sessionGoal,
        ...closePlan(base.endpointCount, 'close_conventional'),
        classification,
      };
    }

    case 'explain_request': {
      // T12（any）：「别问了直接告知」⇒ 跳过全部计轮直接 §1.3 终点（D1）。
      if (classification.explainKind === 'direct') {
        return {
          action: 'endpoint',
          nextState: {
            ...base,
            status: 'after_endpoint',
            endpointCount: previous.endpointCount + 1,
            stuckConsecutive: 0,
            fallbackUnresolved: 0,
            stuckFocusText: null,
          },
          sessionGoal,
          ...closePlan(base.endpointCount, 'endpoint'),
          classification,
        };
      }

      // T13（非 after_endpoint）：「讲讲」⇒ 跳过计轮直入 §1.2 兜底；
      // stuck/fallback 保持原值，兜底计数从 0 起算（§2.5-①）。
      return {
        action: 'fallback',
        nextState: {
          ...base,
          status: 'fallback_active',
          fallbackUnresolved: 0,
        },
        sessionGoal,
        ...noClosePlan(true),
        classification,
      };
    }

    // T14（any）：请求转向 ⇒ 新会话语义；卡点计数全部清零。
    // endpointCount 保留：字段口径「累计，不清零」（§1.3 预算），预算建议
    // 不进本动作（派生量只挂 T11/T7/T12），不会产生冗余换题建议。
    case 'topic_change_request': {
      return {
        action: 'confirm_topic_change',
        nextState: {
          ...base,
          stuckConsecutive: 0,
          fallbackUnresolved: 0,
          stuckFocusText: null,
        },
        sessionGoal,
        ...closePlan(base.endpointCount, 'confirm_topic_change'),
        classification,
      };
    }
  }
};
