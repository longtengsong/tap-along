import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { buildChatCompletionsUrl } from '../src/main/services/provider-connection.ts';
import { ProviderConfigService } from '../src/main/services/providers.ts';
import { registerProviderHandlers } from '../src/main/ipc/providers.ts';
import {
  DEFAULT_PROVIDER_ID,
  MODEL_PROVIDER_IDS,
  MODEL_PROVIDER_PRESET_MAP,
  MODEL_PROVIDER_PRESETS,
  PROVIDER_CHANNELS,
  imageCapabilityKey,
  isValidProviderBaseUrl,
  providerPreset,
} from '../src/shared/providers.ts';

const localeDirectory = new URL('../src/i18n/locales/', import.meta.url);

const loadLocale = async (filename) =>
  JSON.parse(await readFile(new URL(filename, localeDirectory), 'utf8'));

const lookupMessage = (messages, key) =>
  key.split('.').reduce((node, part) => node?.[part], messages);

const createFixture = (available = true) => {
  const store = {
    value: undefined,
    read() {
      return this.value;
    },
    write(value) {
      this.value = value;
    },
  };
  const cipher = {
    available,
    async isAvailable() {
      return this.available;
    },
    async encrypt(value) {
      return `encrypted:${Buffer.from(value).toString('base64')}`;
    },
    async decrypt(value) {
      return Buffer.from(value.replace('encrypted:', ''), 'base64').toString();
    },
  };

  return {
    store,
    cipher,
    service: new ProviderConfigService(store, cipher),
  };
};

test('供应商配置应提供 9 个内置预设的默认项', async () => {
  const { service } = createFixture();
  const result = await service.list();

  assert.equal(result.ok, true);
  assert.equal(result.state.activeProvider, 'deepseek');
  assert.equal(result.state.secureStorageAvailable, true);
  assert.deepEqual(
    result.state.providers.map((provider) => provider.id),
    [...MODEL_PROVIDER_IDS],
  );
  assert.deepEqual(result.state.providers, [
    {
      id: 'deepseek',
      name: 'DeepSeek',
      model: 'deepseek-chat',
      baseUrl: 'https://api.deepseek.com',
      configured: false,
      active: true,
      isCustom: false,
      imageInput: 'auto',
      imageCapability: 'unknown',
    },
    {
      id: 'openai',
      name: 'OpenAI',
      model: 'gpt-4o-mini',
      baseUrl: 'https://api.openai.com/v1',
      configured: false,
      active: false,
      isCustom: false,
      imageInput: 'auto',
      imageCapability: 'unknown',
    },
    {
      id: 'anthropic',
      name: 'Anthropic',
      model: 'claude-sonnet-4-5',
      baseUrl: 'https://api.anthropic.com/v1',
      configured: false,
      active: false,
      isCustom: false,
      imageInput: 'auto',
      imageCapability: 'unknown',
    },
    {
      id: 'gemini',
      name: 'Google Gemini',
      model: 'gemini-2.5-flash',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      configured: false,
      active: false,
      isCustom: false,
      imageInput: 'auto',
      imageCapability: 'unknown',
    },
    {
      id: 'moonshot',
      name: 'Moonshot (Kimi)',
      model: 'moonshot-v1-8k',
      baseUrl: 'https://api.moonshot.cn/v1',
      configured: false,
      active: false,
      isCustom: false,
      imageInput: 'auto',
      imageCapability: 'unknown',
    },
    {
      id: 'qwen',
      name: '通义千问 (DashScope)',
      model: 'qwen-plus',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      configured: false,
      active: false,
      isCustom: false,
      imageInput: 'auto',
      imageCapability: 'unknown',
    },
    {
      id: 'zhipu',
      name: '智谱 GLM',
      model: 'glm-4-flash',
      baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
      configured: false,
      active: false,
      isCustom: false,
      imageInput: 'auto',
      imageCapability: 'unknown',
    },
    {
      id: 'openrouter',
      name: 'OpenRouter',
      model: 'openai/gpt-4o-mini',
      baseUrl: 'https://openrouter.ai/api/v1',
      configured: false,
      active: false,
      isCustom: false,
      imageInput: 'auto',
      imageCapability: 'unknown',
    },
    {
      id: 'custom',
      name: 'Custom provider',
      model: '',
      baseUrl: '',
      configured: false,
      active: false,
      isCustom: true,
      imageInput: 'auto',
      imageCapability: 'unknown',
    },
  ]);
});

test('模型厂商注册表应覆盖 9 个预设且顺序与默认值稳定', () => {
  assert.deepEqual(
    [...MODEL_PROVIDER_IDS],
    [
      'deepseek',
      'openai',
      'anthropic',
      'gemini',
      'moonshot',
      'qwen',
      'zhipu',
      'openrouter',
      'custom',
    ],
  );
  assert.equal(MODEL_PROVIDER_IDS[0], 'deepseek');
  assert.equal(MODEL_PROVIDER_IDS.at(-1), 'custom');
  assert.equal(DEFAULT_PROVIDER_ID, 'deepseek');
  assert.deepEqual(
    MODEL_PROVIDER_PRESETS.map((preset) => preset.id),
    [...MODEL_PROVIDER_IDS],
  );

  for (const id of MODEL_PROVIDER_IDS) {
    const preset = providerPreset(id);

    assert.equal(preset.id, id);
    assert.equal(MODEL_PROVIDER_PRESET_MAP[id], preset);
    assert.ok(preset.name.trim(), `${id} 缺少显示名`);
    assert.equal(preset.defaultBaseUrl.includes('/chat/completions'), false);
    assert.equal(preset.defaultBaseUrl.endsWith('/'), false);
    assert.ok(preset.modelPlaceholderKey);
    assert.ok(preset.keyHintKey);

    if (preset.isCustom) {
      assert.equal(preset.defaultBaseUrl, '');
      assert.equal(preset.defaultModel, '');
    } else {
      assert.match(preset.defaultBaseUrl, /^https:\/\//);
      assert.ok(preset.defaultModel.trim(), `${id} 缺少默认模型`);
      assert.equal(preset.defaultModel.includes('/chat/completions'), false);
      // 默认值是前缀，传输层拼一次 /chat/completions 即可，不出现重复后缀。
      assert.equal(
        buildChatCompletionsUrl(preset.defaultBaseUrl),
        `${preset.defaultBaseUrl}/chat/completions`,
      );
    }
  }

  assert.deepEqual(
    Object.fromEntries(
      MODEL_PROVIDER_PRESETS.map((preset) => [
        preset.id,
        [preset.name, preset.defaultBaseUrl, preset.defaultModel],
      ]),
    ),
    {
      deepseek: ['DeepSeek', 'https://api.deepseek.com', 'deepseek-chat'],
      openai: ['OpenAI', 'https://api.openai.com/v1', 'gpt-4o-mini'],
      anthropic: [
        'Anthropic',
        'https://api.anthropic.com/v1',
        'claude-sonnet-4-5',
      ],
      gemini: [
        'Google Gemini',
        'https://generativelanguage.googleapis.com/v1beta/openai',
        'gemini-2.5-flash',
      ],
      moonshot: [
        'Moonshot (Kimi)',
        'https://api.moonshot.cn/v1',
        'moonshot-v1-8k',
      ],
      qwen: [
        '通义千问 (DashScope)',
        'https://dashscope.aliyuncs.com/compatible-mode/v1',
        'qwen-plus',
      ],
      zhipu: [
        '智谱 GLM',
        'https://open.bigmodel.cn/api/paas/v4',
        'glm-4-flash',
      ],
      openrouter: [
        'OpenRouter',
        'https://openrouter.ai/api/v1',
        'openai/gpt-4o-mini',
      ],
      custom: ['Custom provider', '', ''],
    },
  );
});

test('每个预设的 i18n 键都应在中英文资源中成对存在', async () => {
  const locales = await Promise.all([
    loadLocale('zh-CN.json'),
    loadLocale('en.json'),
  ]);

  for (const preset of MODEL_PROVIDER_PRESETS) {
    const keys = [
      preset.modelPlaceholderKey,
      preset.keyHintKey,
      preset.noteKey,
    ];

    for (const key of keys.filter(Boolean)) {
      for (const messages of locales) {
        const value = lookupMessage(messages, key);

        assert.equal(
          typeof value,
          'string',
          `${preset.id} 缺少 i18n 键 ${key}`,
        );
        assert.ok(value.trim(), `${preset.id} 的 i18n 键 ${key} 文案不能为空`);
      }
    }
  }
});

test('保存供应商时应加密 API Key 且不向响应暴露密钥', async () => {
  const { store, service } = createFixture();
  const result = await service.save({
    id: 'deepseek',
    model: 'deepseek-chat',
    apiKey: 'sk-secret-value',
  });

  assert.equal(result.ok, true);
  assert.equal(result.state.providers[0].configured, true);
  assert.equal(JSON.stringify(result).includes('sk-secret-value'), false);
  assert.equal(JSON.stringify(store.value).includes('sk-secret-value'), false);
  assert.match(JSON.stringify(store.value), /encrypted:c2stc2VjcmV0LXZhbHVl/);

  const provider = await service.get('deepseek');
  assert.equal(provider.ok, true);
  assert.equal('apiKey' in provider.provider, false);
});

test('自定义供应商应校验 URL、模型和 API Key', async () => {
  const { service } = createFixture();

  assert.equal(isValidProviderBaseUrl('https://api.example.com/v1'), true);
  assert.equal(isValidProviderBaseUrl('http://localhost:11434/v1'), true);
  assert.equal(isValidProviderBaseUrl('http://example.com/v1'), false);
  assert.equal(isValidProviderBaseUrl('ftp://example.com'), false);

  assert.deepEqual(
    await service.save({
      id: 'custom',
      name: 'Local',
      model: '',
      baseUrl: 'http://localhost:11434/v1',
      apiKey: 'key',
    }),
    { ok: false, errorCode: 'INVALID_MODEL' },
  );
  assert.deepEqual(
    await service.save({
      id: 'custom',
      name: 'Remote',
      model: 'model',
      baseUrl: 'http://example.com/v1',
      apiKey: 'key',
    }),
    { ok: false, errorCode: 'INVALID_BASE_URL' },
  );
  assert.deepEqual(
    await service.save({
      id: 'custom',
      name: 'Local',
      model: 'model',
      baseUrl: 'http://localhost:11434/v1',
    }),
    { ok: false, errorCode: 'API_KEY_REQUIRED' },
  );
});

test('供应商 Key 应按供应商隔离保存和清除', async () => {
  const { service } = createFixture();
  await service.save({
    id: 'deepseek',
    model: 'deepseek-chat',
    apiKey: 'deepseek-key',
  });
  await service.save({
    id: 'custom',
    name: 'Local',
    model: 'local-model',
    baseUrl: 'http://localhost:11434/v1',
    apiKey: 'local-key',
  });

  const cleared = await service.clearKey('deepseek');
  const deepseek = cleared.state.providers.find(
    (provider) => provider.id === 'deepseek',
  );
  const custom = cleared.state.providers.find(
    (provider) => provider.id === 'custom',
  );
  assert.equal(deepseek.configured, false);
  assert.equal(custom.configured, true);
  assert.equal(custom.model, 'local-model');
});

test('首次配置供应商应自动激活，避免配置完仍停留在演示模式', async () => {
  const { service } = createFixture();

  const first = await service.save({
    id: 'custom',
    name: 'Local',
    model: 'local-model',
    baseUrl: 'http://localhost:11434/v1',
    apiKey: 'local-key',
  });

  assert.equal(first.ok, true);
  assert.equal(first.state.activeProvider, 'custom');
  assert.equal(
    first.state.providers.find((provider) => provider.id === 'custom').active,
    true,
  );

  const second = await service.save({
    id: 'deepseek',
    model: 'deepseek-chat',
    apiKey: 'deepseek-key',
  });

  assert.equal(second.ok, true);
  assert.equal(second.state.activeProvider, 'custom');
});

test('可以切换激活供应商且重启读取保持一致', async () => {
  const { cipher, service, store } = createFixture();
  await service.save({
    id: 'custom',
    name: 'Local',
    model: 'local-model',
    baseUrl: 'http://localhost:11434/v1',
    apiKey: 'local-key',
  });
  const active = await service.setActive('custom');
  assert.equal(active.ok, true);
  assert.equal(active.state.activeProvider, 'custom');
  assert.equal(
    active.state.providers.find((provider) => provider.id === 'custom').active,
    true,
  );

  const reloaded = await new ProviderConfigService(store, cipher).list();
  assert.equal(reloaded.state.activeProvider, 'custom');
  assert.equal(
    reloaded.state.providers.find((provider) => provider.id === 'custom')
      .configured,
    true,
  );
});

test('安全存储不可用时应拒绝保存新 Key', async () => {
  const { service, store } = createFixture(false);

  const result = await service.save({
    id: 'deepseek',
    model: 'deepseek-chat',
    apiKey: 'secret',
  });

  assert.deepEqual(result, {
    ok: false,
    errorCode: 'SECURE_STORAGE_UNAVAILABLE',
  });
  assert.equal(store.value, undefined);
  assert.equal((await service.list()).state.secureStorageAvailable, false);
});

test('更新非敏感配置时应保留已有加密 Key', async () => {
  const { service } = createFixture();
  await service.save({
    id: 'deepseek',
    model: 'deepseek-chat',
    apiKey: 'existing-key',
  });

  const updated = await service.save({
    id: 'deepseek',
    model: 'deepseek-reasoner',
    apiKey: '',
  });

  assert.equal(updated.ok, true);
  assert.equal(updated.state.providers[0].model, 'deepseek-reasoner');
  assert.equal(updated.state.providers[0].configured, true);
});

test('运行时配置应解密 Key，并拒绝缺省或无法解密的配置', async () => {
  const { cipher, service, store } = createFixture();

  assert.deepEqual(await service.resolve('deepseek'), {
    ok: false,
    errorCode: 'PROVIDER_NOT_CONFIGURED',
  });
  assert.deepEqual(await service.resolve('unknown'), {
    ok: false,
    errorCode: 'INVALID_PROVIDER',
  });

  await service.save({
    id: 'deepseek',
    model: 'deepseek-chat',
    apiKey: 'runtime-secret',
  });
  assert.deepEqual(await service.resolve('deepseek'), {
    ok: true,
    config: {
      id: 'deepseek',
      baseUrl: 'https://api.deepseek.com',
      model: 'deepseek-chat',
      apiKey: 'runtime-secret',
      imageInput: 'auto',
    },
  });
  assert.equal(
    JSON.stringify(await service.resolve('deepseek')).includes(
      'runtime-secret',
    ),
    true,
  );

  store.value.providers.custom = {
    name: 'Custom',
    model: '   ',
    baseUrl: 'https://example.com/v1',
    encryptedApiKey: 'encrypted:u2VjcmV0',
  };
  assert.deepEqual(await service.resolve('custom'), {
    ok: false,
    errorCode: 'INVALID_MODEL',
  });

  cipher.decrypt = async () => {
    throw new Error('解密失败');
  };
  store.value.providers.custom.model = 'custom-model';
  assert.deepEqual(await service.resolve('custom'), {
    ok: false,
    errorCode: 'CONFIG_FAILED',
  });
});

test('应使用当前激活供应商的运行时配置，并在读取失败时返回统一错误', async () => {
  const { service, store } = createFixture();

  assert.deepEqual(await service.resolveActive(), {
    ok: false,
    errorCode: 'PROVIDER_NOT_CONFIGURED',
  });

  await service.save({
    id: 'custom',
    name: 'Local',
    model: 'local-model',
    baseUrl: 'http://localhost:11434/v1',
    apiKey: 'local-key',
  });
  await service.setActive('custom');

  assert.deepEqual(await service.resolveActive(), {
    ok: true,
    config: {
      id: 'custom',
      baseUrl: 'http://localhost:11434/v1',
      model: 'local-model',
      apiKey: 'local-key',
      imageInput: 'auto',
    },
  });

  store.read = () => {
    throw new Error('读取失败');
  };
  assert.deepEqual(await service.resolveActive(), {
    ok: false,
    errorCode: 'CONFIG_FAILED',
  });
});

test('供应商服务应处理非法输入和存储异常', async () => {
  const { service, store } = createFixture();

  assert.deepEqual(await service.get('unknown'), {
    ok: false,
    errorCode: 'INVALID_PROVIDER',
  });
  assert.deepEqual(await service.save(null), {
    ok: false,
    errorCode: 'INVALID_PROVIDER',
  });
  assert.deepEqual(await service.clearKey('unknown'), {
    ok: false,
    errorCode: 'INVALID_PROVIDER',
  });
  assert.deepEqual(await service.setActive('unknown'), {
    ok: false,
    errorCode: 'INVALID_PROVIDER',
  });

  store.read = () => {
    throw new Error('读取失败');
  };
  assert.deepEqual(await service.list(), {
    ok: false,
    errorCode: 'CONFIG_FAILED',
  });
  assert.deepEqual(await service.get('deepseek'), {
    ok: false,
    errorCode: 'CONFIG_FAILED',
  });

  store.read = () => undefined;
  store.write = () => {
    throw new Error('写入失败');
  };
  assert.deepEqual(
    await service.save({
      id: 'deepseek',
      model: 'deepseek-chat',
      apiKey: 'key',
    }),
    { ok: false, errorCode: 'CONFIG_FAILED' },
  );
  assert.deepEqual(await service.setActive('custom'), {
    ok: false,
    errorCode: 'CONFIG_FAILED',
  });
});

test('异常存储结构和安全存储异常应安全回退', async () => {
  const { cipher, store } = createFixture();
  store.value = {
    activeProvider: 'invalid',
    providers: {
      deepseek: { model: 7, name: null, baseUrl: 'invalid' },
      custom: 'invalid',
    },
  };
  const service = new ProviderConfigService(store, cipher);
  const state = (await service.list()).state;

  assert.equal(state.activeProvider, 'deepseek');
  assert.equal(
    state.providers.find((provider) => provider.id === 'deepseek').model,
    'deepseek-chat',
  );
  assert.equal(
    state.providers.find((provider) => provider.id === 'custom').name,
    'Custom provider',
  );
  // 预设 id 的显示名一律取注册表，不读取存储值。
  assert.equal(
    state.providers.find((provider) => provider.id === 'openai').name,
    'OpenAI',
  );

  cipher.isAvailable = async () => {
    throw new Error('安全存储检查失败');
  };
  const failed = await service.save({
    id: 'custom',
    name: 'Custom',
    model: 'model',
    baseUrl: 'https://example.com/v1',
    apiKey: 'key',
  });
  assert.deepEqual(failed, {
    ok: false,
    errorCode: 'SECURE_STORAGE_UNAVAILABLE',
  });
});

test('供应商 IPC 应只暴露窄接口', () => {
  const handlers = new Map();
  const ipcMain = {
    handle(channel, handler) {
      handlers.set(channel, handler);
    },
  };
  const expected = { ok: true, state: { providers: [] } };
  const service = {
    list: () => expected,
    get: (id) => ({ ok: true, id }),
    save: (payload) => ({ ok: true, payload }),
    clearKey: (id) => ({ ok: true, id }),
    setActive: (id) => ({ ok: true, id }),
  };
  const connectionService = {
    test: (id) => ({ ok: true, id }),
  };
  const imageCapabilities = {
    probeProvider: (id) => ({ ok: true, status: 'supported', id }),
  };

  registerProviderHandlers(
    ipcMain,
    service,
    connectionService,
    imageCapabilities,
  );

  assert.deepEqual(
    new Set(handlers.keys()),
    new Set(Object.values(PROVIDER_CHANNELS)),
  );
  assert.equal(handlers.get(PROVIDER_CHANNELS.list)(), expected);
  assert.deepEqual(handlers.get(PROVIDER_CHANNELS.get)(null, 'deepseek'), {
    ok: true,
    id: 'deepseek',
  });
  assert.deepEqual(
    handlers.get(PROVIDER_CHANNELS.save)(null, {
      id: 'deepseek',
      model: 'deepseek-chat',
    }),
    {
      ok: true,
      payload: { id: 'deepseek', model: 'deepseek-chat' },
    },
  );
  assert.deepEqual(handlers.get(PROVIDER_CHANNELS.clearKey)(null, 'custom'), {
    ok: true,
    id: 'custom',
  });
  assert.deepEqual(handlers.get(PROVIDER_CHANNELS.setActive)(null, 'custom'), {
    ok: true,
    id: 'custom',
  });
  assert.deepEqual(
    handlers.get(PROVIDER_CHANNELS.probeImages)(null, 'custom'),
    { ok: true, status: 'supported', id: 'custom' },
  );
  assert.deepEqual(handlers.get(PROVIDER_CHANNELS.test)(null, 'deepseek'), {
    ok: true,
    id: 'deepseek',
  });
});

test('图片输入开关应默认自动并可保存为不发送', async () => {
  const { service } = createFixture();

  await service.save({
    id: 'custom',
    name: 'Local',
    model: 'local-model',
    baseUrl: 'http://localhost:11434/v1',
    apiKey: 'local-key',
    imageInput: 'off',
  });

  const state = await service.list();
  const provider = state.state.providers.find((item) => item.id === 'custom');
  assert.equal(provider.imageInput, 'off');

  const resolved = await service.resolve('custom');
  assert.equal(resolved.ok, true);
  assert.equal(resolved.config.imageInput, 'off');
});

test('图片能力缓存应持久化并在保存/清 Key 时失效', async () => {
  const { service } = createFixture();

  await service.save({
    id: 'custom',
    name: 'Local',
    model: 'local-model',
    baseUrl: 'http://localhost:11434/v1',
    apiKey: 'local-key',
  });

  const key = imageCapabilityKey(
    'custom',
    'local-model',
    'http://localhost:11434/v1',
  );
  service.writeImageCapabilityCache({
    [key]: { status: 'supported', checkedAt: 1 },
  });

  const before = await service.list();
  assert.equal(
    before.state.providers.find((item) => item.id === 'custom').imageCapability,
    'supported',
  );

  await service.save({
    id: 'custom',
    name: 'Local',
    model: 'new-model',
    baseUrl: 'http://localhost:11434/v1',
  });

  const afterModelChange = await service.list();
  assert.equal(
    afterModelChange.state.providers.find((item) => item.id === 'custom')
      .imageCapability,
    'unknown',
  );

  const newKey = imageCapabilityKey(
    'custom',
    'new-model',
    'http://localhost:11434/v1',
  );
  service.writeImageCapabilityCache({
    [newKey]: { status: 'unsupported', checkedAt: 1 },
  });
  await service.clearKey('custom');

  const afterClear = await service.list();
  assert.equal(
    afterClear.state.providers.find((item) => item.id === 'custom')
      .imageCapability,
    'unknown',
  );
});

test('老用户升级：旧结构里的 deepseek 应回落到与原强制值逐字节一致的默认值', async () => {
  const { cipher, store } = createFixture();
  store.value = {
    activeProvider: 'deepseek',
    providers: {
      deepseek: { name: 'DeepSeek', model: 'deepseek-chat' },
    },
  };
  const state = (await new ProviderConfigService(store, cipher).list()).state;
  const deepseek = state.providers.find(
    (provider) => provider.id === 'deepseek',
  );

  // 升级前 providers.ts 的 DEEPSEEK_BASE_URL 常量值，逐字节相同。
  assert.equal(deepseek.baseUrl, 'https://api.deepseek.com');
  assert.equal(deepseek.baseUrl, providerPreset('deepseek').defaultBaseUrl);
  assert.equal(state.providers.length, MODEL_PROVIDER_IDS.length);
});

test('迁移兜底：空存储值回落预设默认，非空存储值原样保留', async () => {
  const { cipher, store } = createFixture();
  store.value = {
    activeProvider: 'deepseek',
    providers: {
      deepseek: { name: 'Renamed', model: 'deepseek-reasoner' },
      openai: {
        name: 'My Relay',
        model: 'gpt-4o',
        baseUrl: 'https://relay.example.com/v1',
      },
      qwen: { model: 'qwen-max', baseUrl: '' },
      zhipu: { baseUrl: '   ' },
      custom: { name: 'Mine', model: 'local-model', baseUrl: 'not a url' },
    },
  };
  const state = (await new ProviderConfigService(store, cipher).list()).state;
  const byId = (id) => state.providers.find((provider) => provider.id === id);

  // 缺 baseUrl → 预设默认；显示名取注册表；非空模型保留。
  assert.equal(byId('deepseek').baseUrl, 'https://api.deepseek.com');
  assert.equal(byId('deepseek').name, 'DeepSeek');
  assert.equal(byId('deepseek').model, 'deepseek-reasoner');

  // 非空存储值原样保留（中转地址），模型保留。
  assert.equal(byId('openai').baseUrl, 'https://relay.example.com/v1');
  assert.equal(byId('openai').name, 'OpenAI');
  assert.equal(byId('openai').model, 'gpt-4o');

  // '' 与纯空白 → 预设默认。
  assert.equal(
    byId('qwen').baseUrl,
    'https://dashscope.aliyuncs.com/compatible-mode/v1',
  );
  assert.equal(byId('qwen').model, 'qwen-max');
  assert.equal(byId('zhipu').baseUrl, 'https://open.bigmodel.cn/api/paas/v4');
  assert.equal(byId('zhipu').model, 'glm-4-flash');

  // 完全未配置的预设使用注册表默认值。
  assert.equal(byId('anthropic').baseUrl, 'https://api.anthropic.com/v1');
  assert.equal(byId('anthropic').model, 'claude-sonnet-4-5');
  assert.equal(
    byId('gemini').baseUrl,
    'https://generativelanguage.googleapis.com/v1beta/openai',
  );
  assert.equal(byId('moonshot').model, 'moonshot-v1-8k');
  assert.equal(byId('openrouter').model, 'openai/gpt-4o-mini');

  // custom 原样透传：历史值不清空、不校验（D7）。
  assert.equal(byId('custom').baseUrl, 'not a url');
  assert.equal(byId('custom').name, 'Mine');
  assert.equal(byId('custom').model, 'local-model');
  assert.equal(byId('custom').isCustom, true);
});

test('deepseek 的 baseUrl 应可解锁保存并立即用于运行时配置', async () => {
  const { service } = createFixture();
  const saved = await service.save({
    id: 'deepseek',
    model: 'deepseek-chat',
    baseUrl: 'https://relay.example.com/v1',
    apiKey: 'sk-x',
  });

  assert.equal(saved.ok, true);
  assert.equal(
    saved.state.providers.find((provider) => provider.id === 'deepseek')
      .baseUrl,
    'https://relay.example.com/v1',
  );

  const resolved = await service.resolve('deepseek');
  assert.equal(resolved.ok, true);
  assert.equal(resolved.config.baseUrl, 'https://relay.example.com/v1');
  assert.equal(
    buildChatCompletionsUrl(resolved.config.baseUrl),
    'https://relay.example.com/v1/chat/completions',
  );
});

test('保存时 baseUrl 传空应恢复预设默认，custom 仍需显式填写', async () => {
  const { service } = createFixture();

  await service.save({
    id: 'openai',
    model: 'gpt-4o',
    baseUrl: 'https://relay.example.com/v1',
    apiKey: 'key',
  });
  const restored = await service.save({
    id: 'openai',
    model: 'gpt-4o',
    baseUrl: '   ',
  });
  assert.equal(restored.ok, true);
  assert.equal(
    restored.state.providers.find((provider) => provider.id === 'openai')
      .baseUrl,
    'https://api.openai.com/v1',
  );

  assert.deepEqual(
    await service.save({
      id: 'custom',
      name: 'Local',
      model: 'model',
      baseUrl: '',
      apiKey: 'key',
    }),
    { ok: false, errorCode: 'INVALID_BASE_URL' },
  );
  assert.deepEqual(
    await service.save({ id: 'custom', model: 'model', apiKey: 'key' }),
    { ok: false, errorCode: 'INVALID_BASE_URL' },
  );
});

test('baseUrl 校验应对全部内置预设生效', async () => {
  const { service } = createFixture();

  for (const id of MODEL_PROVIDER_IDS) {
    assert.deepEqual(
      await service.save({
        id,
        model: 'model',
        baseUrl: 'http://api.example.com/v1',
        apiKey: 'key',
      }),
      { ok: false, errorCode: 'INVALID_BASE_URL' },
      `${id} 应拒绝非本机的 http 地址`,
    );
    const localhost = await service.save({
      id,
      model: 'model',
      baseUrl: 'http://localhost:11434/v1',
      apiKey: 'key',
    });
    assert.equal(localhost.ok, true, `${id} 应接受本机 http 地址`);
  }
});

test('预设 id 的显示名由注册表决定，custom 保留用户填写', async () => {
  const { service } = createFixture();

  const openai = await service.save({
    id: 'openai',
    name: 'Renamed',
    model: 'gpt-4o-mini',
    apiKey: 'key',
  });
  assert.equal(
    openai.state.providers.find((provider) => provider.id === 'openai').name,
    'OpenAI',
  );

  const custom = await service.save({
    id: 'custom',
    name: '  My Local  ',
    model: 'model',
    baseUrl: 'https://example.com/v1',
    apiKey: 'key',
  });
  assert.equal(
    custom.state.providers.find((provider) => provider.id === 'custom').name,
    'My Local',
  );
});

test('新增预设应能作为激活供应商解析出注册表默认 baseUrl', async () => {
  const { service } = createFixture();
  const saved = await service.save({
    id: 'qwen',
    model: 'qwen-plus',
    apiKey: 'qwen-key',
  });

  assert.equal(saved.ok, true);
  assert.equal(saved.state.activeProvider, 'qwen');

  assert.deepEqual(await service.resolveActive(), {
    ok: true,
    config: {
      id: 'qwen',
      baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      model: 'qwen-plus',
      apiKey: 'qwen-key',
      imageInput: 'auto',
    },
  });
});
