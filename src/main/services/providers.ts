import type { AppErrorCode } from '../../shared/errors.ts';
import {
  DEFAULT_PROVIDER_ID,
  MODEL_PROVIDER_IDS,
  imageCapabilityKey,
  isValidProviderBaseUrl,
  providerPreset,
  type ImageCapabilityStatus,
  type ImageInputMode,
  type ModelProviderId,
  type ModelProviderListResult,
  type ModelProviderResult,
  type ModelProviderState,
  type ModelProviderView,
  type SaveModelProviderPayload,
} from '../../shared/providers.ts';

interface StoredProvider {
  name: string;
  model: string;
  baseUrl: string;
  encryptedApiKey?: string;
  imageInput?: ImageInputMode;
}

export interface StoredImageCapability {
  status: ImageCapabilityStatus;
  checkedAt: number;
}

export interface StoredProviderSettings {
  activeProvider: ModelProviderId;
  providers: Partial<Record<ModelProviderId, StoredProvider>>;
  imageCapabilities?: Record<string, StoredImageCapability>;
}

export interface ProviderSettingsStore {
  read(): unknown;
  write(settings: StoredProviderSettings): void;
}

export interface SecretCipher {
  isAvailable(): Promise<boolean>;
  encrypt(value: string): Promise<string>;
  decrypt(value: string): Promise<string>;
}

export interface ProviderRuntimeConfig {
  id: ModelProviderId;
  baseUrl: string;
  model: string;
  apiKey: string;
  imageInput: ImageInputMode;
}

export type ProviderResolutionResult =
  | {
      ok: true;
      config: ProviderRuntimeConfig;
    }
  | { ok: false; errorCode: AppErrorCode };

const isProviderId = (value: unknown): value is ModelProviderId =>
  typeof value === 'string' &&
  MODEL_PROVIDER_IDS.includes(value as ModelProviderId);

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value : undefined;

const defaultStoredProvider = (id: ModelProviderId): StoredProvider => {
  const preset = providerPreset(id);

  return {
    name: preset.name,
    model: preset.defaultModel,
    baseUrl: preset.defaultBaseUrl,
    imageInput: 'auto',
  };
};

const defaultSettings = (): StoredProviderSettings => ({
  activeProvider: DEFAULT_PROVIDER_ID,
  providers: Object.fromEntries(
    MODEL_PROVIDER_IDS.map((id) => [id, defaultStoredProvider(id)]),
  ),
});

/**
 * 逐 id 兜底顺序（唯一权威）：
 * baseUrl 非空存储值原样保留 → 否则 preset.defaultBaseUrl；
 * custom 例外，原样透传不校验（D7：不清空用户可见配置）。
 */
const normalizeStoredProvider = (
  id: ModelProviderId,
  value: unknown,
): StoredProvider => {
  const preset = providerPreset(id);
  const stored = asRecord(value);
  const baseUrl = preset.isCustom
    ? typeof stored.baseUrl === 'string'
      ? stored.baseUrl
      : ''
    : (nonEmptyString(stored.baseUrl) ?? preset.defaultBaseUrl);

  return {
    name: preset.isCustom
      ? (nonEmptyString(stored.name) ?? preset.name)
      : preset.name,
    model: nonEmptyString(stored.model) ?? preset.defaultModel,
    baseUrl,
    imageInput: stored.imageInput === 'off' ? 'off' : 'auto',
    ...(typeof stored.encryptedApiKey === 'string'
      ? { encryptedApiKey: stored.encryptedApiKey }
      : {}),
  };
};

const normalizeSettings = (raw: unknown): StoredProviderSettings => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return defaultSettings();
  }

  const input = raw as Partial<StoredProviderSettings>;
  const storedProviders = asRecord(input.providers);
  const imageCapabilities: Record<string, StoredImageCapability> = {};

  if (
    input.imageCapabilities &&
    typeof input.imageCapabilities === 'object' &&
    !Array.isArray(input.imageCapabilities)
  ) {
    for (const [key, value] of Object.entries(input.imageCapabilities)) {
      if (
        value &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        (value.status === 'supported' ||
          value.status === 'unsupported' ||
          value.status === 'unknown') &&
        typeof value.checkedAt === 'number' &&
        Number.isFinite(value.checkedAt)
      ) {
        imageCapabilities[key] = {
          status: value.status,
          checkedAt: value.checkedAt,
        };
      }
    }
  }

  const providers: Partial<Record<ModelProviderId, StoredProvider>> = {};

  for (const id of MODEL_PROVIDER_IDS) {
    providers[id] = normalizeStoredProvider(id, storedProviders[id]);
  }

  return {
    activeProvider: isProviderId(input.activeProvider)
      ? input.activeProvider
      : DEFAULT_PROVIDER_ID,
    providers,
    ...(Object.keys(imageCapabilities).length > 0 ? { imageCapabilities } : {}),
  };
};

export class ProviderConfigService {
  private readonly store: ProviderSettingsStore;
  private readonly cipher: SecretCipher;

  constructor(store: ProviderSettingsStore, cipher: SecretCipher) {
    this.store = store;
    this.cipher = cipher;
  }

  async list(): Promise<ModelProviderListResult> {
    try {
      return { ok: true, state: await this.buildState(this.readSettings()) };
    } catch {
      return { ok: false, errorCode: 'CONFIG_FAILED' };
    }
  }

  async resolve(id: unknown): Promise<ProviderResolutionResult> {
    if (!isProviderId(id)) {
      return { ok: false, errorCode: 'INVALID_PROVIDER' };
    }

    try {
      const settings = this.readSettings();
      const provider = settings.providers[id];

      if (!provider?.encryptedApiKey) {
        return { ok: false, errorCode: 'PROVIDER_NOT_CONFIGURED' };
      }

      if (!provider.model.trim()) {
        return { ok: false, errorCode: 'INVALID_MODEL' };
      }

      return {
        ok: true,
        config: {
          id,
          baseUrl: provider.baseUrl,
          model: provider.model,
          apiKey: await this.cipher.decrypt(provider.encryptedApiKey),
          imageInput: provider.imageInput ?? 'auto',
        },
      };
    } catch {
      return { ok: false, errorCode: 'CONFIG_FAILED' };
    }
  }

  async resolveActive(): Promise<ProviderResolutionResult> {
    try {
      return await this.resolve(this.readSettings().activeProvider);
    } catch {
      return { ok: false, errorCode: 'CONFIG_FAILED' };
    }
  }

  async get(id: unknown): Promise<ModelProviderResult> {
    if (!isProviderId(id)) {
      return { ok: false, errorCode: 'INVALID_PROVIDER' };
    }

    try {
      const state = await this.buildState(this.readSettings());
      return {
        ok: true,
        provider: state.providers.find((provider) => provider.id === id),
      };
    } catch {
      return { ok: false, errorCode: 'CONFIG_FAILED' };
    }
  }

  async save(payload: unknown): Promise<ModelProviderListResult> {
    const input = this.parseSavePayload(payload);

    if ('errorCode' in input) {
      return { ok: false, errorCode: input.errorCode };
    }

    try {
      const settings = this.readSettings();
      const previous = settings.providers[input.value.id];
      const apiKey = input.value.apiKey?.trim();

      if (!apiKey && !previous?.encryptedApiKey) {
        return { ok: false, errorCode: 'API_KEY_REQUIRED' };
      }

      let encryptedApiKey = previous?.encryptedApiKey;

      if (apiKey) {
        if (!(await this.isSecureStorageAvailable())) {
          return { ok: false, errorCode: 'SECURE_STORAGE_UNAVAILABLE' };
        }

        encryptedApiKey = await this.cipher.encrypt(apiKey);
      }

      const preset = providerPreset(input.value.id);

      settings.providers[input.value.id] = {
        name: preset.isCustom
          ? input.value.name?.trim() || preset.name
          : preset.name,
        model: input.value.model.trim(),
        baseUrl: input.value.baseUrl || preset.defaultBaseUrl,
        imageInput: input.value.imageInput === 'off' ? 'off' : 'auto',
        ...(encryptedApiKey ? { encryptedApiKey } : {}),
      };

      const savedProvider = settings.providers[input.value.id]!;
      const cache = settings.imageCapabilities ?? {};

      delete cache[
        imageCapabilityKey(
          input.value.id,
          savedProvider.model,
          savedProvider.baseUrl,
        )
      ];
      if (previous) {
        delete cache[
          imageCapabilityKey(input.value.id, previous.model, previous.baseUrl)
        ];
      }

      // 当前激活供应商还没有 Key 时，保存后自动激活刚配置的这一项。
      // 否则用户配置完仍会停在演示模式，看起来像“保存没生效”。
      const activeProvider = settings.providers[settings.activeProvider];

      if (!activeProvider?.encryptedApiKey) {
        settings.activeProvider = input.value.id;
      }

      this.store.write(settings);

      return { ok: true, state: await this.buildState(settings) };
    } catch {
      return { ok: false, errorCode: 'CONFIG_FAILED' };
    }
  }

  async clearKey(id: unknown): Promise<ModelProviderListResult> {
    if (!isProviderId(id)) {
      return { ok: false, errorCode: 'INVALID_PROVIDER' };
    }

    try {
      const settings = this.readSettings();
      const provider = settings.providers[id];

      if (provider) {
        delete provider.encryptedApiKey;
        settings.providers[id] = provider;

        if (settings.imageCapabilities) {
          delete settings.imageCapabilities[
            imageCapabilityKey(id, provider.model, provider.baseUrl)
          ];
        }

        this.store.write(settings);
      }

      return { ok: true, state: await this.buildState(settings) };
    } catch {
      return { ok: false, errorCode: 'CONFIG_FAILED' };
    }
  }

  readImageCapabilityCache(): Record<string, StoredImageCapability> {
    const capabilities = this.readSettings().imageCapabilities;
    return capabilities ? { ...capabilities } : {};
  }

  writeImageCapabilityCache(
    cache: Record<string, StoredImageCapability>,
  ): void {
    const settings = this.readSettings();
    settings.imageCapabilities = cache;
    this.store.write(settings);
  }

  async setActive(id: unknown): Promise<ModelProviderListResult> {
    if (!isProviderId(id)) {
      return { ok: false, errorCode: 'INVALID_PROVIDER' };
    }

    try {
      const settings = this.readSettings();
      settings.activeProvider = id;
      this.store.write(settings);
      return { ok: true, state: await this.buildState(settings) };
    } catch {
      return { ok: false, errorCode: 'CONFIG_FAILED' };
    }
  }

  private parseSavePayload(
    payload: unknown,
  ): { value: SaveModelProviderPayload } | { errorCode: AppErrorCode } {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return { errorCode: 'INVALID_PROVIDER' };
    }

    const input = payload as Partial<SaveModelProviderPayload>;

    if (!isProviderId(input.id)) {
      return { errorCode: 'INVALID_PROVIDER' };
    }

    if (typeof input.model !== 'string' || !input.model.trim()) {
      return { errorCode: 'INVALID_MODEL' };
    }

    const preset = providerPreset(input.id);
    const baseUrl =
      typeof input.baseUrl === 'string' ? input.baseUrl.trim() : '';

    // '' / 纯空白 = 恢复预设默认；custom 没有默认值，必须显式填写。
    if (baseUrl ? !isValidProviderBaseUrl(baseUrl) : preset.isCustom) {
      return { errorCode: 'INVALID_BASE_URL' };
    }

    return {
      value: {
        id: input.id,
        name: typeof input.name === 'string' ? input.name : undefined,
        model: input.model,
        baseUrl,
        apiKey: typeof input.apiKey === 'string' ? input.apiKey : undefined,
        imageInput: input.imageInput === 'off' ? 'off' : 'auto',
      },
    };
  }

  private readSettings() {
    return normalizeSettings(this.store.read());
  }

  private async isSecureStorageAvailable() {
    try {
      return await this.cipher.isAvailable();
    } catch {
      return false;
    }
  }

  private async buildState(
    settings: StoredProviderSettings,
  ): Promise<ModelProviderState> {
    const secureStorageAvailable = await this.isSecureStorageAvailable();
    const providers: ModelProviderView[] = MODEL_PROVIDER_IDS.map((id) => {
      const preset = providerPreset(id);
      const provider = settings.providers[id] ?? defaultStoredProvider(id);

      return {
        id,
        name: preset.isCustom ? provider.name : preset.name,
        model: provider.model,
        baseUrl: provider.baseUrl,
        configured: Boolean(provider.encryptedApiKey),
        active: settings.activeProvider === id,
        isCustom: preset.isCustom,
        imageInput: provider.imageInput ?? 'auto',
        imageCapability:
          settings.imageCapabilities?.[
            imageCapabilityKey(id, provider.model, provider.baseUrl)
          ]?.status ?? 'unknown',
      };
    });

    return {
      providers,
      activeProvider: settings.activeProvider,
      secureStorageAvailable,
    };
  }
}
