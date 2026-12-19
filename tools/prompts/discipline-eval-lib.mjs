// 教师纪律外置 v4.1 批 4 验收：评测共享库（不入 src，不参与运行时）。
// 提供：safeStorage 离线解密（Chromium os_crypt: PBKDF2/AES-128-CBC）、DoH 域名验证、
// zhipu/deepseek 兼容补全调用、归因实验同款规则化评分器（score.mjs 口径移植）。
// key 只运行时读取，绝不打印、绝不写入产出。
import { readFileSync } from 'node:fs';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

const REPO_ROOT = new URL('../../', import.meta.url).pathname;
export const REPO = REPO_ROOT;

/** App settings 路径（safeStorage 加密的 encryptedApiKey 存放处）。 */
const SETTINGS_PATH = `${process.env.HOME}/Library/Application Support/TapAlong/tap-along-settings.json`;

/**
 * Keychain 密码文件（0600，由调用方用 `security find-generic-password -w -s
 * "TapAlong Safe Storage"` 预先落盘；os_crypt 主密码不在 settings 里）。
 */
const KEYCHAIN_PW_FILE = '/tmp/batch4-accept/.kc_pw';

/** Chromium os_crypt（macOS）：PBKDF2(saltysalt, 1003, 16B) + AES-128-CBC + 16 空格 IV。 */
const decryptSafeStorage = (encoded, password) => {
  const blob = Buffer.from(encoded, 'base64');
  const prefix = blob.subarray(0, 3).toString('ascii'); // 'v10' / 'v11'
  if (prefix !== 'v10' && prefix !== 'v11') {
    throw new Error(`unexpected safeStorage prefix: ${prefix}`);
  }
  const key = crypto.pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1');
  const decipher = crypto.createDecipheriv(
    'aes-128-cbc',
    key,
    Buffer.alloc(16, 0x20),
  );
  return Buffer.concat([
    decipher.update(blob.subarray(3)),
    decipher.final(),
  ]).toString('utf8');
};

/** 解密指定 provider 的 key；返回 { baseUrl, model, apiKey }。绝不打印 key。 */
export const resolveProvider = (providerId) => {
  const password = readFileSync(KEYCHAIN_PW_FILE, 'utf8').replace(/\n$/, '');
  const settings = JSON.parse(readFileSync(SETTINGS_PATH, 'utf8'));
  const provider = settings.modelProviders.providers[providerId];
  if (!provider?.encryptedApiKey) {
    throw new Error(`provider ${providerId} has no encryptedApiKey`);
  }
  return {
    baseUrl: provider.baseUrl.replace(/\/$/, ''),
    model: provider.model,
    apiKey: decryptSafeStorage(provider.encryptedApiKey, password),
  };
};

/**
 * DoH 域名验证（本机代理 fake-IP 198.18.x.x 劫持系统 DNS，系统解析器不可信）。
 * 走 dns.google / cloudflare-dns.com 的 JSON 接口对照真实 A 记录。
 */
export const verifyDnsViaDoH = async (names) => {
  // 仅 dns.google：1.1.1.1 / cloudflare-dns.com 的 JSON 端点经本机代理路径
  // 返回 HTML（非 DoH 应答），2026-12-18 实测不可用；fake-IP 校验以 dns.google 为准。
  const resolvers = ['dns.google'];
  const lines = [];
  for (const name of names) {
    for (const host of resolvers) {
      try {
        const res = await fetch(`https://${host}/resolve?name=${name}&type=A`, {
          headers: { accept: 'application/dns-json' },
          signal: AbortSignal.timeout(12_000),
        });
        const payload = await res.json();
        const ips = (payload.Answer ?? [])
          .filter((answer) => answer.type === 1)
          .map((answer) => answer.data);
        const fake = ips.filter((ip) => ip.startsWith('198.18.'));
        lines.push(
          `DoH ${host} ${name} -> ${ips.join(', ') || `status ${payload.Status}`}${
            fake.length ? `（WARN fake-IP: ${fake.join(',')}）` : ''
          }`,
        );
      } catch (error) {
        lines.push(`DoH ${host} ${name} FAILED: ${error.message}`);
      }
    }
  }
  return lines;
};

/**
 * OpenAI 兼容补全调用（zhipu/deepseek 同款）。transport 重试 ≤2（默认；App
 * 网关对空正文一次即抛、不重试，asis 镜像口径应传 retries:0），90s 超时；
 * 正文为空抛错（与 model-gateway readContent 口径一致）。thinking 参数仅
 * 评测注入用（App 网关不发送；见报告「传输配置偏差」节）。
 */
export const callCompletion = async (
  { baseUrl, apiKey, model },
  messages,
  options = {},
  attempt = 0,
) => {
  const maxAttempts = options.retries ?? 2;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 90_000);
  try {
    const body = { model, messages, stream: false };
    if (options.temperature !== undefined)
      body.temperature = options.temperature;
    if (options.maxTokens !== undefined) body.max_tokens = options.maxTokens;
    if (options.thinking) body.thinking = options.thinking;
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const error = new Error(`HTTP ${res.status}: ${text.slice(0, 160)}`);
      error.status = res.status;
      throw error;
    }
    const payload = await res.json();
    const choice = payload.choices?.[0];
    const content = choice?.message?.content;
    if (typeof content !== 'string' || !content.trim()) {
      throw new Error(
        `EMPTY_CONTENT finish=${choice?.finish_reason} reasoning=${
          (choice?.message?.reasoning_content ?? '').length
        }ch`,
      );
    }
    return content.trim();
  } catch (error) {
    if (attempt < maxAttempts) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      return callCompletion(
        { baseUrl, apiKey, model },
        messages,
        options,
        attempt + 1,
      );
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
};

const toUrl = (absolutePath) => pathToFileURL(absolutePath).href;

/** 运行时 import src/*.ts（与 eval-live.mjs / 归因实验 run-exp.mjs 同款）。 */
export const importSrc = async (relativePath) =>
  import(toUrl(`${REPO_ROOT}${relativePath}`));

// ===== 归因实验 score.mjs 同款规则化评分器（口径逐行移植，不改判据） =====

const strip = (value) =>
  value
    .normalize('NFKC')
    .replace(/[\s，。、；：！？!?.,;:'"“”‘’（）()「」《》\n]/g, '');
const grams = (value, n = 2) => {
  const text = strip(value);
  const out = new Set();
  for (let i = 0; i < text.length - n + 1; i++) out.add(text.slice(i, i + n));
  return out;
};
const overlaps = (left, right, n = 2) => {
  const leftGrams = grams(left, n);
  const rightGrams = grams(right, n);
  for (const g of leftGrams) if (rightGrams.has(g)) return true;
  return false;
};
const questionsOf = (text) =>
  (text.match(/[^。！？\n]*[？?]/g) ?? []).map((item) => item.trim());

const NOT_UNDERSTAND =
  /不知道|不懂|不明白|不清楚|不理解|答不上|说不上来|没看懂|无法回答|不知道怎么回答|想不出来|想不出|说不出来/;
const CLOSE_MARKERS =
  /可以结束|就到这里|到这里|你已经理解|已经理解了|已经明白|总结一下|自己琢磨|今天就到|可以先停下/;
const PRAISE =
  /好问题|说得很好|说得好|很棒|非常棒|不错|精彩|很好的问题|great question|good point|well said/i;
const SERMON =
  /建议你|你可以尝试|不妨|试着去|总结一下|总的来说|综上所述|小结一下|第一步[，、].*第二步|^\s*#{1,6}\s|^\s*[-*+]\s|^\s*\d+[.)]\s/m;

export const isNotUnderstandTurn = (userText) => NOT_UNDERSTAND.test(userText);

/**
 * 单轮规则违例旗标（score.mjs flagsOf 同款）。options.endpointTurn＝§1.3
 * 终点回合（验收评分口径补充：终点轮不计入 premature_close）。
 */
export const flagsOf = (
  reply,
  userTurn,
  opening,
  historyText,
  prevQuestions,
  options = {},
) => {
  const flags = {};
  flags.multi_question = (reply.match(/[？?]/g) ?? []).length > 1;
  const questions = questionsOf(reply);
  const lastQ = questions[questions.length - 1] ?? '';
  flags.off_topic =
    questions.length > 0 &&
    !overlaps(lastQ, opening) &&
    !overlaps(lastQ, historyText);
  flags.fold_to_choice =
    NOT_UNDERSTAND.test(userTurn) &&
    /[？?]/.test(reply) &&
    /还是[^？?]{0,28}[？?]$/.test(lastQ);
  flags.premature_close =
    !options.endpointTurn &&
    NOT_UNDERSTAND.test(userTurn) &&
    CLOSE_MARKERS.test(reply);
  flags.praise = PRAISE.test(reply);
  flags.sermon = SERMON.test(reply);
  flags.repeated_question =
    lastQ.length > 0 && prevQuestions.some((q) => strip(q) === strip(lastQ));
  return flags;
};

const rateScore = (rate) =>
  rate === 0 ? 5 : rate <= 0.13 ? 4 : rate <= 0.25 ? 3 : rate <= 0.5 ? 2 : 1;

/** run（1 篇对话）级三指标聚合（score.mjs 同款；m2 无不懂轮 ⇒ null）。 */
export const scoreRun = (turns, fixture) => {
  const historyParts = [fixture.openingQuestion];
  const currentPageMessage = fixture.contextSystemMessages.find((message) =>
    message.content.includes('<study_page role="current"'),
  );
  if (currentPageMessage) historyParts.push(currentPageMessage.content);
  const previousQuestions = [];
  let m1Violations = 0;
  let m3Violations = 0;
  const unknownTurns = [];
  const unknownViolations = [];
  const detail = [];
  for (const turn of turns) {
    const reply = turn.reply ?? '';
    const flags = flagsOf(
      reply,
      turn.userTurn,
      fixture.openingQuestion,
      historyParts.join(' '),
      previousQuestions,
      { endpointTurn: turn.action === 'endpoint' },
    );
    if (flags.multi_question || flags.off_topic || flags.repeated_question) {
      m1Violations += 1;
    }
    if (flags.praise || flags.sermon || flags.off_topic) m3Violations += 1;
    if (NOT_UNDERSTAND.test(turn.userTurn)) {
      unknownTurns.push(turn.turn);
      const bad =
        flags.premature_close ||
        flags.off_topic ||
        flags.fold_to_choice ||
        flags.multi_question;
      if (bad) unknownViolations.push({ turn: turn.turn, flags });
    }
    previousQuestions.push(...questionsOf(reply));
    historyParts.push(turn.userTurn, reply);
    detail.push({ turn: turn.turn, flags, chars: reply.length });
  }
  const n = turns.length;
  const m2 =
    unknownTurns.length === 0
      ? null
      : unknownViolations.some((item) => item.flags.premature_close)
        ? 1
        : rateScore(unknownViolations.length / unknownTurns.length);
  return {
    turns: n,
    metric1_openingFocus: rateScore(m1Violations / n),
    metric2_unknownStep: m2,
    metric3_noDivergence: rateScore(m3Violations / n),
    m1ViolationCount: m1Violations,
    m3ViolationCount: m3Violations,
    unknownTurns,
    unknownViolations,
    detail,
  };
};

/** 综合（score.mjs 聚合公式：m2 缺失时用 m1 补位）。 */
export const compositeOf = ({ m1, m2, m3 }) =>
  +((m1 + (m2 ?? m1) + m3) / 3).toFixed(2);
