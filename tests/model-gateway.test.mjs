import assert from 'node:assert/strict';
import test from 'node:test';
import { createModelGateway } from '../src/main/services/model-gateway.ts';
import { ProviderConfigService } from '../src/main/services/providers.ts';
import { TeacherRequestInspector } from '../src/main/services/teacher-request-inspector.ts';

const config = {
  id: 'custom',
  baseUrl: 'https://models.example.com/v1',
  model: 'gateway-model',
  apiKey: 'sk-gateway-secret',
};

const createStreamBody = (parts) => {
  const encoder = new TextEncoder();

  return new ReadableStream({
    start(controller) {
      for (const part of parts) {
        controller.enqueue(encoder.encode(part));
      }
      controller.close();
    },
  });
};

const createFailingStreamBody = (parts) => {
  const encoder = new TextEncoder();

  return new ReadableStream({
    start(controller) {
      for (const part of parts) {
        controller.enqueue(encoder.encode(part));
      }
      controller.error(new TypeError('stream broken'));
    },
  });
};

const createInspector = (records) => ({
  recordSent(input) {
    records.push(['sent', input]);
  },
  recordCompleted(requestId, input) {
    records.push(['completed', requestId, input]);
  },
  recordFailed(requestId, errorCode, latencyMs) {
    records.push(['failed', requestId, errorCode, latencyMs]);
  },
});

const createGateway = ({
  fetchImpl,
  inspector,
  resolveActive,
  timeoutMs,
  images,
  capabilities,
} = {}) => {
  const calls = [];
  const gateway = createModelGateway({
    configService: {
      resolveActive: resolveActive ?? (async () => ({ ok: true, config })),
    },
    inspector,
    images,
    capabilities,
    timeoutMs,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return fetchImpl(url, init);
    },
  });

  return { gateway, calls };
};

test('非流式补全应走统一网关并登记请求', async () => {
  const records = [];
  const { gateway, calls } = createGateway({
    inspector: createInspector(records),
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { content: '  hello  ' } }],
      }),
    }),
  });
  const messages = [{ role: 'user', content: 'hi' }];
  const content = await gateway.complete(messages, {
    requestId: 'gateway-1',
    maxTokens: 123,
    promptVersion: 'companion-v2.0.0',
    promptHash: 'abc123',
  });

  assert.equal(content, 'hello');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://models.example.com/v1/chat/completions');
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.model, 'gateway-model');
  assert.equal(body.stream, false);
  assert.equal(body.temperature, 0);
  assert.equal(body.max_tokens, 123);
  assert.deepEqual(records[0], [
    'sent',
    {
      requestId: 'gateway-1',
      providerId: 'custom',
      model: 'gateway-model',
      messages,
      promptVersion: 'companion-v2.0.0',
      promptHash: 'abc123',
      temperature: 0,
    },
  ]);
  assert.equal(records[1][0], 'completed');
  assert.equal(records[1][1], 'gateway-1');
  assert.equal(records[1][2].reply, 'hello');
  assert.equal(typeof records[1][2].latencyMs, 'number');
});

test('正文为空且被输出上限截断时应返回截断错误码', async () => {
  const records = [];
  const { gateway } = createGateway({
    inspector: createInspector(records),
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { content: '' }, finish_reason: 'length' }],
      }),
    }),
  });

  await assert.rejects(
    () =>
      gateway.complete([{ role: 'user', content: 'hi' }], {
        requestId: 'gateway-truncated',
      }),
    (error) => error.errorCode === 'PROVIDER_OUTPUT_TRUNCATED',
  );
  assert.equal(records[1][0], 'failed');
  assert.equal(records[1][1], 'gateway-truncated');
  assert.equal(records[1][2], 'PROVIDER_OUTPUT_TRUNCATED');
});

test('正文为空且正常结束时应返回空响应错误码', async () => {
  const { gateway } = createGateway({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { content: '   ' }, finish_reason: 'stop' }],
      }),
    }),
  });

  await assert.rejects(
    () => gateway.complete([{ role: 'user', content: 'hi' }]),
    (error) => error.errorCode === 'PROVIDER_EMPTY_RESPONSE',
  );
});

test('正文非空但被输出上限截断时应正常返回，不得抛错', async () => {
  const { gateway } = createGateway({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [
          {
            message: { content: ' 长回答的前半段 ' },
            finish_reason: 'length',
          },
        ],
      }),
    }),
  });

  assert.equal(
    await gateway.complete([{ role: 'user', content: 'hi' }]),
    '长回答的前半段',
  );
});

test('流式补全应走统一网关并回传 SSE 分片', async () => {
  const records = [];
  const { gateway, calls } = createGateway({
    inspector: createInspector(records),
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      body: createStreamBody([
        'data: {"choices":[{"delta":{"content":"你"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"好？"}}]}\n\n',
        'data: [DONE]\n\n',
      ]),
    }),
  });
  const chunks = [];
  for await (const chunk of gateway.stream([{ role: 'user', content: 'hi' }], {
    requestId: 'gateway-stream',
    promptVersion: 'companion-v2.0.0',
    promptHash: 'abc123',
  })) {
    chunks.push(chunk);
  }

  assert.deepEqual(chunks, ['你', '好？']);
  assert.equal(calls.length, 1);
  assert.equal(JSON.parse(calls[0].init.body).stream, true);
  assert.equal(records[0][0], 'sent');
  assert.equal(records[0][1].requestId, 'gateway-stream');
  assert.equal(records[0][1].promptVersion, 'companion-v2.0.0');
  assert.equal(records[0][1].promptHash, 'abc123');
  assert.equal(records[1][0], 'completed');
  assert.equal(records[1][2].reply, '你好？');
  assert.equal(typeof records[1][2].latencyMs, 'number');
});

test('网关失败时应登记 failed 并保留错误码', async () => {
  const records = [];
  const { gateway } = createGateway({
    inspector: createInspector(records),
    fetchImpl: async () => {
      throw new TypeError('network');
    },
  });

  await assert.rejects(
    () =>
      gateway.complete([{ role: 'user', content: 'hi' }], {
        requestId: 'gateway-failed',
      }),
    (error) => error.errorCode === 'PROVIDER_NETWORK_ERROR',
  );
  assert.equal(records[0][0], 'sent');
  assert.equal(records[1][0], 'failed');
  assert.equal(records[1][1], 'gateway-failed');
  assert.equal(records[1][2], 'PROVIDER_NETWORK_ERROR');
  assert.equal(typeof records[1][3], 'number');
  assert.equal(
    records.some((record) => record[0] === 'completed'),
    false,
  );
});

test('流式中断时不应回写回复', async () => {
  const records = [];
  const { gateway } = createGateway({
    inspector: createInspector(records),
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      body: createFailingStreamBody([
        'data: {"choices":[{"delta":{"content":"半句"}}]}\n\n',
      ]),
    }),
  });

  await assert.rejects(
    async () => {
      for await (const chunk of gateway.stream(
        [{ role: 'user', content: 'hi' }],
        { requestId: 'gateway-broken' },
      )) {
        assert.equal(chunk, '半句');
      }
    },
    (error) => error.errorCode === 'PROVIDER_NETWORK_ERROR',
  );
  assert.equal(records[0][0], 'sent');
  assert.equal(records[1][0], 'failed');
  assert.equal(
    records.some((record) => record[0] === 'completed'),
    false,
  );
});

test('调用方提前结束流时不应回写回复', async () => {
  const records = [];
  const { gateway } = createGateway({
    inspector: createInspector(records),
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      body: createStreamBody([
        'data: {"choices":[{"delta":{"content":"第一块"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"第二块"}}]}\n\n',
        'data: [DONE]\n\n',
      ]),
    }),
  });

  for await (const chunk of gateway.stream([{ role: 'user', content: 'hi' }], {
    requestId: 'gateway-early-exit',
  })) {
    assert.equal(chunk, '第一块');
    break;
  }

  assert.deepEqual(
    records.map((record) => record[0]),
    ['sent'],
  );
});

test('能力支持时应把图片转成 image_url parts 并去重', async () => {
  const records = [];
  const resolved = [];
  const { gateway, calls } = createGateway({
    inspector: createInspector(records),
    capabilities: { supportsActive: async () => true },
    images: {
      async resolve(imageId) {
        resolved.push(imageId);
        return {
          mime: 'image/webp',
          dataUrl: `data:image/webp;base64,${imageId}`,
        };
      },
    },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { content: 'ok' } }],
      }),
    }),
  });

  await gateway.complete(
    [
      { role: 'user', content: '当前页', imageIds: ['image-1'] },
      {
        role: 'user',
        content: '图片上下文',
        imageIds: ['image-1', 'image-2'],
        imageContext: true,
      },
    ],
    { requestId: 'gateway-images' },
  );

  const body = JSON.parse(calls[0].init.body);
  const current = body.messages[0].content;
  const context = body.messages[1].content;

  assert.deepEqual(current, [
    { type: 'text', text: '当前页' },
    {
      type: 'image_url',
      image_url: { url: 'data:image/webp;base64,image-1' },
    },
  ]);
  assert.deepEqual(context, [
    { type: 'text', text: '图片上下文' },
    {
      type: 'image_url',
      image_url: { url: 'data:image/webp;base64,image-2' },
    },
  ]);
  assert.deepEqual(resolved, ['image-1', 'image-2']);
  assert.equal(JSON.stringify(records).includes('data:image/webp'), false);
  assert.equal(records[0][1].messages[0].content, '当前页\n[1 image(s)]');
  assert.equal(records[0][1].messages[0].imageIds, undefined);
});

test('能力不支持时应降级纯文本并丢弃 imageContext', async () => {
  const records = [];
  const { gateway, calls } = createGateway({
    inspector: createInspector(records),
    capabilities: { supportsActive: async () => false },
    images: { resolve: async () => null },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { content: 'ok' } }],
      }),
    }),
  });

  await gateway.complete([
    { role: 'user', content: '当前页', imageIds: ['image-1'] },
    {
      role: 'user',
      content: '图片上下文',
      imageIds: ['image-1'],
      imageContext: true,
    },
  ]);

  const body = JSON.parse(calls[0].init.body);
  assert.deepEqual(body.messages, [{ role: 'user', content: '当前页' }]);
});

test('纯文字请求不应触发能力检测', async () => {
  let checks = 0;
  const { gateway } = createGateway({
    capabilities: {
      supportsActive: async () => {
        checks += 1;
        return true;
      },
    },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { content: 'ok' } }],
      }),
    }),
  });

  await gateway.complete([{ role: 'user', content: '纯文字' }]);
  assert.equal(checks, 0);
});

test('图片读取失败时应保留文本占位并继续请求', async () => {
  const { gateway, calls } = createGateway({
    capabilities: { supportsActive: async () => true },
    images: { resolve: async () => null },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{ message: { content: 'ok' } }],
      }),
    }),
  });

  await gateway.complete([
    { role: 'user', content: '当前页', imageIds: ['missing'] },
  ]);

  const body = JSON.parse(calls[0].init.body);
  assert.deepEqual(body.messages[0].content, [
    { type: 'text', text: '当前页' },
    { type: 'text', text: '[image unavailable]' },
  ]);
});

test('zhipu 通道小预算请求应注入 thinking disabled，其他通道与大预算不注入', async () => {
  const zhipuConfig = {
    id: 'zhipu',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    model: 'glm-5.3-flash',
    apiKey: 'sk-zhipu-secret',
  };
  const okFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ choices: [{ message: { content: 'ok' } }] }),
  });

  // 命中①：zhipu 预设 + 分类预算（120）→ 注入 thinking:{type:'disabled'}。
  const zhipu = createGateway({
    resolveActive: async () => ({ ok: true, config: zhipuConfig }),
    fetchImpl: okFetch,
  });
  await zhipu.gateway.complete([{ role: 'user', content: 'hi' }], {
    requestId: 'zhipu-classify',
    maxTokens: 120,
  });
  assert.deepEqual(JSON.parse(zhipu.calls[0].init.body).thinking, {
    type: 'disabled',
  });

  // 命中②：custom 通道但 baseUrl 指向 bigmodel.cn → 同样注入。
  const bigmodelCustom = createGateway({
    resolveActive: async () => ({
      ok: true,
      config: { ...zhipuConfig, id: 'custom' },
    }),
    fetchImpl: okFetch,
  });
  await bigmodelCustom.gateway.complete([{ role: 'user', content: 'hi' }], {
    maxTokens: 120,
  });
  assert.deepEqual(JSON.parse(bigmodelCustom.calls[0].init.body).thinking, {
    type: 'disabled',
  });

  // 不命中①：非 zhipu 通道同预算不注入。
  const other = createGateway({ fetchImpl: okFetch });
  await other.gateway.complete([{ role: 'user', content: 'hi' }], {
    maxTokens: 120,
  });
  assert.equal('thinking' in JSON.parse(other.calls[0].init.body), false);

  // 不命中②：zhipu 超出结构化预算封顶不注入。
  const large = createGateway({
    resolveActive: async () => ({ ok: true, config: zhipuConfig }),
    fetchImpl: okFetch,
  });
  await large.gateway.complete([{ role: 'user', content: 'hi' }], {
    maxTokens: 2000,
  });
  assert.equal('thinking' in JSON.parse(large.calls[0].init.body), false);
});

const createConfigFixture = () => {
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
    async isAvailable() {
      return true;
    },
    async encrypt(value) {
      return `encrypted:${value}`;
    },
    async decrypt(value) {
      return value.replace('encrypted:', '');
    },
  };

  return { store, cipher, service: new ProviderConfigService(store, cipher) };
};

const createInspectionStore = () => {
  const requests = new Map();

  return {
    requests,
    save(request) {
      requests.set(request.requestId, request);
    },
    get(requestId) {
      return requests.get(requestId);
    },
    prune() {},
  };
};

test('A7 激活 qwen 后教师轮应打到 DashScope 兼容端点并登记 providerId', async () => {
  // 真实 ProviderConfigService（fake store/cipher）+ 真实 TeacherRequestInspector
  // （fake 持久化 store）+ 真实 createModelGateway（注入 fetchImpl 捕获 URL）。
  const { service } = createConfigFixture();
  const inspectionStore = createInspectionStore();
  const inspector = new TeacherRequestInspector(
    { get: () => ({ ok: true, enabled: true }) },
    20,
    inspectionStore,
  );

  // 与真机操作顺序一致：先切到 qwen，再为该槽位写入 key。
  assert.equal((await service.setActive('qwen')).ok, true);
  assert.equal(
    (
      await service.save({
        id: 'qwen',
        model: 'qwen-plus',
        apiKey: 'sk-qwen-secret',
      })
    ).ok,
    true,
  );

  const calls = [];
  const gateway = createModelGateway({
    configService: service,
    inspector,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: 'ok' } }] }),
      };
    },
  });

  const content = await gateway.complete([{ role: 'user', content: 'hi' }], {
    requestId: 'a7-qwen',
  });

  assert.equal(content, 'ok');
  assert.equal(calls.length, 1);
  // 期望值写死字面量：从注册表反推会让本断言恒真，抓不到 URL 拼装回归。
  assert.equal(
    calls[0].url,
    'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
  );
  assert.equal(calls[0].init.headers.Authorization, 'Bearer sk-qwen-secret');
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.model, 'qwen-plus');

  const inspected = inspector.get('a7-qwen');
  assert.equal(inspected.ok, true);
  assert.equal(inspected.request.providerId, 'qwen');
  assert.equal(inspected.request.status, 'sent');
  assert.equal(inspected.request.model, 'qwen-plus');
  // 落库侧（request_inspections）同样应记录激活厂商。
  assert.equal(inspectionStore.requests.get('a7-qwen').providerId, 'qwen');
  assert.equal(inspectionStore.requests.get('a7-qwen').status, 'sent');
});
