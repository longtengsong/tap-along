import { createHash } from 'node:crypto';
import type { PromptCatalogValues } from '../../shared/prompts.ts';
import {
  composeTeacherMessages,
  PROMPT_CATALOG,
  PROMPT_VERSION,
} from '../prompts/index.ts';
import { createModelGateway, type ModelGateway } from './model-gateway.ts';
import {
  getTeacherFailureCode,
  ProviderRequestError,
} from './provider-errors.ts';
import type { DeveloperPromptConfigService } from './developer-prompts.ts';
import type { TeacherRequestInspector } from './teacher-request-inspector.ts';
import type { ProviderConfigService } from './providers.ts';
import { renderTurnDirective } from './discipline/directive.ts';
import type { TeacherGenerator, TeacherGeneratorInput } from './teacher.ts';

type FetchLike = typeof fetch;

interface TeacherStreamOptions {
  configService: Pick<ProviderConfigService, 'resolveActive'>;
  fallback: TeacherGenerator;
  promptService?: Pick<DeveloperPromptConfigService, 'resolve'>;
  inspector?: Pick<
    TeacherRequestInspector,
    'recordSent' | 'recordFailed' | 'recordFallback' | 'recordCompleted'
  >;
  gateway?: ModelGateway;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

export { getTeacherFailureCode, ProviderRequestError };

const promptCatalogHash = (catalog: PromptCatalogValues) =>
  createHash('sha256')
    .update(JSON.stringify(catalog))
    .digest('hex')
    .slice(0, 16);

const streamTeacherReply = async function* (
  input: TeacherGeneratorInput,
  gateway: ModelGateway,
  promptCatalog: PromptCatalogValues,
  inspector: TeacherStreamOptions['inspector'],
  fallback: TeacherGenerator,
  timeoutMs: number,
): AsyncGenerator<string> {
  // 渲染时机（技术方案 §6.3）：compose 前用生效 catalog 把结构化 plan
  // 渲染成 DisciplineTurnInput；显式传入的 discipline 优先（测试/mock 用）。
  const discipline =
    input.discipline ??
    (input.disciplinePlan
      ? renderTurnDirective(
          promptCatalog,
          input.disciplinePlan,
          input.disciplineViolations,
        )
      : undefined);
  const messages = composeTeacherMessages(
    discipline === undefined ? input : { ...input, discipline },
    promptCatalog,
  );

  try {
    yield* gateway.stream(messages, {
      requestId: input.requestId,
      signal: input.signal,
      timeoutMs,
      promptVersion: PROMPT_VERSION,
      promptHash: promptCatalogHash(promptCatalog),
    });
  } catch (error) {
    if (
      error instanceof ProviderRequestError &&
      error.errorCode === 'PROVIDER_NOT_CONFIGURED'
    ) {
      if (input.requestId) {
        inspector?.recordFallback(input.requestId);
      }

      yield* fallback(input);
      return;
    }

    throw error;
  }
};

export const createModelAwareTeacherStream = ({
  configService,
  fallback,
  promptService,
  inspector,
  gateway,
  fetchImpl,
  timeoutMs = 60_000,
}: TeacherStreamOptions): TeacherGenerator => {
  const modelGateway =
    gateway ??
    createModelGateway({
      configService,
      inspector,
      fetchImpl,
      timeoutMs,
    });

  return async function* (input) {
    yield* streamTeacherReply(
      input,
      modelGateway,
      promptService?.resolve() ?? PROMPT_CATALOG,
      inspector,
      fallback,
      timeoutMs,
    );
  };
};
