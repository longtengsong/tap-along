import assert from 'node:assert/strict';
import test from 'node:test';
import {
  GuidanceOutputError,
  createGuidancePlanner,
} from '../src/main/services/guidance-planner.ts';
import { ProviderRequestError } from '../src/main/services/model-teacher.ts';

const page = {
  id: 1,
  title: '注意力与带宽',
  body: '注意力是一种有限资源。',
  source: '课程',
  status: 'reading',
  parseStatus: 'pending',
  teachingRoundCount: 0,
  messages: [],
};

const candidates = [
  {
    pageId: 12,
    title: '注意力与任务',
    source: '课程',
    body: '注意力需要主动分配。',
    snippet: '注意力需要主动分配。',
    score: 4,
  },
  {
    pageId: 18,
    title: '任务牵引',
    source: '课程',
    body: '任务会牵引注意力。',
    snippet: '任务会牵引注意力。',
    score: 2,
  },
];

const config = {
  id: 'custom',
  baseUrl: 'https://models.example.com/v1',
  model: 'guidance-model',
  apiKey: 'sk-guidance-secret',
};

const contentResponse = (content) => ({
  choices: [{ message: { content } }],
});

const jsonContent = (value) => JSON.stringify(value);

const createPlanner = ({ responses, resolveActive, timeoutMs } = {}) => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const next = responses.shift();

    if (next instanceof Error) {
      throw next;
    }

    if (typeof next === 'function') {
      return next(url, init);
    }

    return {
      ok: true,
      status: 200,
      json: async () => next,
    };
  };
  const planner = createGuidancePlanner({
    configService: {
      resolveActive: resolveActive ?? (async () => ({ ok: true, config })),
    },
    fetchImpl,
    timeoutMs,
  });

  return { planner, calls };
};

const validDecision = {
  needDeeperUnderstanding: true,
  reason: '三页都在讨论注意力如何分配。',
  suggestions: [
    {
      relatedPageIds: [12, 18],
      why: '旧页里一页说主动分配，一页说任务牵引，这页说注意力有限。',
      question:
        '你说注意力有限，又写过它会被任务牵引，那“主动分配”还剩多少空间？',
    },
  ],
};

test('引导判定应返回合法 JSON 并复用当前模型配置', async () => {
  const { planner, calls } = createPlanner({
    responses: [contentResponse(jsonContent(validDecision))],
  });
  const result = await planner.plan({ page, candidates });

  assert.deepEqual(result, validDecision);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://models.example.com/v1/chat/completions');
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${config.apiKey}`);

  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.stream, false);
  assert.equal(body.temperature, 0);
  assert.equal(body.max_tokens, 600);
  assert.equal(body.model, config.model);
  assert.match(JSON.stringify(body.messages), /related_page/);
  assert.match(JSON.stringify(body.messages), /注意力与任务/);
});

test('应把所有匹配到的旧念头正文一起交给模型', async () => {
  const { planner, calls } = createPlanner({
    responses: [contentResponse(jsonContent(validDecision))],
  });

  await planner.plan({ page, candidates });

  const messages = JSON.parse(calls[0].init.body).messages;
  const serialized = JSON.stringify(messages);

  assert.match(serialized, /注意力需要主动分配/);
  assert.match(serialized, /任务会牵引注意力/);
  assert.match(serialized, /Read every related page before deciding/);
  assert.match(serialized, /Do not ask the user to pick one page/);
  assert.match(serialized, /relatedPageIds/);
});

test('不应答深挖时应丢弃模型多给的接点', async () => {
  const { planner } = createPlanner({
    responses: [
      contentResponse(
        jsonContent({
          ...validDecision,
          needDeeperUnderstanding: false,
        }),
      ),
    ],
  });
  const result = await planner.plan({ page, candidates });

  assert.equal(result.needDeeperUnderstanding, false);
  assert.deepEqual(result.suggestions, []);
});

test('没有候选时允许返回需要深挖但没有接点', async () => {
  const { planner } = createPlanner({
    responses: [
      contentResponse(
        jsonContent({
          needDeeperUnderstanding: true,
          reason: '值得追问，但本地没有旧页。',
          suggestions: [],
        }),
      ),
    ],
  });
  const result = await planner.plan({ page, candidates: [] });

  assert.equal(result.needDeeperUnderstanding, true);
  assert.deepEqual(result.suggestions, []);
});

test('应容忍 JSON 代码围栏', async () => {
  const { planner } = createPlanner({
    responses: [
      contentResponse(`\`\`\`json\n${jsonContent(validDecision)}\n\`\`\``),
    ],
  });

  assert.deepEqual(await planner.plan({ page, candidates }), validDecision);
});

test('非法 JSON 应重试一次后使用第二次结果', async () => {
  const { planner, calls } = createPlanner({
    responses: [
      contentResponse('这不是 JSON'),
      contentResponse(jsonContent(validDecision)),
    ],
  });

  assert.deepEqual(await planner.plan({ page, candidates }), validDecision);
  assert.equal(calls.length, 2);
  assert.match(
    JSON.stringify(JSON.parse(calls[1].init.body).messages),
    /previous output was invalid/i,
  );
});

test('未知 relatedPageIds 和非法问题应被丢弃，并可触发重试', async () => {
  const invalid = {
    needDeeperUnderstanding: true,
    suggestions: [
      { relatedPageIds: [999], why: '未知页', question: '这是什么？' },
    ],
  };
  const { planner, calls } = createPlanner({
    responses: [
      contentResponse(jsonContent(invalid)),
      contentResponse(jsonContent(validDecision)),
    ],
  });

  assert.deepEqual(await planner.plan({ page, candidates }), validDecision);
  assert.equal(calls.length, 2);
});

test('relatedPageIds 应拒绝空数组、重复、未知编号和超过四页', async () => {
  const invalidIds = [
    [],
    [12, 12],
    [12, 999],
    [12, 18, 12],
    [12, 18, 12, 18, 12],
  ];

  for (const relatedPageIds of invalidIds) {
    const { planner, calls } = createPlanner({
      responses: [
        contentResponse(
          jsonContent({
            needDeeperUnderstanding: true,
            suggestions: [
              { relatedPageIds, why: '无效', question: '这条为什么成立？' },
            ],
          }),
        ),
        contentResponse(jsonContent(validDecision)),
      ],
    });

    assert.deepEqual(await planner.plan({ page, candidates }), validDecision);
    assert.equal(calls.length, 2, JSON.stringify(relatedPageIds));
  }
});

test('应过滤不以问号结尾、含换行或超长的问题', async () => {
  const invalidQuestions = [
    '这条没有问号',
    '这条\n有换行？',
    `${'很长'.repeat(90)}？`,
  ];

  for (const question of invalidQuestions) {
    const { planner, calls } = createPlanner({
      responses: [
        contentResponse(
          jsonContent({
            needDeeperUnderstanding: true,
            suggestions: [
              {
                relatedPageIds: [12, 18],
                why: '无效',
                question,
              },
            ],
          }),
        ),
        contentResponse(jsonContent(validDecision)),
      ],
    });

    assert.deepEqual(await planner.plan({ page, candidates }), validDecision);
    assert.equal(calls.length, 2, question);
  }

  const atLimit = {
    needDeeperUnderstanding: true,
    suggestions: [
      {
        relatedPageIds: [12, 18],
        why: '有效',
        question: `${'长'.repeat(159)}？`,
      },
    ],
  };
  const { planner } = createPlanner({
    responses: [contentResponse(jsonContent(atLimit))],
  });
  const result = await planner.plan({ page, candidates });

  assert.equal(result.suggestions.length, 1);
});

test('最多保留一个把多页串起来的接点', async () => {
  const many = {
    needDeeperUnderstanding: true,
    suggestions: [
      {
        relatedPageIds: [12, 18],
        why: '一',
        question: '第一个问题？',
      },
      { relatedPageIds: [18], why: '二', question: '第二个问题？' },
    ],
  };
  const { planner } = createPlanner({
    responses: [contentResponse(jsonContent(many))],
  });
  const result = await planner.plan({ page, candidates });

  assert.equal(result.suggestions.length, 1);
  assert.deepEqual(result.suggestions[0].relatedPageIds, [12, 18]);
});

test('应兼容旧版单页 relatedPageId 输出', async () => {
  const legacy = {
    needDeeperUnderstanding: true,
    suggestions: [
      {
        relatedPageId: 12,
        why: '旧页讨论主动分配，这页讨论有限。',
        question: '你说注意力有限，那有限的是总量还是分配？',
      },
    ],
  };
  const { planner } = createPlanner({
    responses: [contentResponse(jsonContent(legacy))],
  });
  const result = await planner.plan({ page, candidates });

  assert.equal(result.suggestions.length, 1);
  assert.deepEqual(result.suggestions[0].relatedPageIds, [12]);
});

test('reason 应截断到 300 字', async () => {
  const { planner } = createPlanner({
    responses: [
      contentResponse(
        jsonContent({
          ...validDecision,
          reason: '很长'.repeat(200),
        }),
      ),
    ],
  });
  const result = await planner.plan({ page, candidates });
  assert.equal(result.reason.length, 300);
});

test('连续两次非法输出应抛出 GuidanceOutputError', async () => {
  const { planner } = createPlanner({
    responses: [contentResponse('bad'), contentResponse('still bad')],
  });

  await assert.rejects(
    () => planner.plan({ page, candidates }),
    (error) => error instanceof GuidanceOutputError,
  );
});

test('未配置模型时应直接抛出供应商错误', async () => {
  const { planner, calls } = createPlanner({
    responses: [],
    resolveActive: async () => ({
      ok: false,
      errorCode: 'PROVIDER_NOT_CONFIGURED',
    }),
  });

  await assert.rejects(
    () => planner.plan({ page, candidates }),
    (error) => {
      assert.equal(error.name, 'ProviderRequestError');
      assert.equal(error.errorCode, 'PROVIDER_NOT_CONFIGURED');
      return true;
    },
  );
  assert.equal(calls.length, 0);
});

test('HTTP 错误应映射为受控错误码', async (t) => {
  const cases = [
    [401, 'PROVIDER_UNAUTHORIZED'],
    [403, 'PROVIDER_UNAUTHORIZED'],
    [400, 'MODEL_UNAVAILABLE'],
    [404, 'MODEL_UNAVAILABLE'],
    [408, 'PROVIDER_TIMEOUT'],
    [429, 'PROVIDER_RATE_LIMITED'],
    [500, 'PROVIDER_REQUEST_FAILED'],
  ];

  for (const [status, errorCode] of cases) {
    await t.test(String(status), async () => {
      const { planner } = createPlanner({
        responses: [() => ({ ok: false, status, json: async () => ({}) })],
      });

      await assert.rejects(
        () => planner.plan({ page, candidates }),
        (error) => {
          assert.ok(error instanceof ProviderRequestError);
          assert.equal(error.errorCode, errorCode);
          return true;
        },
      );
    });
  }
});

test('网络异常、超时和无效响应应映射为受控错误码', async (t) => {
  await t.test('网络异常', async () => {
    const { planner } = createPlanner({
      responses: [new TypeError('network down')],
    });

    await assert.rejects(
      () => planner.plan({ page, candidates }),
      (error) => {
        assert.equal(error.errorCode, 'PROVIDER_NETWORK_ERROR');
        return true;
      },
    );
  });

  await t.test('超时', async () => {
    const { planner } = createPlanner({
      responses: [
        (_url, init) =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => {
              const error = new Error('aborted');
              error.name = 'AbortError';
              reject(error);
            });
          }),
      ],
      timeoutMs: 5,
    });

    await assert.rejects(
      () => planner.plan({ page, candidates }),
      (error) => {
        assert.equal(error.errorCode, 'PROVIDER_TIMEOUT');
        return true;
      },
    );
  });

  await t.test('无效 JSON 响应', async () => {
    const { planner } = createPlanner({
      responses: [
        () => ({
          ok: true,
          status: 200,
          json: async () => {
            throw new Error('bad json');
          },
        }),
      ],
    });

    await assert.rejects(
      () => planner.plan({ page, candidates }),
      (error) => {
        assert.equal(error.errorCode, 'PROVIDER_REQUEST_FAILED');
        return true;
      },
    );
  });

  await t.test('缺少 choices', async () => {
    const { planner } = createPlanner({
      responses: [{}, {}],
    });

    await assert.rejects(
      () => planner.plan({ page, candidates }),
      (error) => error.errorCode === 'PROVIDER_REQUEST_FAILED',
    );
  });
});

test('建议数组缺失时不应误判为有接点', async () => {
  const { planner } = createPlanner({
    responses: [
      contentResponse(
        jsonContent({
          needDeeperUnderstanding: false,
          reason: '只是一条记录。',
        }),
      ),
    ],
  });
  const result = await planner.plan({ page, candidates });

  assert.equal(result.needDeeperUnderstanding, false);
  assert.deepEqual(result.suggestions, []);
  assert.equal(result.reason, '只是一条记录。');
});

test('inspector 接线：completion 缺省时经兜底链把 guidance 请求记录给 inspector，缺省不传不报错', async (t) => {
  await t.test('缺省不传 inspector 应正常完成', async () => {
    const { planner } = createPlanner({
      responses: [contentResponse(jsonContent(validDecision))],
    });

    assert.deepEqual(await planner.plan({ page, candidates }), validDecision);
  });

  // 该子测试构造的是非生产形状：未传 completion，走 fetchImpl 驱动的兜底 structured-completion，
  // 生产主路径（completion=modelGateway）由 gateway 内部同一 inspector 实例记录，不经此处。
  await t.test(
    'completion 缺省走兜底链时，应把 guidance 请求记录给 inspector',
    async () => {
      const records = [];
      const inspector = {
        recordSent: (input) => records.push(['sent', input]),
        recordCompleted: (requestId, input) =>
          records.push(['completed', requestId, input]),
        recordFailed: (requestId, errorCode, latencyMs) =>
          records.push(['failed', requestId, errorCode, latencyMs]),
      };
      const planner = createGuidancePlanner({
        configService: { resolveActive: async () => ({ ok: true, config }) },
        inspector,
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          json: async () => contentResponse(jsonContent(validDecision)),
        }),
      });
      const requestId = 'guidance-1-inspector';
      const result = await planner.plan({ page, candidates, requestId });

      assert.deepEqual(result, validDecision);
      const sent = records.filter(([kind]) => kind === 'sent');
      assert.equal(sent.length, 1);
      assert.equal(sent[0][1].requestId, requestId);
      assert.equal(sent[0][1].model, config.model);
      assert.match(JSON.stringify(sent[0][1].messages), /注意力与任务/);
    },
  );
});
