/**
 * 笔记全量导出的契约类型（纯类型，无 runtime import、无逻辑）。
 *
 * 该文件会被前端打包，也会被 main / preload / renderer 共用，故只允许
 * 类型与注释，不得出现可执行代码。
 *
 * 命名风格（刻意混合）：
 * - `note` / `inspection` / `messages` 内的键保持 DB 的 snake_case（整行透传）；
 * - 契约自身的键用 camelCase（`noteId` / `requestMessages` / `exportedAt`）。
 *
 * 消费方规则：先校验 `kind`，再读 `schemaVersion`；缺失字段一律按 `null` 处理，
 * 不得抛错；`diagnostics` 非空不等于导出失败。
 */

/** 格式判别位。 */
export type NoteExportKind = 'tap-along.note-export';

/** 透传行的通用形状：键 = DB 列名，值原样。 */
export type NoteExportRow = Record<string, unknown>;

/** `conversation.degraded` 的显式降级标记。 */
export type NoteExportDegraded = null | 'missing' | 'invalid-json';

export interface NoteExportDiagnostic {
  level: 'warn' | 'info';
  code: string;
  requestId?: string;
}

export interface NoteExportConversation {
  /** `companion_log` 解析结果原样透传；不可解析时为 []。 */
  messages: NoteExportRow[];
  degraded: NoteExportDegraded;
  /** 仅 `degraded === 'invalid-json'` 时的原文截断。 */
  rawExcerpt: string | null;
}

export interface NoteExportTurn {
  requestId: string;
  /** 与 `inspection.reply` 同源；缺失时为 null。 */
  assistantReply: string | null;
  /** `request_inspections` 整行原样透传；缺失时为 null。 */
  inspection: NoteExportRow | null;
  /** 模型实际收到的 messages 快照；缺失时 []。 */
  requestMessages: unknown[];
  diagnostics: NoteExportDiagnostic[];
}

export interface NoteExportBundle {
  kind: NoteExportKind;
  /** 只在破坏性变更时递增。 */
  schemaVersion: number;
  exportedAt: string;
  noteId: number;
  /** `pages` 整行原样透传，含未来新增列。 */
  note: NoteExportRow;
  conversation: NoteExportConversation;
  turns: NoteExportTurn[];
  /** 键 = 表名，当前含 `page_image_refs`（+ 未来注册项）。 */
  relatedTables: Record<string, NoteExportRow[]>;
  diagnostics: NoteExportDiagnostic[];
  /** 本次导出实际包含的区块目录（由组装结果派生，非抽取白名单）。 */
  sections: string[];
}

/** IPC / renderer 的请求载荷。 */
export interface NoteExportPayload {
  pageId: number;
}

/**
 * 导出失败码。`EXPORT_TOO_LARGE` 属规模防护（D6），不是数据错误；
 * 各降级情形（对话缺失/非法、检查缺失等）不进错误码，只进 `diagnostics`。
 */
export type NoteExportErrorCode =
  | 'INVALID_PAGE_ID'
  | 'PAGE_NOT_FOUND'
  | 'EXPORT_FAILED'
  | 'EXPORT_TOO_LARGE';

export type NoteExportResult =
  | {
      ok: true;
      /**
       * JSON 真源。服务层（CLI 同源）只产出它。
       */
      bundle: NoteExportBundle;
      /**
       * 由 `bundle` 纯函数派生的 Markdown 视图，只在 **IPC 出口**补齐：
       * 渲染层不得 import `src/main/`，故由 IPC 一并传回。
       * 缺失时消费方必须退化为 `JSON.stringify(bundle)`，不得静默失败。
       */
      markdown?: string;
    }
  | { ok: false; errorCode: NoteExportErrorCode; message?: string };
