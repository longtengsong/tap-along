import { describe, expect, it } from 'vitest';
import { providerApi } from '@/api/providers';
import { DEFAULT_PROVIDER_ID, providerPreset } from '@/shared/providers';

/**
 * 无 bridge（浏览器 / Vite 预览）时 `src/api/providers.ts` 走 mock 分支。
 * 该分支此前零自动化覆盖（`npm test` 只统计 `src/main/**`，UI 测试又 spy
 * `providerApi.list` 绕过它）。这里直测 mock 的 save 分支。
 *
 * 范围说明：只断言 mock **实际拥有**的行为。main 的 `save` 在「当前激活项仍无
 * key」时会自动激活刚保存项，mock 没有这段语义，因此这里不断言激活状态，避免
 * 把 main 才有的行为硬塞成 mock 期望。
 *
 * mock 的 `mockState` 是模块级单例，所以每个用例使用不同的 provider id，
 * 互不污染。
 */

const viewOf = async (id: Parameters<typeof providerPreset>[0]) => {
  const result = await providerApi.list();

  expect(result.ok).toBe(true);

  const provider = result.state!.providers.find((item) => item.id === id);

  expect(provider, `状态里应包含 ${id}`).toBeTruthy();

  return provider!;
};

describe('mock providerApi.save', () => {
  it('合法 payload 保存后 list 状态同步更新（预设 id 固定名称、忽略入参 name）', async () => {
    const result = await providerApi.save({
      id: 'openai',
      name: '被忽略的名称',
      model: 'gpt-4o',
      baseUrl: 'https://relay.example.com/v1',
      apiKey: 'sk-openai',
      imageInput: 'off',
    });

    expect(result.ok).toBe(true);

    const preset = providerPreset('openai');
    const saved = result.state!.providers.find(
      (provider) => provider.id === 'openai',
    )!;

    expect(saved.name).toBe(preset.name);
    expect(saved.model).toBe('gpt-4o');
    expect(saved.baseUrl).toBe('https://relay.example.com/v1');
    expect(saved.configured).toBe(true);
    expect(saved.imageInput).toBe('off');
    expect(saved.imageCapability).toBe('unknown');
    expect(saved.isCustom).toBe(preset.isCustom);

    // 后续 list() 读到的仍是同一份状态。
    const listed = await viewOf('openai');

    expect(listed.model).toBe('gpt-4o');
    expect(listed.baseUrl).toBe('https://relay.example.com/v1');
    expect(listed.configured).toBe(true);
  });

  it('baseUrl 为空串时回落到预设默认地址', async () => {
    const result = await providerApi.save({
      id: 'zhipu',
      model: 'glm-4-plus',
      baseUrl: '   ',
      apiKey: 'sk-zhipu',
    });

    expect(result.ok).toBe(true);

    const saved = result.state!.providers.find(
      (provider) => provider.id === 'zhipu',
    )!;

    expect(saved.baseUrl).toBe(providerPreset('zhipu').defaultBaseUrl);
    expect(saved.model).toBe('glm-4-plus');
  });

  it('模型名为空时返回 INVALID_MODEL 且不修改状态', async () => {
    const result = await providerApi.save({
      id: 'anthropic',
      model: '   ',
      baseUrl: '',
      apiKey: 'sk-anthropic',
    });

    expect(result).toStrictEqual({ ok: false, errorCode: 'INVALID_MODEL' });
    expect((await viewOf('anthropic')).configured).toBe(false);
  });

  it('非法 baseUrl 返回 INVALID_BASE_URL；custom 空 baseUrl 同样非法', async () => {
    await expect(
      providerApi.save({
        id: 'gemini',
        model: 'gemini-2.5-flash',
        baseUrl: 'http://api.gemini.example.com/v1beta/openai',
        apiKey: 'sk-gemini',
      }),
    ).resolves.toStrictEqual({
      ok: false,
      errorCode: 'INVALID_BASE_URL',
    });

    await expect(
      providerApi.save({
        id: 'custom',
        model: 'my-model',
        apiKey: 'sk-custom',
      }),
    ).resolves.toStrictEqual({
      ok: false,
      errorCode: 'INVALID_BASE_URL',
    });
  });

  it('未配置过且未提供 apiKey 时返回 API_KEY_REQUIRED', async () => {
    const result = await providerApi.save({
      id: 'moonshot',
      model: 'moonshot-v1-32k',
      baseUrl: '',
    });

    expect(result).toStrictEqual({ ok: false, errorCode: 'API_KEY_REQUIRED' });
  });

  it('custom 预设保存自定义名称并在列表中可见', async () => {
    const result = await providerApi.save({
      id: 'custom',
      name: '  我的中转  ',
      model: 'relay-model',
      baseUrl: 'https://relay.example.com/v1',
      apiKey: 'sk-custom-2',
    });

    expect(result.ok).toBe(true);

    const saved = await viewOf('custom');

    expect(saved.name).toBe('我的中转');
    expect(saved.isCustom).toBe(true);
    expect(saved.configured).toBe(true);
  });

  it('默认激活项仍是 DEFAULT_PROVIDER_ID（mock 的 save 不改变激活状态）', async () => {
    const state = (await providerApi.list()).state!;

    expect(state.activeProvider).toBe(DEFAULT_PROVIDER_ID);
    expect(
      state.providers.filter((provider) => provider.active).map((p) => p.id),
    ).toStrictEqual([DEFAULT_PROVIDER_ID]);
  });

  // 已知差异（审查 LOW，本任务只补验证、不改 mock 源码）：
  // malformed payload（如缺 model）在 mock 里会裸调 `payload.model.trim()` 抛
  // TypeError，而 main 返回 `{ ok:false, errorCode:'INVALID_MODEL' }`。
  // 不在此断言，避免把缺陷固化成期望行为。
  it.todo(
    'malformed payload 应返回错误码而非抛 TypeError（已知差异，待后续修复）',
  );
});
