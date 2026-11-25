import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import { providerApi } from '@/api/providers';
import SettingsDialog from '@/components/layout/SettingsDialog.vue';
import {
  DEFAULT_PROVIDER_ID,
  MODEL_PROVIDER_PRESETS,
  providerPreset,
  type ModelProviderId,
  type ModelProviderState,
  type ModelProviderView,
} from '@/shared/providers';

const translate = (key: string) => i18n.global.t(key);

const viewFor = (
  id: ModelProviderId,
  overrides: Partial<ModelProviderView> = {},
): ModelProviderView => {
  const preset = providerPreset(id);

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
    ...overrides,
  };
};

const buildState = (
  overrides: Partial<ModelProviderState> = {},
): ModelProviderState => ({
  activeProvider: DEFAULT_PROVIDER_ID,
  secureStorageAvailable: true,
  providers: MODEL_PROVIDER_PRESETS.map((preset) => viewFor(preset.id)),
  ...overrides,
});

const mountDialog = async (state: ModelProviderState): Promise<VueWrapper> => {
  vi.spyOn(providerApi, 'list').mockResolvedValue({ ok: true, state });

  const wrapper = mount(SettingsDialog, {
    props: {
      open: false,
      initialTab: 'model',
      clearConversationData: async () => ({ ok: true, cleared: 0 }),
    },
  });

  // 弹窗打开时 watch 才会拉取供应商列表。
  await wrapper.setProps({ open: true });
  await flushPromises();

  return wrapper;
};

const findOption = (wrapper: VueWrapper, name: string) => {
  const option = wrapper
    .findAll('.provider-option')
    .find((button) => button.find('span').text() === name);

  expect(option, `供应商按钮 ${name} 应存在`).toBeTruthy();

  return option!;
};

const baseUrlInput = (wrapper: VueWrapper) =>
  wrapper.find('.settings-field input[type="url"]');

const modelInput = (wrapper: VueWrapper) =>
  wrapper.find('.settings-field input[type="text"][spellcheck="false"]');

describe('SettingsDialog 模型 tab 预设', () => {
  it('渲染注册表里的全部 9 个供应商，顺序与注册表一致', async () => {
    const wrapper = await mountDialog(buildState());

    const options = wrapper.findAll('.provider-option');

    expect(options).toHaveLength(MODEL_PROVIDER_PRESETS.length);
    expect(options).toHaveLength(9);
    expect(options.map((option) => option.find('span').text())).toStrictEqual(
      MODEL_PROVIDER_PRESETS.map((preset) => preset.name),
    );
    expect(options[0]!.text()).toContain(providerPreset('deepseek').name);
    expect(options.at(-1)!.text()).toContain(providerPreset('custom').name);

    wrapper.unmount();
  });

  it('每个预设（含 deepseek）的 baseUrl 都可见可编辑，placeholder 取预设默认值', async () => {
    const wrapper = await mountDialog(buildState());

    for (const preset of MODEL_PROVIDER_PRESETS) {
      await findOption(wrapper, preset.name).trigger('click');

      const input = baseUrlInput(wrapper);

      expect(input.exists(), `${preset.id} 的 baseUrl 输入框应存在`).toBe(true);
      expect((input.element as HTMLInputElement).value).toBe(
        preset.defaultBaseUrl,
      );
      expect(input.attributes('placeholder')).toBe(
        preset.defaultBaseUrl || translate('settings.baseUrlPlaceholder'),
      );
      expect(input.attributes('disabled')).toBeUndefined();

      await input.setValue('https://relay.example.com/v1');
      expect((input.element as HTMLInputElement).value).toBe(
        'https://relay.example.com/v1',
      );
    }

    wrapper.unmount();
  });

  it('模型名 placeholder 取各预设的 modelPlaceholderKey 文案', async () => {
    const wrapper = await mountDialog(buildState());

    for (const preset of MODEL_PROVIDER_PRESETS) {
      await findOption(wrapper, preset.name).trigger('click');

      expect(modelInput(wrapper).attributes('placeholder')).toBe(
        translate(preset.modelPlaceholderKey),
      );
    }

    wrapper.unmount();
  });

  it('Key 提示、控制台链接与兼容端点备注按预设渲染', async () => {
    const wrapper = await mountDialog(buildState());

    const openai = providerPreset('openai');
    await findOption(wrapper, openai.name).trigger('click');

    expect(wrapper.find('.provider-key-hint').text()).toContain(
      translate(openai.keyHintKey),
    );
    expect(wrapper.find('.provider-key-link').attributes('href')).toBe(
      openai.keyUrl,
    );
    expect(wrapper.find('.provider-preset-note').text()).toContain(
      translate(openai.noteKey ?? ''),
    );

    // deepseek 没有 noteKey，不应渲染备注；仍保留 Key 提示与链接。
    const deepseek = providerPreset('deepseek');
    await findOption(wrapper, deepseek.name).trigger('click');

    expect(wrapper.find('.provider-preset-note').exists()).toBe(false);
    expect(wrapper.find('.provider-key-hint').text()).toContain(
      translate(deepseek.keyHintKey),
    );
    expect(wrapper.find('.provider-key-link').attributes('href')).toBe(
      deepseek.keyUrl,
    );

    wrapper.unmount();
  });

  it('检索固定用 DeepSeek 的提示仅在配置偏离官方时出现', async () => {
    // 1) 默认：active 是 deepseek 且 baseUrl 为官方地址 → 不提示。
    const official = await mountDialog(buildState());

    expect(official.find('.provider-search-hint').exists()).toBe(false);
    official.unmount();

    // 2) active 厂商不是 deepseek → 提示。
    const otherActive = await mountDialog(
      buildState({ activeProvider: 'qwen' }),
    );

    expect(otherActive.find('.provider-search-hint').text()).toContain(
      translate('settings.searchDeepseekHint'),
    );
    otherActive.unmount();

    // 3) active 仍是 deepseek，但槽位 baseUrl 偏离官方 → 提示。
    const relay = await mountDialog(
      buildState({
        providers: MODEL_PROVIDER_PRESETS.map((preset) =>
          preset.id === DEFAULT_PROVIDER_ID
            ? viewFor(preset.id, {
                baseUrl: 'https://relay.example.com/v1',
                configured: true,
              })
            : viewFor(preset.id),
        ),
      }),
    );

    expect(relay.find('.provider-search-hint').text()).toContain(
      translate('settings.searchDeepseekHint'),
    );
    relay.unmount();
  });
});
