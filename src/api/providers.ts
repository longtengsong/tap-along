import type { ProviderBridge } from '@/shared/providers';
import {
  DEFAULT_PROVIDER_ID,
  MODEL_PROVIDER_PRESETS,
  isValidProviderBaseUrl,
  providerPreset,
  type ModelProviderId,
  type ModelProviderListResult,
  type ModelProviderResult,
  type ModelProviderState,
  type ModelProviderView,
  type ProviderConnectionResult,
  type ProviderImageCapabilityResult,
  type SaveModelProviderPayload,
} from '@/shared/providers';

const bridge = (window as Window & { tapAlong?: ProviderBridge }).tapAlong;

// mock 由注册表派生，避免预览环境与真机预设数量/默认值背离。
const createMockProvider = (presetId: ModelProviderId): ModelProviderView => {
  const preset = providerPreset(presetId);

  return {
    id: preset.id,
    name: preset.name,
    model: preset.defaultModel,
    baseUrl: preset.defaultBaseUrl,
    configured: false,
    active: preset.id === DEFAULT_PROVIDER_ID,
    isCustom: preset.isCustom,
    imageInput: 'auto',
    imageCapability: 'unknown',
  };
};

let mockState: ModelProviderState = {
  activeProvider: DEFAULT_PROVIDER_ID,
  secureStorageAvailable: true,
  providers: MODEL_PROVIDER_PRESETS.map((preset) =>
    createMockProvider(preset.id),
  ),
};

const cloneState = (): ModelProviderState => ({
  ...mockState,
  providers: mockState.providers.map((provider) => ({ ...provider })),
});

export const providerApi = {
  async list(): Promise<ModelProviderListResult> {
    if (bridge?.listProviders) {
      return bridge.listProviders();
    }

    return { ok: true, state: cloneState() };
  },

  async get(id: ModelProviderId): Promise<ModelProviderResult> {
    if (bridge?.getProvider) {
      return bridge.getProvider(id);
    }

    return {
      ok: true,
      provider: cloneState().providers.find((provider) => provider.id === id),
    };
  },

  async save(
    payload: SaveModelProviderPayload,
  ): Promise<ModelProviderListResult> {
    if (bridge?.saveProvider) {
      return bridge.saveProvider(payload);
    }

    const preset = providerPreset(payload.id);
    const baseUrl = (payload.baseUrl ?? '').trim();

    if (!payload.model.trim()) {
      return { ok: false, errorCode: 'INVALID_MODEL' };
    }

    // '' / 纯空白 = 恢复预设默认；custom 没有默认值，必须显式填写。
    if (baseUrl ? !isValidProviderBaseUrl(baseUrl) : preset.isCustom) {
      return { ok: false, errorCode: 'INVALID_BASE_URL' };
    }

    const current = mockState.providers.find(
      (provider) => provider.id === payload.id,
    );

    if (!current?.configured && !payload.apiKey?.trim()) {
      return { ok: false, errorCode: 'API_KEY_REQUIRED' };
    }

    mockState = {
      ...mockState,
      providers: mockState.providers.map((provider) =>
        provider.id === payload.id
          ? {
              ...provider,
              name: preset.isCustom
                ? payload.name?.trim() || preset.name
                : preset.name,
              model: payload.model.trim(),
              baseUrl: baseUrl || preset.defaultBaseUrl,
              configured: true,
              imageInput: payload.imageInput === 'off' ? 'off' : 'auto',
              imageCapability: 'unknown',
            }
          : provider,
      ),
    };

    return { ok: true, state: cloneState() };
  },

  async clearKey(id: ModelProviderId): Promise<ModelProviderListResult> {
    if (bridge?.clearProviderKey) {
      return bridge.clearProviderKey(id);
    }

    mockState = {
      ...mockState,
      providers: mockState.providers.map((provider) =>
        provider.id === id
          ? { ...provider, configured: false, imageCapability: 'unknown' }
          : provider,
      ),
    };
    return { ok: true, state: cloneState() };
  },

  async setActive(id: ModelProviderId): Promise<ModelProviderListResult> {
    if (bridge?.setActiveProvider) {
      return bridge.setActiveProvider(id);
    }

    mockState = {
      ...mockState,
      activeProvider: id,
      providers: mockState.providers.map((provider) => ({
        ...provider,
        active: provider.id === id,
      })),
    };
    return { ok: true, state: cloneState() };
  },

  async test(id: ModelProviderId): Promise<ProviderConnectionResult> {
    if (bridge?.testProvider) {
      return bridge.testProvider(id);
    }

    return mockState.providers.find((provider) => provider.id === id)
      ?.configured
      ? { ok: true }
      : { ok: false, errorCode: 'PROVIDER_NOT_CONFIGURED' };
  },

  async probeImages(
    id: ModelProviderId,
  ): Promise<ProviderImageCapabilityResult> {
    if (bridge?.probeProviderImages) {
      return bridge.probeProviderImages(id);
    }

    const provider = mockState.providers.find((item) => item.id === id);

    if (!provider?.configured) {
      return { ok: false, errorCode: 'PROVIDER_NOT_CONFIGURED' };
    }

    const status = 'supported';
    mockState = {
      ...mockState,
      providers: mockState.providers.map((item) =>
        item.id === id ? { ...item, imageCapability: status } : item,
      ),
    };

    return { ok: true, status };
  },
};
