import type {
  DisciplineRecord,
  DisciplineTurnPlan,
} from '../../../shared/discipline.ts';
import type { PageSnapshot } from '../../../shared/pages.ts';
import type { TurnClassifier } from './classifier.ts';
import {
  mechanicallyDegrade,
  validateTurnReply,
  type TurnReplyContext,
  type Violation,
} from './reply-validator.ts';
import { resolveSessionGoal } from './directive.ts';
import {
  parseDisciplineState,
  reduceTurn,
  serializeDisciplineState,
} from './state.ts';

export { serializeDisciplineState } from './state.ts';
export type { Violation } from './reply-validator.ts';

/**
 * C 装配层（技术方案附录 A）：TeacherService 的唯一纪律依赖。
 * decide ＝ 读状态 → 分类 → reduceTurn；inspect ＝ 流结束后校验→处置
 * （§3 [6][7]、§7.3 处置表，批 3 装配，替换批 2 在 teacher.ts 的最小集调用）。
 */
export interface TurnDiscipline {
  decide(input: {
    page: PageSnapshot;
    userText: string;
    requestId?: string;
    signal?: AbortSignal;
  }): Promise<DisciplineTurnPlan>;
  inspect(input: {
    reply: string;
    ctx?: TurnReplyContext;
  }): TurnReplyInspection;
}

/** 校验→处置裁决（§7.3）：违例清单＋机械降级稿＋是否实际动稿。 */
export interface TurnReplyInspection {
  violations: Violation[];
  /** 机械降级后的稿件（无安全变换的违例保原稿；无违例即原稿）。 */
  degradedReply: string;
  mechanicallyDegraded: boolean;
}

export interface TurnDisciplineCoordinatorOptions {
  classifier: TurnClassifier;
  repository: {
    findDisciplineState(pageId: number): string | null;
  };
}

/**
 * 落盘状态（§7.3 方案级补充的接线）：机械降级轮计入既有派生保守门的
 * degradedStreak 通道——下一轮分类再降级 ⇒ T17 保守模式；分类成功 ⇒
 * T18「分类恢复后按计数继续」照常清零，恢复语义与 §2.5-④ 一致。
 * 分类本身已降级的轮（T16/T17）已被 reducer 计数，不再重复 bump。
 */
const toPersistedState = (
  plan: DisciplineTurnPlan,
  mechanicallyDegraded: boolean,
): DisciplineTurnPlan['nextState'] =>
  mechanicallyDegraded && plan.classification.label !== 'degraded'
    ? { ...plan.nextState, degradedStreak: plan.nextState.degradedStreak + 1 }
    : plan.nextState;

/** 裁决结果落盘前的字符串透传载荷（db 层类型无关）。 */
export const toPersistedDisciplineState = (
  plan: DisciplineTurnPlan,
  overrides: { mechanicallyDegraded?: boolean } = {},
): string =>
  serializeDisciplineState(
    toPersistedState(plan, overrides.mechanicallyDegraded === true),
  );

/**
 * 基础设施故障（状态不可读等）时的降级裁决（§2.5-④）：按「正常推进」渲染、
 * 禁发一切收束指令、计数冻结。调用方**不得落盘**该合成态——真实持久化状态
 * 不可读时，覆写等于清零；不写即冻结。
 */
export const createInfraDegradedPlan = (now: number): DisciplineTurnPlan =>
  reduceTurn(parseDisciplineState(null), 'degraded', now);

/** 审计记录（§2.5「裁决结果记入请求记录」；快照与实际落盘状态一致）。 */
export const toDisciplineRecord = (
  plan: DisciplineTurnPlan,
  overrides: { violations?: string[]; mechanicallyDegraded?: boolean } = {},
): DisciplineRecord => {
  const mechanicallyDegraded = overrides.mechanicallyDegraded === true;

  return {
    label: plan.classification.label,
    action: plan.action,
    degraded: plan.classification.label === 'degraded' ? true : undefined,
    ...(overrides.violations?.length
      ? { violations: overrides.violations }
      : {}),
    ...(mechanicallyDegraded ? { mechanicallyDegraded: true } : {}),
    stateSnapshot: toPersistedState(plan, mechanicallyDegraded),
  };
};

export const createTurnDiscipline = ({
  classifier,
  repository,
}: TurnDisciplineCoordinatorOptions): TurnDiscipline => ({
  async decide({ page, userText, requestId, signal }) {
    const raw = repository.findDisciplineState(page.id);
    const state = parseDisciplineState(raw);
    const sessionGoal = resolveSessionGoal(page);
    const result = await classifier.classify({
      page,
      sessionGoal,
      userText,
      ...(requestId ? { requestId } : {}),
      ...(signal ? { signal } : {}),
    });
    // 分类失败/契约非法 ⇒ 'degraded'（§2.5-④：降级渲染＋计数冻结，由 reduceTurn 执行）。
    const classification = result.ok ? result.classification : 'degraded';

    return reduceTurn(state, classification, Date.now(), sessionGoal, userText);
  },
  /**
   * 校验→处置编排（§3 [6][7]、§7.3）：validateTurnReply 先白名单后拦截，
   * 命中违例时仅对有安全机械变换的项降级；无违例或无安全变换 ⇒ 原稿照常。
   * 重试一次的生成编排留在 TeacherService（需要 generate 通道，#retry 不 emit chunk）。
   */
  inspect({ reply, ctx }) {
    const violations = validateTurnReply(reply, ctx ?? {});
    const degradedReply =
      violations.length > 0 ? mechanicallyDegrade(reply, violations) : reply;

    return {
      violations,
      degradedReply,
      mechanicallyDegraded: degradedReply !== reply,
    };
  },
});
