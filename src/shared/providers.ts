import type { AppErrorCode } from './errors.ts';

export const MODEL_PROVIDER_IDS = [
  'deepseek',
  'openai',
  'anthropic',
  'gemini',
  'moonshot',
  'qwen',
  'zhipu',
  'openrouter',
  'custom',
] as const;

export type ModelProviderId = (typeof MODEL_PROVIDER_IDS)[number];

export type ImageInputMode = 'auto' | 'off';
export type ImageCapabilityStatus = 'supported' | 'unsupported' | 'unknown';

export const imageCapabilityKey = (
  providerId: string,
  model: string,
  baseUrl: string,
) => `${providerId}\u0000${model}\u0000${baseUrl}`;

export const isValidProviderBaseUrl = (value: string) => {
  try {
    const url = new URL(value);
    const localHosts = new Set(['localhost', '127.0.0.1', '[::1]']);

    if (url.username || url.password) {
      return false;
    }

    return (
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && localHosts.has(url.hostname))
    );
  } catch {
    return false;
  }
};

export interface ModelProviderPreset {
  id: ModelProviderId;
  /** 显示名。预设 id 的名称以此为准，不读取存储值；纯专有名词，不做 i18n。 */
  name: string;
  /** 空串 = 必须用户填写（仅 custom）。不含 /chat/completions 后缀。 */
  defaultBaseUrl: string;
  defaultModel: string;
  /** i18n key：模型名输入框占位文案 */
  modelPlaceholderKey: string;
  /** i18n key：去哪拿 API Key */
  keyHintKey: string;
  /** 控制台链接，仅展示/复制，不由 main 自动打开 */
  keyUrl?: string;
  /** i18n key：兼容端点限制备注 */
  noteKey?: string;
  /** 仅 custom：可改 name，baseUrl 必填 */
  isCustom: boolean;
}

const presetI18n = (
  id: ModelProviderId,
  field: 'modelPlaceholder' | 'keyHint' | 'note',
) => `settings.providerPresets.${id}.${field}`;

/**
 * 预设定义唯一来源。`Record<ModelProviderId, …>` 让「新增 id 但漏配 preset」
 * 变成 typecheck 错误；数组与映射都由它和 MODEL_PROVIDER_IDS 派生。
 */
const PRESET_DEFINITIONS: Record<ModelProviderId, ModelProviderPreset> = {
  deepseek: {
    id: 'deepseek',
    name: 'DeepSeek',
    defaultBaseUrl: 'https://api.deepseek.com',
    defaultModel: 'deepseek-chat',
    modelPlaceholderKey: presetI18n('deepseek', 'modelPlaceholder'),
    keyHintKey: presetI18n('deepseek', 'keyHint'),
    keyUrl: 'https://platform.deepseek.com/api_keys',
    isCustom: false,
  },
  openai: {
    id: 'openai',
    name: 'OpenAI',
    defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini',
    modelPlaceholderKey: presetI18n('openai', 'modelPlaceholder'),
    keyHintKey: presetI18n('openai', 'keyHint'),
    keyUrl: 'https://platform.openai.com/api-keys',
    noteKey: presetI18n('openai', 'note'),
    isCustom: false,
  },
  anthropic: {
    id: 'anthropic',
    name: 'Anthropic',
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    defaultModel: 'claude-sonnet-4-5',
    modelPlaceholderKey: presetI18n('anthropic', 'modelPlaceholder'),
    keyHintKey: presetI18n('anthropic', 'keyHint'),
    keyUrl: 'https://console.anthropic.com/settings/keys',
    noteKey: presetI18n('anthropic', 'note'),
    isCustom: false,
  },
  gemini: {
    id: 'gemini',
    name: 'Google Gemini',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    defaultModel: 'gemini-2.5-flash',
    modelPlaceholderKey: presetI18n('gemini', 'modelPlaceholder'),
    keyHintKey: presetI18n('gemini', 'keyHint'),
    keyUrl: 'https://aistudio.google.com/apikey',
    noteKey: presetI18n('gemini', 'note'),
    isCustom: false,
  },
  moonshot: {
    id: 'moonshot',
    name: 'Moonshot (Kimi)',
    defaultBaseUrl: 'https://api.moonshot.cn/v1',
    defaultModel: 'moonshot-v1-8k',
    modelPlaceholderKey: presetI18n('moonshot', 'modelPlaceholder'),
    keyHintKey: presetI18n('moonshot', 'keyHint'),
    keyUrl: 'https://platform.moonshot.cn/console/api-keys',
    noteKey: presetI18n('moonshot', 'note'),
    isCustom: false,
  },
  qwen: {
    id: 'qwen',
    name: '通义千问 (DashScope)',
    defaultBaseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen-plus',
    modelPlaceholderKey: presetI18n('qwen', 'modelPlaceholder'),
    keyHintKey: presetI18n('qwen', 'keyHint'),
    keyUrl: 'https://bailian.console.aliyun.com/',
    noteKey: presetI18n('qwen', 'note'),
    isCustom: false,
  },
  zhipu: {
    id: 'zhipu',
    name: '智谱 GLM',
    defaultBaseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4-flash',
    modelPlaceholderKey: presetI18n('zhipu', 'modelPlaceholder'),
    keyHintKey: presetI18n('zhipu', 'keyHint'),
    keyUrl: 'https://open.bigmodel.cn/usercenter/apikeys',
    noteKey: presetI18n('zhipu', 'note'),
    isCustom: false,
  },
  openrouter: {
    id: 'openrouter',
    name: 'OpenRouter',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'openai/gpt-4o-mini',
    modelPlaceholderKey: presetI18n('openrouter', 'modelPlaceholder'),
    keyHintKey: presetI18n('openrouter', 'keyHint'),
    keyUrl: 'https://openrouter.ai/keys',
    noteKey: presetI18n('openrouter', 'note'),
    isCustom: false,
  },
  custom: {
    id: 'custom',
    name: 'Custom provider',
    defaultBaseUrl: '',
    defaultModel: '',
    modelPlaceholderKey: presetI18n('custom', 'modelPlaceholder'),
    keyHintKey: presetI18n('custom', 'keyHint'),
    isCustom: true,
  },
};

export const MODEL_PROVIDER_PRESET_MAP: Record<
  ModelProviderId,
  ModelProviderPreset
> = PRESET_DEFINITIONS;

/** 顺序 = MODEL_PROVIDER_IDS = UI 顺序 */
export const MODEL_PROVIDER_PRESETS: readonly ModelProviderPreset[] =
  MODEL_PROVIDER_IDS.map((id) => MODEL_PROVIDER_PRESET_MAP[id]);

export const DEFAULT_PROVIDER_ID: ModelProviderId = 'deepseek';

export const providerPreset = (id: ModelProviderId): ModelProviderPreset =>
  MODEL_PROVIDER_PRESET_MAP[id];

export interface ModelProviderView {
  id: ModelProviderId;
  name: string;
  model: string;
  baseUrl: string;
  configured: boolean;
  active: boolean;
  isCustom: boolean;
  imageInput: ImageInputMode;
  imageCapability: ImageCapabilityStatus;
}

export interface ModelProviderState {
  providers: ModelProviderView[];
  activeProvider: ModelProviderId;
  secureStorageAvailable: boolean;
}

export interface ModelProviderResult {
  ok: boolean;
  provider?: ModelProviderView;
  errorCode?: AppErrorCode;
}

export interface ModelProviderListResult {
  ok: boolean;
  state?: ModelProviderState;
  errorCode?: AppErrorCode;
}

export interface ProviderConnectionResult {
  ok: boolean;
  errorCode?: AppErrorCode;
}

export interface SaveModelProviderPayload {
  id: ModelProviderId;
  name?: string;
  model: string;
  baseUrl?: string;
  apiKey?: string;
  imageInput?: ImageInputMode;
}

export interface ProviderImageCapabilityResult {
  ok: boolean;
  status?: ImageCapabilityStatus;
  errorCode?: AppErrorCode;
}

export const PROVIDER_CHANNELS = {
  list: 'providers:list',
  get: 'providers:get',
  save: 'providers:save',
  clearKey: 'providers:clear-key',
  setActive: 'providers:set-active',
  test: 'providers:test',
  probeImages: 'providers:probe-images',
} as const;

export interface ProviderBridge {
  listProviders?: () => Promise<ModelProviderListResult>;
  getProvider?: (id: ModelProviderId) => Promise<ModelProviderResult>;
  saveProvider?: (
    payload: SaveModelProviderPayload,
  ) => Promise<ModelProviderListResult>;
  clearProviderKey?: (id: ModelProviderId) => Promise<ModelProviderListResult>;
  setActiveProvider?: (id: ModelProviderId) => Promise<ModelProviderListResult>;
  testProvider?: (id: ModelProviderId) => Promise<ProviderConnectionResult>;
  probeProviderImages?: (
    id: ModelProviderId,
  ) => Promise<ProviderImageCapabilityResult>;
}
