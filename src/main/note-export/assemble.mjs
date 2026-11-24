// @ts-check
/**
 * 组装层：把「已取出的行集合」拼成 `NoteExportBundle`。
 *
 * 纯函数，零依赖：不执行 SQL、不读文件、不 import electron。
 *
 * 命名风格（刻意混合，勿统一）：
 * - `note` / `inspection` / `messages` 内的键保持 DB 的 snake_case（整行透传保真，
 *   **禁止任何重映射/白名单/投影**，这是 D2「加列零改动」的前提）；
 * - 契约自身的键用 camelCase（`noteId` / `requestMessages` / `requestId`）。
 */

import {
  NOTE_EXPORT_KIND,
  NOTE_EXPORT_SCHEMA_VERSION,
  relatedTableNames,
} from './related-tables.mjs';

/** 非法 companion_log 时保留的原文字节数。 */
export const RAW_EXCERPT_LIMIT_BYTES = 2048;

/** 开场白消息的固定 requestId，不算一轮。 */
export const OPENING_REQUEST_ID = 'opening';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

/**
 * @param {string} text
 * @param {number} limitBytes
 */
const truncateUtf8 = (text, limitBytes) => {
  const bytes = textEncoder.encode(text);

  return bytes.byteLength <= limitBytes
    ? text
    : textDecoder.decode(bytes.slice(0, limitBytes));
};

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
const isRecord = (value) =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * @param {(() => Date | string) | Date | string | undefined} now
 */
const toIsoTimestamp = (now) => {
  const value = typeof now === 'function' ? now() : (now ?? new Date());
  const date = value instanceof Date ? value : new Date(value);

  return Number.isNaN(date.getTime())
    ? new Date().toISOString()
    : date.toISOString();
};

/**
 * 解析 companion_log。降级必须显式标记，不得静默。
 *
 * @param {unknown} rawLog
 * @returns {{
 *   messages: Array<Record<string, unknown>>,
 *   degraded: null | 'missing' | 'invalid-json',
 *   rawExcerpt: string | null,
 * }}
 */
export const parseCompanionLog = (rawLog) => {
  if (rawLog === null || rawLog === undefined || rawLog === '') {
    return { messages: [], degraded: 'missing', rawExcerpt: null };
  }

  if (typeof rawLog !== 'string') {
    return {
      messages: [],
      degraded: 'invalid-json',
      rawExcerpt: truncateUtf8(String(rawLog), RAW_EXCERPT_LIMIT_BYTES),
    };
  }

  try {
    const parsed = JSON.parse(rawLog);

    if (!Array.isArray(parsed)) {
      return {
        messages: [],
        degraded: 'invalid-json',
        rawExcerpt: truncateUtf8(rawLog, RAW_EXCERPT_LIMIT_BYTES),
      };
    }

    return { messages: parsed, degraded: null, rawExcerpt: null };
  } catch {
    return {
      messages: [],
      degraded: 'invalid-json',
      rawExcerpt: truncateUtf8(rawLog, RAW_EXCERPT_LIMIT_BYTES),
    };
  }
};

/**
 * 按消息出现顺序取出可关联的 requestId（去重、去掉 'opening' 与空值）。
 *
 * 已有解析结果时用这个版本，避免对 companion_log 重复 `JSON.parse`。
 *
 * @param {Array<unknown>} messages
 * @returns {string[]}
 */
export const collectRequestIdsFromMessages = (messages) => {
  const requestIds = [];
  const seen = new Set();

  for (const message of Array.isArray(messages) ? messages : []) {
    if (!isRecord(message) || typeof message.requestId !== 'string') {
      continue;
    }

    const requestId = message.requestId;

    if (!requestId.trim() || requestId === OPENING_REQUEST_ID) {
      continue;
    }

    if (seen.has(requestId)) {
      continue;
    }

    seen.add(requestId);
    requestIds.push(requestId);
  }

  return requestIds;
};

/**
 * @param {unknown} rawLog
 * @returns {string[]}
 */
export const collectRequestIds = (rawLog) =>
  collectRequestIdsFromMessages(parseCompanionLog(rawLog).messages);

/**
 * @param {unknown} rawMessages
 * @returns {{ ok: boolean, requestMessages: Array<unknown> }}
 */
const parseRequestMessages = (rawMessages) => {
  if (typeof rawMessages !== 'string' || rawMessages === '') {
    return { ok: true, requestMessages: [] };
  }

  try {
    const parsed = JSON.parse(rawMessages);

    return Array.isArray(parsed)
      ? { ok: true, requestMessages: parsed }
      : { ok: false, requestMessages: [] };
  } catch {
    return { ok: false, requestMessages: [] };
  }
};

/**
 * @param {string} requestId
 * @param {Record<string, any> | null} inspection
 */
const buildTurn = (requestId, inspection) => {
  /** @type {Array<{ level: 'warn' | 'info', code: string, requestId?: string }>} */
  const diagnostics = [];

  if (!inspection) {
    diagnostics.push({
      level: 'warn',
      code: 'MISSING_INSPECTION',
      requestId,
    });

    return {
      requestId,
      assistantReply: null,
      inspection: null,
      requestMessages: [],
      diagnostics,
    };
  }

  const parsed = parseRequestMessages(inspection.messages);

  if (!parsed.ok) {
    diagnostics.push({
      level: 'warn',
      code: 'INVALID_REQUEST_MESSAGES',
      requestId,
    });
  }

  return {
    requestId,
    // 与 inspection.reply 同源：缺失时为 null，不从 messages 反推。
    assistantReply:
      typeof inspection.reply === 'string' ? inspection.reply : null,
    inspection,
    requestMessages: parsed.requestMessages,
    diagnostics,
  };
};

/**
 * @param {{
 *   noteId: number,
 *   noteRow: Record<string, unknown>,
 *   inspections?: Array<Record<string, unknown>>,
 *   relatedRows?: Record<string, Array<Record<string, unknown>>>,
 *   conversation?: ReturnType<typeof parseCompanionLog>,
 *   requestIds?: ReadonlyArray<string>,
 *   now?: (() => Date | string) | Date | string,
 *   schemaVersion?: number,
 * }} input
 */
export const assembleNoteExport = ({
  noteId,
  noteRow,
  inspections = [],
  relatedRows = {},
  conversation: parsedConversation,
  requestIds: plannedRequestIds,
  now,
  schemaVersion = NOTE_EXPORT_SCHEMA_VERSION,
}) => {
  // 编排层已解析过 companion_log 时直接复用，避免同一份 JSON 解析多次。
  const conversation =
    parsedConversation ?? parseCompanionLog(noteRow?.companion_log);
  /** @type {Array<{ level: 'warn' | 'info', code: string, requestId?: string }>} */
  const diagnostics = [];

  if (conversation.degraded === 'missing') {
    diagnostics.push({ level: 'warn', code: 'COMPANION_LOG_MISSING' });
  } else if (conversation.degraded === 'invalid-json') {
    diagnostics.push({ level: 'warn', code: 'COMPANION_LOG_INVALID_JSON' });
  }

  for (const message of conversation.messages) {
    if (!isRecord(message)) {
      continue;
    }

    const requestId = message.requestId;

    if (typeof requestId === 'string' && requestId === OPENING_REQUEST_ID) {
      // 开场白是消息，不是一轮，不记诊断。
      continue;
    }

    if (typeof requestId !== 'string' || !requestId.trim()) {
      diagnostics.push({ level: 'warn', code: 'MISSING_REQUEST_ID' });
    }
  }

  const inspectionsByRequestId = new Map();
  const duplicateRequestIds = new Set();

  for (const inspection of inspections) {
    const requestId = isRecord(inspection) ? inspection.request_id : null;

    if (typeof requestId !== 'string') {
      continue;
    }

    if (inspectionsByRequestId.has(requestId)) {
      // 同一 requestId 的多行只取第一行；不得静默丢弃，至少留一条诊断。
      // （注册点若让第二张表也 target:'turns'，重号的请求会走到这里。）
      if (!duplicateRequestIds.has(requestId)) {
        duplicateRequestIds.add(requestId);
        diagnostics.push({
          level: 'warn',
          code: 'DUPLICATE_INSPECTION_ROWS',
          requestId,
        });
      }

      continue;
    }

    inspectionsByRequestId.set(requestId, inspection);
  }

  const requestIds =
    plannedRequestIds ?? collectRequestIdsFromMessages(conversation.messages);
  const turns = requestIds.map((requestId) =>
    buildTurn(requestId, inspectionsByRequestId.get(requestId) ?? null),
  );

  // M1：turn 级诊断同时进顶层，否则只读 bundle.diagnostics 的消费方会误判为干净。
  // 保留 turns[].diagnostics 原样（同一对象），不合并、不重排。
  for (const turn of turns) {
    diagnostics.push(...turn.diagnostics);
  }

  /** @type {Record<string, Array<Record<string, unknown>>>} */
  const relatedTables = {};

  for (const tableName of relatedTableNames()) {
    const rows = relatedRows?.[tableName];

    relatedTables[tableName] = Array.isArray(rows) ? rows : [];
  }

  // sections 是给消费方的目录：本次导出实际包含哪些区块，由上面组装结果自动派生，
  // 不需要人工维护（它不是抽取白名单，抽取仍由 SELECT * + 注册点决定）。
  const payload = {
    // 整行透传：键 = 列名，未来新增列自动出现，禁止补 null 垫片。
    note: noteRow,
    conversation,
    turns,
    relatedTables,
    diagnostics,
  };

  return {
    kind: NOTE_EXPORT_KIND,
    schemaVersion,
    exportedAt: toIsoTimestamp(now),
    noteId,
    ...payload,
    sections: Object.keys(payload),
  };
};
