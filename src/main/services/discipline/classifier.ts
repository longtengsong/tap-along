import type {
  TurnClassification,
  TurnClassifierErrorCode,
} from '../../../shared/discipline.ts';
import type { PageSnapshot } from '../../../shared/pages.ts';
import {
  buildTurnClassificationMessages,
  type TurnHistoryMessage,
} from '../../prompts/turn-classification.ts';
import {
  parseTurnClassificationOutput,
  TurnClassificationError,
} from '../validators/turn-classification.ts';
import {
  createStructuredCompletion,
  type StructuredCompletion,
} from '../structured-completion.ts';
import { getTeacherFailureCode } from '../provider-errors.ts';
import type { ProviderConfigService } from '../providers.ts';

type FetchLike = typeof fetch;

export interface TurnClassifierInput {
  page: PageSnapshot;
  sessionGoal: string | null;
  userText: string;
  requestId?: string;
  signal?: AbortSignal;
}

export type TurnClassifierResult =
  | { ok: true; classification: TurnClassification }
  | { ok: false; errorCode: TurnClassifierErrorCode };

export interface TurnClassifier {
  classify(input: TurnClassifierInput): Promise<TurnClassifierResult>;
}

interface TurnClassifierOptions {
  configService: Pick<ProviderConfigService, 'resolveActive'>;
  completion?: StructuredCompletion;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

/**
 * 近 8 轮历史；排除当前轮（当前用户消息已随 beginTeacherTurn 落盘，
 * 会同时出现在 recent_turns 末项与 latest_user_message，重复注入会污染
 * sameSubQuestion 判定。过滤口径与 teacher.ts previousUserTexts 同款）。
 */
const toRecentTurns = (
  page: PageSnapshot,
  currentRequestId?: string,
): TurnHistoryMessage[] =>
  page.messages
    .filter(
      (message) =>
        (message.role === 'user' || message.role === 'teacher') &&
        message.text.trim() !== '' &&
        message.requestId !== currentRequestId,
    )
    .map((message) => ({
      role: message.role as 'user' | 'teacher',
      text: message.text,
    }));

const CONTRACT_RETRY_NOTE =
  'Your previous output was invalid. Return only a JSON object that matches the requested shape.';

/**
 * C1 意图分类器（技术方案 §5）：同模型单次 JSON 调用，复用
 * structured-completion → model-gateway；契约非法重试一次，传输类失败
 * 不重试；对外永不抛错，失败即返回降级结果（§2.5-④ 由状态机消费）。
 */
export const createTurnClassifier = ({
  configService,
  completion,
  fetchImpl,
  timeoutMs = 8_000,
}: TurnClassifierOptions): TurnClassifier => {
  const complete =
    completion ??
    createStructuredCompletion({ configService, fetchImpl, timeoutMs });

  return {
    async classify({
      page,
      sessionGoal,
      userText,
      requestId,
      signal,
    }): Promise<TurnClassifierResult> {
      const baseMessages = buildTurnClassificationMessages({
        sessionGoal,
        noteExcerpt: page.body,
        recentTurns: toRecentTurns(page, requestId),
        userText,
      });

      // 契约非法重试一次（照 guidance-planner 先例）；传输类失败直接降级。
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const messages =
          attempt === 0
            ? baseMessages
            : [
                ...baseMessages,
                { role: 'user' as const, content: CONTRACT_RETRY_NOTE },
              ];

        let content: string;

        try {
          content = await complete.complete(messages, {
            maxTokens: 120,
            signal,
            timeoutMs,
            ...(requestId ? { requestId: `${requestId}#classify` } : {}),
          });
        } catch (error) {
          return { ok: false, errorCode: getTeacherFailureCode(error) };
        }

        try {
          return {
            ok: true,
            classification: parseTurnClassificationOutput(content),
          };
        } catch (error) {
          if (!(error instanceof TurnClassificationError)) {
            return { ok: false, errorCode: getTeacherFailureCode(error) };
          }
        }
      }

      // 两次契约校验均非法 ⇒ 降级（§5.3：非法输出视同分类调用失败）。
      return { ok: false, errorCode: 'TEACHER_NO_RESPONSE' };
    },
  };
};

/**
 * 开发环境/测试路径的 mock 分类器（不依赖真实 key）：注入预置分类时原样
 * 返回；不注入时模拟「无 Provider」的必然降级路径（§1.3 mock 回退链）。
 */
export const createMockTurnClassifier = (
  preset?: TurnClassification | null,
): TurnClassifier => ({
  async classify() {
    return preset
      ? { ok: true as const, classification: preset }
      : { ok: false as const, errorCode: 'PROVIDER_NOT_CONFIGURED' };
  },
});
