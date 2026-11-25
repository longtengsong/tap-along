import { randomUUID } from 'node:crypto';
import {
  buildTitleMessages,
  type TitlePromptOptions,
} from '../prompts/title.ts';
import type { StructuredCompletion } from './structured-completion.ts';
import { MAX_TITLE_LENGTH, normalizeTitle } from './validators/title-output.ts';

export { MAX_TITLE_LENGTH, normalizeTitle };

/**
 * 标题本身只有一两个短句，但思考型模型会先消耗一部分输出预算；
 * 64 token 会把思考输出连同正文一起截断（正文为空或只剩残句），
 * 这里为思考输出预留余量，保证正文能够完整返回。
 */
export const TITLE_MAX_TOKENS = 512;
const TITLE_TIMEOUT_MS = 8_000;

export interface TitleGenerator {
  generate(body: string, options?: TitlePromptOptions): Promise<string>;
}

export class ModelTitleGenerator implements TitleGenerator {
  private readonly completion: StructuredCompletion;

  constructor(completion: StructuredCompletion) {
    this.completion = completion;
  }

  async generate(
    body: string,
    options: TitlePromptOptions = {},
  ): Promise<string> {
    const content = await this.completion.complete(
      buildTitleMessages(body, options),
      {
        // 与 teacher 链路一致传入 requestId，开发者模式下标题请求同样落库。
        requestId: `title-${randomUUID()}`,
        maxTokens: TITLE_MAX_TOKENS,
        timeoutMs: TITLE_TIMEOUT_MS,
      },
    );

    return normalizeTitle(content);
  }
}
