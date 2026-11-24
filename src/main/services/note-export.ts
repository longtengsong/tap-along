import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { NoteExportResult } from '../../shared/note-export.ts';
import { buildNoteExport } from '../note-export/run.mjs';

/**
 * 注入给核心的 DB 适配器契约：核心只认 `{ all(sql, params) }`，
 * 不 import `node:sqlite`、不持有连接。
 */
export interface NoteExportAdapter {
  all: (sql: string, params?: unknown[]) => unknown;
}

export interface NoteExportService {
  run: (pageId: number) => NoteExportResult;
}

/** 把 `DatabaseSync` 包成核心需要的 `{ all }`，是 main 侧唯一的胶水。 */
export const createDatabaseAllAdapter = (
  db: Pick<DatabaseSync, 'prepare'>,
): NoteExportAdapter => ({
  all: (sql, params = []) =>
    db.prepare(sql).all(...(params as SQLInputValue[])),
});

/**
 * main 进程薄壳：只提供适配器，导出逻辑全部在 `src/main/note-export/` 核心。
 * 不在这里写任何字段/关联表知识，否则会破坏核心的单点真相。
 */
export const createNoteExportService = (
  db: Pick<DatabaseSync, 'prepare'>,
): NoteExportService => {
  const adapter = createDatabaseAllAdapter(db);

  return {
    run: (pageId: number): NoteExportResult =>
      buildNoteExport({ db: adapter, pageId }) as NoteExportResult,
  };
};
