import type { AppErrorCode } from './errors.ts';

/**
 * 教师纪律外置（需求文档 v4.1 §2.5、技术方案 §4/§5）的共享类型面。
 * 单一事实源：main 进程与 IPC 返回类型都从这里取；渲染层只消费审计记录。
 */

/** §4.1 持久化状态机的四个落盘态（保守模式是派生态，不落盘）。 */
export type DisciplineStatus =
  | 'advancing' // 正常推进：当前卡点计数 0
  | 'decomposing' // 拆步中：当前卡点已计 1 轮「未理解」（<2）
  | 'fallback_active' // 讲解兜底中（§1.2 已触发）
  | 'after_endpoint'; // 兜底终点后（§1.3 已渲染，该问题关闭）

/** §2.5-②③④④ 持久化状态（JSON 存 pages.discipline_state，字符串透传）。 */
export interface DisciplineState {
  status: DisciplineStatus;
  /** 当前卡点连续「未理解」计数（「连续」＝中间可插入不重置类回合，§2.5-②）。 */
  stuckConsecutive: number;
  /** 兜底激活后该卡点「未理解」累计（终点阈值＝2，§1.3）。 */
  fallbackUnresolved: number;
  /** 会话级终点触发次数（§1.3 预算：≥3 ⇒ 收束附建议换问题）。累计，24h 过期不清。 */
  endpointCount: number;
  /** 当前卡点身份锚：最近一轮被分类「未理解」的用户消息原文（截 120 字）。 */
  stuckFocusText: string | null;
  /** 连续分类降级轮数（§2.5-④ 保守模式判定）。 */
  degradedStreak: number;
  /** 上一轮时间戳（ms）。会话间隔 >24h ⇒ 连续计数清零（§4 D5）。 */
  lastTurnAt: number;
}

/** §2.5-① 七分类标注表的枚举字段（输出契约的 label）。 */
export type TurnLabel =
  | 'progress' // 正常推进（含半对半错）
  | 'not_understood' // 未理解（含空洞应答）
  | 'term_question' // 术语提问
  | 'objection' // 异议/挫败
  | 'explain_request' // 显式请求讲解
  | 'restated_or_satisfied' // 已复述/满足
  | 'topic_change_request'; // 请求转向

/** 意图分类器的输出契约（技术方案 §5.3）。 */
export interface TurnClassification {
  label: TurnLabel;
  /** §2.5-③ 卡点布尔字段：本轮「未理解」与上一「未理解」是否同一子问题。 */
  sameSubQuestion: boolean;
  /** §2.5-① D1 出口：direct ⇒ §1.3 终点；teach ⇒ §1.2 兜底。仅 explain_request 必填。 */
  explainKind?: 'direct' | 'teach';
  /** 审计用，≤120 字。 */
  reason?: string;
}

/** 分类不可用时的降级标记（§2.5-④）。 */
export interface DegradedClassification {
  label: 'degraded';
}

/** 回合动作（技术方案附录 A；转移表 §4.2 的 action 列）。 */
export type TurnAction =
  | 'advance'
  | 'break_down'
  | 'clarify'
  | 'acknowledge_objection'
  | 'fallback'
  | 'endpoint'
  | 'close_conventional'
  | 'confirm_topic_change'
  | 'after_endpoint_reply'
  | 'degraded_progress'
  | 'conservative_fallback';

/** 状态机单轮裁决产出（技术方案附录 A）。 */
export interface DisciplineTurnPlan {
  action: TurnAction;
  /** 序列化后随 completeTeacherTurn 同事务落盘。 */
  nextState: DisciplineState;
  /** 开场问题；null ⇒ 注入块省略 goalPreamble。 */
  sessionGoal: string | null;
  /** 是否需要非默认动作的回合指令模板。 */
  injectInstruction: boolean;
  /** §1.3 C5 预算：endpointCount ≥3 ⇒ 收束指令附建议换问题句。 */
  budgetSuggestion: boolean;
  /** 本轮是否建议收束（UI 软提示；降级轮恒 false）。 */
  suggestClose: boolean;
  /** 本轮是否允许收束类指令（降级轮恒 false，§2.5-④）。 */
  closureAllowed: boolean;
  classification: TurnClassification | DegradedClassification;
}

/** 裁决结果的请求记录字段（技术方案 §9.2，向后兼容可选）。 */
export interface DisciplineRecord {
  label: TurnLabel | 'degraded';
  action: TurnAction;
  degraded?: boolean;
  /** 违例规则 id＋计数说明（批 3 扩展；批 2 仅 question_count）。 */
  violations?: string[];
  mechanicallyDegraded?: boolean;
  /** 裁决时的计数快照（§2.5「裁决结果记入请求记录」）。 */
  stateSnapshot?: DisciplineState;
}

/** 分类降级时对外的错误码语义（复用既有码，不新增错误面）。 */
export type TurnClassifierErrorCode = AppErrorCode;
