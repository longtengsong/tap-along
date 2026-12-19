import type { AppErrorCode } from './errors.ts';

export interface PromptCatalogValues {
  provider: {
    connectionTest: string;
  };
  teacher: {
    system: string;
    languagePolicy: string;
    resume: string;
    maintenance: string;
    contextBoundary: string;
    compressedContextPolicy: string;
    context: {
      currentPage: string;
      closedPage: string;
      targetPage: string;
    };
    maintenanceAction: {
      edit: string;
      append: string;
    };
    /** 回合指令模板（纪律外置 v4.0.0；渲染后经 ask 模式注入消息末尾）。 */
    turnDirectives: {
      goalPreamble: string;
      fallback: string;
      conservativeFallback: string;
      endpoint: string;
      acknowledgeObjection: string;
      closeConventional: string;
      confirmTopicChange: string;
      afterEndpoint: string;
      retryNote: string;
    };
  };
}

export interface DeveloperPromptProfile {
  schemaVersion: 1;
  basePromptVersion: string;
  prompts: PromptCatalogValues;
  updatedAt: string;
}

export interface DeveloperPromptsResult {
  ok: boolean;
  prompts?: PromptCatalogValues;
  defaultPrompts?: PromptCatalogValues;
  basePromptVersion?: string;
  hasSavedProfile?: boolean;
  /**
   * 已保存 profile 结构完整但 catalog 校验不过（如缺 v4.0.0 新键 turnDirectives）
   * ⇒ 判因版本升级失效，已回退默认（技术方案 §6.5）。设置页据此展示提示。
   */
  profileInvalidated?: boolean;
  errorCode?: AppErrorCode;
}

export const DEVELOPER_PROMPTS_CHANNELS = {
  get: 'developer-prompts:get',
  save: 'developer-prompts:save',
  reset: 'developer-prompts:reset',
} as const;

export interface DeveloperPromptsBridge {
  getDeveloperPrompts?: () => Promise<DeveloperPromptsResult>;
  saveDeveloperPrompts?: (
    prompts: PromptCatalogValues,
  ) => Promise<DeveloperPromptsResult>;
  resetDeveloperPrompts?: () => Promise<DeveloperPromptsResult>;
}
