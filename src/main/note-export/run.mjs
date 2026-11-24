// @ts-check
/**
 * 导出编排：串起「注册点 → 查询计划 → 组装」。
 *
 * 只接受注入的 DB 适配器 `{ all(sql, params) }`：
 * - main 进程注入把 `node:sqlite` 的 `DatabaseSync` 包一层的适配器；
 * - CLI 注入同样的包装。
 *
 * 禁止：`import 'node:sqlite'` / `electron` / `fs` / `clipboard` / `net`。
 * 核心不执行任何不可预期会抛出的动作：所有失败都落成错误码返回。
 */

import {
  assembleNoteExport,
  collectRequestIdsFromMessages,
  parseCompanionLog,
} from './assemble.mjs';
import {
  NOTE_EXPORT_SCHEMA_VERSION,
  planInspectionQueries,
  planRelatedQueries,
} from './related-tables.mjs';

/** 只取该笔记的一整行；列由 schema 决定，不写字段清单。 */
export const NOTE_QUERY = 'SELECT * FROM pages WHERE id = ?';

/**
 * 默认规模防护阈值（D6）——只给「不传 limits」的壳用（IPC）。
 * 阈值由壳注入，不写死在导出逻辑里：同一份库在 CLI 出口默认不设限，
 * 否则超限笔记会在两个出口都导不出（H1）。
 */
export const NOTE_EXPORT_DEFAULT_LIMITS = Object.freeze({
  maxBytes: 2 * 1024 * 1024,
  maxMessages: 5000,
});

const MEBIBYTE = 1024 * 1024;

const textEncoder = new TextEncoder();

/** @param {number} bytes */
const formatBytes = (bytes) => {
  const mib = bytes / MEBIBYTE;

  return `${mib >= 1 ? `${Number(mib.toFixed(1))} MiB` : `${bytes} 字节`}（${bytes} 字节）`;
};

/**
 * 非正数 / 非数字 / null 都视为「这一维不设限」。
 * @param {unknown} value
 */
const normalizeLimit = (value) =>
  typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : null;

/**
 * limits 语义：
 * - 不传（undefined）：用 `NOTE_EXPORT_DEFAULT_LIMITS`（IPC 出口）；
 * - `null`：完全不设限（CLI 默认）；
 * - 对象：**逐维显式**，未给或给 null 的那一维不设限（CLI 传 --max-* 时）。
 *
 * @param {{ maxBytes?: number | null, maxMessages?: number | null } | null | undefined} limits
 * @returns {{ maxBytes: number | null, maxMessages: number | null }}
 */
export const resolveNoteExportLimits = (limits) => {
  if (limits === null) {
    return { maxBytes: null, maxMessages: null };
  }

  const source = limits ?? NOTE_EXPORT_DEFAULT_LIMITS;

  return {
    maxBytes: normalizeLimit(source.maxBytes),
    maxMessages: normalizeLimit(source.maxMessages),
  };
};

/**
 * @param {unknown} value
 * @returns {Array<any>}
 */
const toRows = (value) => (Array.isArray(value) ? value : []);

/**
 * @param {unknown} pageId
 * @returns {pageId is number}
 */
const isValidPageId = (pageId) =>
  typeof pageId === 'number' && Number.isInteger(pageId) && pageId > 0;

/** @param {string} text */
const byteLength = (text) => textEncoder.encode(text).byteLength;

/**
 * @param {{
 *   db?: { all: (sql: string, params?: unknown[]) => unknown } | null,
 *   pageId?: unknown,
 *   limits?: { maxBytes?: number | null, maxMessages?: number | null } | null,
 *   now?: (() => Date | string) | Date | string,
 *   schemaVersion?: number,
 * }} [options]
 * @returns {{
 *   ok: true,
 *   bundle: Record<string, any>,
 * } | {
 *   ok: false,
 *   errorCode: 'INVALID_PAGE_ID' | 'PAGE_NOT_FOUND' | 'EXPORT_TOO_LARGE' | 'EXPORT_FAILED',
 *   message?: string,
 * }}
 */
export const buildNoteExport = ({
  db,
  pageId,
  limits,
  now,
  schemaVersion = NOTE_EXPORT_SCHEMA_VERSION,
} = {}) => {
  if (!isValidPageId(pageId)) {
    return { ok: false, errorCode: 'INVALID_PAGE_ID' };
  }

  if (!db || typeof db.all !== 'function') {
    return { ok: false, errorCode: 'EXPORT_FAILED' };
  }

  try {
    const noteRow = toRows(db.all(NOTE_QUERY, [pageId]))[0];

    if (!noteRow || typeof noteRow !== 'object') {
      return { ok: false, errorCode: 'PAGE_NOT_FOUND' };
    }

    // companion_log 只解析一次：requestId 计划与组装共用同一份结果。
    const conversation = parseCompanionLog(noteRow.companion_log);
    const requestIds = collectRequestIdsFromMessages(conversation.messages);
    /** @type {Record<string, Array<Record<string, unknown>>>} */
    const relatedRows = {};

    for (const query of planRelatedQueries(pageId)) {
      relatedRows[query.table] = toRows(db.all(query.sql, query.params));
    }

    /** @type {Array<Record<string, unknown>>} */
    const inspections = [];

    for (const query of planInspectionQueries(requestIds)) {
      inspections.push(...toRows(db.all(query.sql, query.params)));
    }

    const bundle = assembleNoteExport({
      noteId: pageId,
      noteRow,
      inspections,
      relatedRows,
      conversation,
      requestIds,
      now,
      schemaVersion,
    });

    const { maxMessages, maxBytes } = resolveNoteExportLimits(limits);

    // 文案只陈述事实（哪一维、多少、上限多少）：核心不知道自己在哪个出口，
    // 不得出现「请用 CLI」这类自指提示；出口侧的补充提示由壳自己加。
    if (
      maxMessages !== null &&
      bundle.conversation.messages.length > maxMessages
    ) {
      return {
        ok: false,
        errorCode: 'EXPORT_TOO_LARGE',
        message: `对话消息过多：${bundle.conversation.messages.length} 条，超过上限 ${maxMessages} 条。`,
      };
    }

    if (maxBytes !== null) {
      const bytes = byteLength(JSON.stringify(bundle));

      if (bytes > maxBytes) {
        return {
          ok: false,
          errorCode: 'EXPORT_TOO_LARGE',
          message: `导出内容过大：${formatBytes(bytes)}，超过上限 ${formatBytes(maxBytes)}。`,
        };
      }
    }

    return { ok: true, bundle };
  } catch {
    return { ok: false, errorCode: 'EXPORT_FAILED' };
  }
};
