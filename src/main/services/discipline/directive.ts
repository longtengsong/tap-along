import type {
  DisciplineTurnPlan,
  TurnAction,
} from '../../../shared/discipline.ts';
import type { PageSnapshot } from '../../../shared/pages.ts';
import type { PromptCatalogValues } from '../../../shared/prompts.ts';
import type { DisciplineTurnInput } from '../../prompts/teacher-messages.ts';
import { renderPromptTemplate } from '../../prompts/teacher-context.ts';

/**
 * 回合指令渲染（技术方案 §6.2/§6.3/附录 A）：结构化 plan → 注入块字符串的
 * 三个槽位。不组装消息数组（组装在 teacher-messages）。
 */

/** §1.3 C5 定死句：endpointCount ≥3 ⇒ 下一次收束指令模板附加。 */
export const BUDGET_SUGGESTION_TEXT =
  '今天直接讲了不少——要不要换个问题重新开始？';

const DIRECTIVE_TEMPLATE_KEYS: Partial<
  Record<TurnAction, keyof PromptCatalogValues['teacher']['turnDirectives']>
> = {
  fallback: 'fallback',
  conservative_fallback: 'conservativeFallback',
  endpoint: 'endpoint',
  acknowledge_objection: 'acknowledgeObjection',
  close_conventional: 'closeConventional',
  confirm_topic_change: 'confirmTopicChange',
  after_endpoint_reply: 'afterEndpoint',
};

/** §6.3：开场问题＝guidance 生成的那一条；皆无 ⇒ null（老会话退化为仅历史比对）。 */
export const resolveSessionGoal = (page: PageSnapshot): string | null => {
  const teacherMessages = page.messages.filter(
    (message) => message.role === 'teacher' && message.text.trim() !== '',
  );
  const goalMessage = teacherMessages.find(
    (message) =>
      message.requestId === 'opening' ||
      (message.requestId?.startsWith('guidance-') ?? false),
  );

  return goalMessage?.text.trim() ?? teacherMessages[0]?.text.trim() ?? null;
};

const renderInstruction = (
  catalog: PromptCatalogValues,
  plan: DisciplineTurnPlan,
): string | null => {
  const templateKey = DIRECTIVE_TEMPLATE_KEYS[plan.action];

  if (!templateKey || !plan.injectInstruction) {
    return null;
  }

  return (
    catalog.teacher.turnDirectives[templateKey]
      .replaceAll(
        '{{budgetSuggestion}}',
        plan.budgetSuggestion ? BUDGET_SUGGESTION_TEXT : '',
      )
      .trim() || null
  );
};

export const renderTurnDirective = (
  catalog: PromptCatalogValues,
  plan: DisciplineTurnPlan,
  violations?: string[],
): DisciplineTurnInput => ({
  sessionGoal: plan.sessionGoal,
  instruction: renderInstruction(catalog, plan),
  ...(violations?.length && violations.some((item) => item.trim())
    ? {
        retryNote: renderPromptTemplate(
          catalog.teacher.turnDirectives.retryNote,
          { violations: violations.filter((item) => item.trim()).join('；') },
        ),
      }
    : {}),
});
