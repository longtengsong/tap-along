import type {
  TurnClassification,
  TurnLabel,
} from '../../../shared/discipline.ts';

/**
 * 意图分类输出契约（技术方案 §5.3）：剥 code fence → 截 {…} → JSON.parse
 * → 严格字段校验，非法抛 TurnClassificationError。
 * 非法输出降级＝§2.5-④ 降级（单轮非法＝该轮降级；连续 2 轮含非法 ⇒ 保守模式）。
 */
export class TurnClassificationError extends Error {
  constructor(message = '意图分类输出不符合契约') {
    super(message);
    this.name = 'TurnClassificationError';
  }
}

const TURN_LABELS: readonly TurnLabel[] = [
  'progress',
  'not_understood',
  'term_question',
  'objection',
  'explain_request',
  'restated_or_satisfied',
  'topic_change_request',
];

const EXPLAIN_KINDS = new Set(['direct', 'teach']);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const extractJson = (content: string): unknown => {
  const withoutFence = content
    .replace(/^\s*```(?:json)?\s*/i, '')
    .replace(/\s*```\s*$/, '')
    .trim();
  const start = withoutFence.indexOf('{');
  const end = withoutFence.lastIndexOf('}');

  if (start < 0 || end <= start) {
    throw new TurnClassificationError();
  }

  try {
    return JSON.parse(withoutFence.slice(start, end + 1));
  } catch {
    throw new TurnClassificationError();
  }
};

export const parseTurnClassificationOutput = (
  content: string,
): TurnClassification => {
  const parsed = extractJson(content);

  if (!isRecord(parsed)) {
    throw new TurnClassificationError();
  }

  const { label, sameSubQuestion, explainKind } = parsed;

  if (typeof label !== 'string' || !TURN_LABELS.includes(label as TurnLabel)) {
    throw new TurnClassificationError();
  }

  // 缺必填布尔＝契约非法（§5.3：缺必填布尔视同分类调用失败）。
  if (typeof sameSubQuestion !== 'boolean') {
    throw new TurnClassificationError();
  }

  if (explainKind !== undefined && !EXPLAIN_KINDS.has(String(explainKind))) {
    throw new TurnClassificationError();
  }

  if (label === 'explain_request' && typeof explainKind !== 'string') {
    // explain_request 缺 explainKind ⇒ 契约非法（§5.3）。
    throw new TurnClassificationError();
  }

  return {
    label: label as TurnLabel,
    sameSubQuestion,
    ...(typeof explainKind === 'string'
      ? { explainKind: explainKind as 'direct' | 'teach' }
      : {}),
    ...(typeof parsed.reason === 'string' && parsed.reason.trim()
      ? { reason: parsed.reason.trim().slice(0, 120) }
      : {}),
  };
};
