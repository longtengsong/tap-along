// 教师纪律外置 v4.1 批 4 验收工具：分类器 live 准确率校准（不入 src）。
// 金标：tests/fixtures/turn-classification-golden.json（33 例，批 2 校准）。
// 链路：src/main/services/discipline/classifier.ts 真实链路（prompt 组装＋
// 契约重试＋parseTurnClassificationOutput），仅传输层注入（completion 选项
// 即分类器为测试预留的注入点）；模型走本机 App 加密 key（safeStorage 解密）。
// 用法：node tools/prompts/eval-classifier-live.mjs [--provider zhipu] [--mode both]
//       [--model xxx] [--limit N] [--out /tmp/batch4-accept/classifier-live.json]
// 验收线（AI教师需求定义.md v4.1 §5.4）：分类准确率 ≥80%（文档参数）。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import {
  resolveProvider,
  callCompletion,
  verifyDnsViaDoH,
  importSrc,
} from './discipline-eval-lib.mjs';

const argOf = (name) => {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : null;
};
const providerId = argOf('--provider') ?? 'zhipu';
const modelOverride = argOf('--model');
const modeArg = argOf('--mode') ?? 'both'; // asis | nothink | both
const limit = argOf('--limit') ? Number(argOf('--limit')) : Infinity;
const outPath = argOf('--out') ?? '/tmp/batch4-accept/classifier-live.json';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const golden = JSON.parse(
  readFileSync(
    new URL(
      '../../tests/fixtures/turn-classification-golden.json',
      import.meta.url,
    ),
    'utf8',
  ),
);

const { createTurnClassifier } = await importSrc(
  'src/main/services/discipline/classifier.ts',
);

/** 金标例 → 分类器输入（PageSnapshot 最小面 + sessionGoal）。 */
const toClassifyInput = (item) => ({
  page: {
    id: 0,
    title: '',
    body: item.noteExcerpt,
    source: '',
    status: 'active',
    parseStatus: 'ready',
    teachingRoundCount: item.history.length,
    messages: item.history.map((turn, index) => ({
      role: turn.role,
      text: turn.text,
      requestId: `golden-${item.id}-${index}`,
    })),
  },
  sessionGoal: item.sessionGoal,
  userText: item.userText,
});

/** 双口径传输配置：asis＝App 网关镜像（t=0, mt=120；P0 修复后网关对 zhipu
 * 小预算非流式请求注入 thinking:disabled，镜像同步）；nothink＝评测注入
 * 同款（与 asis 等价，保留作历史口径对照）。 */
const MODES = {
  // App 网关镜像：temperature 0、max_tokens=120、thinking disabled
  // （model-gateway shouldDisableZhipuThinking 命中 zhipu+≤600）、空正文不重试。
  asis: { temperature: 0, thinking: { type: 'disabled' }, retries: 0 },
  // 历史设计意图口径：同款 thinking:disabled（P0 修复前仅评测侧注入）。
  nothink: { temperature: 0, thinking: { type: 'disabled' } },
};

const judge = (expected, outcome) => {
  if (!outcome.ok) {
    return {
      pass: false,
      labelPass: false,
      subPass: false,
      kindPass: null,
      errorCode: outcome.errorCode,
    };
  }
  const classification = outcome.classification;
  const labelPass = classification.label === expected.label;
  const subPass = classification.sameSubQuestion === expected.sameSubQuestion;
  const kindPass =
    expected.explainKind === undefined
      ? null
      : classification.label === 'explain_request' &&
        classification.explainKind === expected.explainKind;
  return {
    pass: labelPass && subPass && (kindPass === null || kindPass),
    labelPass,
    subPass,
    kindPass,
  };
};

const runMode = async (mode, config, provider) => {
  const completion = {
    complete: (messages, options = {}) =>
      callCompletion(provider, messages, {
        temperature: config.temperature,
        maxTokens: options.maxTokens,
        thinking: config.thinking,
        retries: config.retries,
      }),
  };
  const classifier = createTurnClassifier({ completion });
  const results = [];
  let labelHits = 0;
  let subHits = 0;
  let fullHits = 0;
  let degraded = 0;
  const cases =
    limit === Infinity ? golden.cases : golden.cases.slice(0, limit);
  let done = 0;
  for (const item of cases) {
    const input = toClassifyInput(item);
    const started = Date.now();
    let outcome;
    try {
      outcome = await classifier.classify(input);
    } catch (error) {
      outcome = { ok: false, errorCode: `HARNESS:${error.message}` };
    }
    const verdict = judge(item.expected, outcome);
    if (!outcome.ok) degraded += 1;
    if (verdict.labelPass) labelHits += 1;
    if (verdict.subPass) subHits += 1;
    if (verdict.pass) fullHits += 1;
    results.push({
      id: item.id,
      expected: item.expected,
      actual: outcome.ok
        ? {
            label: outcome.classification.label,
            sameSubQuestion: outcome.classification.sameSubQuestion,
            explainKind: outcome.classification.explainKind ?? null,
            reason: outcome.classification.reason ?? null,
          }
        : { degraded: true, errorCode: outcome.errorCode },
      verdict,
      latencyMs: Date.now() - started,
    });
    done += 1;
    process.stdout.write(
      `[${mode} ${done}/${cases.length}] ${item.id} ${
        verdict.pass ? 'PASS' : 'FAIL'
      }${outcome.ok ? '' : ` (${outcome.errorCode})`}\n`,
    );
    await sleep(900);
  }
  const n = cases.length;
  return {
    mode,
    model: provider.model,
    total: n,
    labelAccuracy: +(labelHits / n).toFixed(4),
    sameSubAccuracy: +(subHits / n).toFixed(4),
    fullContractAccuracy: +(fullHits / n).toFixed(4),
    degradedCount: degraded,
    cases: results,
  };
};

// ---- main ----
mkdirSync(path.dirname(outPath), { recursive: true });
console.log('== DoH 验证 ==');
for (const line of await verifyDnsViaDoH([
  'open.bigmodel.cn',
  'api.deepseek.com',
])) {
  console.log(line);
}
const provider = resolveProvider(providerId);
if (modelOverride) provider.model = modelOverride;
console.log(
  `provider=${providerId} model=${provider.model} cases=${golden.cases.length} modes=${modeArg}`,
);

const modes = modeArg === 'both' ? ['asis', 'nothink'] : [modeArg];
const report = {
  fixture: 'turn-classification-golden.json',
  total: golden.cases.length,
  runs: [],
};
for (const mode of modes) {
  report.runs.push(await runMode(mode, MODES[mode], provider));
}
writeFileSync(outPath, `${JSON.stringify(report, null, 1)}\n`);
console.log(`== 汇总（写入 ${outPath}）==`);
for (const run of report.runs) {
  console.log(
    `${run.mode}: labelAcc=${run.labelAccuracy} sameSubAcc=${run.sameSubAccuracy} fullAcc=${run.fullContractAccuracy} degraded=${run.degradedCount}/${run.total}`,
  );
}
