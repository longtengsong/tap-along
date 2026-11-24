#!/usr/bin/env node
/**
 * 按笔记 ID 导出的 CLI 出口（T2）。
 *
 * 与 IPC 出口共用 `src/main/note-export/` 核心：本文件只做参数解析、DB 适配器、
 * 格式化与退出码映射，不含任何「导出哪些字段」的知识。
 *
 * 约定：成功只写 stdout；出错只写 stderr，并以非 0 退出码结束
 * （2 = 参数非法 / 3 = 笔记不存在 / 1 = 其他）。
 */
import { existsSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { buildNoteExport } from '../../src/main/note-export/run.mjs';
import { renderNoteExportMarkdown } from '../../src/main/note-export/render-markdown.mjs';
import { ExportError, resolveDefaultDatabasePath } from './turn-export.mjs';

const HELP = `用法：
  node tools/prompts/export-note.mjs --page <id> [选项]

按笔记 ID 导出该笔记的全量信息（笔记整行 + 全部对话消息 + 每轮模型实际收到的
messages 快照 + 请求检查行 + 图片引用行）。默认以 JSON 输出到 stdout，只读数据库。

选项：
  --page <id>         必填，笔记 ID（pages.id，正整数）
  --format <fmt>      输出格式：json（默认）或 md
  --db <path>         指定数据库文件；不传时按平台查找默认路径
  --out <path>        写文件而不是 stdout（stdout 只打一行摘要）
  --select <list>     逗号分隔的字段列表，只输出需要的部分以节省 token：
                      meta, note, conversation, turns, relatedTables, diagnostics
                      总含 kind/schemaVersion，并固定带 sections/omitted 说明省略了什么
  --max-bytes <n>     可选：本次导出的字节上限（默认不设限）
  --max-messages <n>  可选：对话消息条数上限（默认不设限）
  --help              显示本帮助

规模上限默认由调用方（本 CLI）不设限：超限笔记必须能从命令行完整导出。
需要收紧时显式传 --max-bytes / --max-messages。

退出码：
  0 成功 / 2 参数非法 / 3 笔记不存在 / 1 其他错误

示例：
  node tools/prompts/export-note.mjs --page 42
  node tools/prompts/export-note.mjs --page 42 --format md
  node tools/prompts/export-note.mjs --page 42 --select note,turns
`;

const FORMATS = new Set(['json', 'md']);
const SELECTABLE_SECTIONS = new Set([
  'meta',
  'note',
  'conversation',
  'turns',
  'relatedTables',
  'diagnostics',
]);

const requireValue = (argv, index, flag) => {
  const value = argv[index + 1];

  if (typeof value !== 'string' || value.startsWith('--')) {
    throw new ExportError(`${flag} 缺少参数值。`);
  }

  return value;
};

const parsePositiveInteger = (value, flag) => {
  if (!/^[0-9]+$/.test(value)) {
    throw new ExportError(`${flag} 必须是正整数。`);
  }

  const parsed = Number(value);

  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new ExportError(`${flag} 必须是正整数。`);
  }

  return parsed;
};

const parsePageId = (value) => {
  if (!/^[0-9]+$/.test(value)) {
    throw new ExportError('--page 必须是正整数。');
  }

  const pageId = Number(value);

  if (!Number.isSafeInteger(pageId) || pageId <= 0) {
    throw new ExportError('--page 必须是正整数。');
  }

  return pageId;
};

const parseSelect = (value) => {
  const sections = value
    .split(',')
    .map((section) => section.trim())
    .filter(Boolean);

  if (sections.length === 0) {
    throw new ExportError('--select 至少需要一个字段名。');
  }

  const result = [];

  for (const section of sections) {
    if (!SELECTABLE_SECTIONS.has(section)) {
      throw new ExportError(
        `--select 不支持字段 ${section}，可选：${[...SELECTABLE_SECTIONS].join(', ')}`,
      );
    }

    if (!result.includes(section)) {
      result.push(section);
    }
  }

  return result;
};

export const parseNoteExportArgs = (argv = []) => {
  const options = { format: 'json', help: false };

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];

    if (argument === '--help' || argument === '-h') {
      options.help = true;
      continue;
    }

    if (argument === '--page') {
      options.pageId = parsePageId(requireValue(argv, index, '--page'));
      index += 1;
      continue;
    }

    if (argument === '--db') {
      options.dbPath = requireValue(argv, index, '--db');
      index += 1;
      continue;
    }

    if (argument === '--out') {
      options.outPath = requireValue(argv, index, '--out');
      index += 1;
      continue;
    }

    if (argument === '--max-bytes') {
      options.maxBytes = parsePositiveInteger(
        requireValue(argv, index, '--max-bytes'),
        '--max-bytes',
      );
      index += 1;
      continue;
    }

    if (argument === '--max-messages') {
      options.maxMessages = parsePositiveInteger(
        requireValue(argv, index, '--max-messages'),
        '--max-messages',
      );
      index += 1;
      continue;
    }

    if (argument === '--format') {
      const format = requireValue(argv, index, '--format');

      if (!FORMATS.has(format)) {
        throw new ExportError(`--format 只能是 json 或 md：${format}`);
      }

      options.format = format;
      index += 1;
      continue;
    }

    if (argument === '--select') {
      options.select = parseSelect(requireValue(argv, index, '--select'));
      index += 1;
      continue;
    }

    throw new ExportError(`未知参数：${argument}`);
  }

  if (!options.help && options.pageId === undefined) {
    throw new ExportError('缺少必填参数 --page。');
  }

  if (options.format === 'md' && options.select) {
    throw new ExportError('--select 只适用于 --format json。');
  }

  return options;
};

/**
 * CLI 默认不设限（超限笔记必须能从命令行导出）；只有显式传了 --max-* 才收紧。
 * 只收紧一维时，另一维保持不设限。
 *
 * @param {{ maxBytes?: number, maxMessages?: number }} options
 * @returns {{ maxBytes?: number | null, maxMessages?: number | null } | null}
 */
export const resolveCliLimits = (options) =>
  options.maxBytes === undefined && options.maxMessages === undefined
    ? null
    : {
        maxBytes: options.maxBytes ?? null,
        maxMessages: options.maxMessages ?? null,
      };

/** 把 DatabaseSync 包成核心需要的 `{ all(sql, params) }`。 */
export const createDatabaseAdapter = (db) => ({
  all: (sql, params = []) => db.prepare(sql).all(...params),
});

/**
 * 按字段列表裁剪 bundle。
 *
 * - `kind` 与 `schemaVersion` 始终保留（消费方契约要求先校验它们）；
 * - 固定带 `sections`（本次实际含哪些段）与 `omitted`（被省略的段名），
 *   否则 `--select note` 会让 diagnostics 这类降级信号无声消失（M3）。
 */
export const projectBundle = (bundle, sections) => {
  if (!sections) {
    return bundle;
  }

  const available = Array.isArray(bundle.sections) ? bundle.sections : [];
  const projected = {
    kind: bundle.kind,
    schemaVersion: bundle.schemaVersion,
  };

  for (const section of sections) {
    if (section === 'meta') {
      projected.exportedAt = bundle.exportedAt;
      projected.noteId = bundle.noteId;
      continue;
    }

    projected[section] = bundle[section];
  }

  projected.sections = available.filter((section) =>
    sections.includes(section),
  );
  projected.omitted = available.filter(
    (section) => !sections.includes(section),
  );

  return projected;
};

const openReadOnlyDatabase = (dbPath) => {
  if (!existsSync(dbPath)) {
    throw new Error(`找不到数据库文件：${dbPath}`);
  }

  try {
    return new DatabaseSync(dbPath, { readOnly: true });
  } catch (error) {
    throw new Error(
      `无法以只读方式打开数据库：${error instanceof Error ? error.message : String(error)}`,
    );
  }
};

const formatOutput = (bundle, format) =>
  format === 'md'
    ? `${renderNoteExportMarkdown(bundle).replace(/\n*$/, '')}\n`
    : `${JSON.stringify(bundle, null, 2)}\n`;

/** 省略了非空 diagnostics 时，往 stderr 留一行警告（不污染 stdout 的 JSON）。 */
const warnOmittedDiagnostics = (bundle, options) => {
  if (
    !options.select ||
    options.select.includes('diagnostics') ||
    !Array.isArray(bundle.diagnostics) ||
    bundle.diagnostics.length === 0
  ) {
    return;
  }

  const codes = [
    ...new Set(bundle.diagnostics.map((diagnostic) => diagnostic?.code ?? '?')),
  ];

  console.error(
    `警告：--select 省略了 diagnostics，全量导出含 ${bundle.diagnostics.length} 条诊断（${codes.join(', ')}）。`,
  );
};

/** `--out` 由 CLI 壳执行（核心保持不落盘）。 */
const writeOutputFile = (outPath, text) => {
  try {
    writeFileSync(outPath, text, 'utf8');
  } catch (error) {
    throw new Error(
      `无法写入文件：${outPath}（${error instanceof Error ? error.message : String(error)}）`,
    );
  }
};

const main = () => {
  const options = parseNoteExportArgs(process.argv.slice(2));

  if (options.help) {
    process.stdout.write(HELP);
    return 0;
  }

  const dbPath = options.dbPath ?? resolveDefaultDatabasePath();
  const db = openReadOnlyDatabase(dbPath);

  try {
    const result = buildNoteExport({
      db: createDatabaseAdapter(db),
      pageId: options.pageId,
      limits: resolveCliLimits(options),
    });

    if (!result.ok) {
      if (result.errorCode === 'PAGE_NOT_FOUND') {
        console.error(`找不到笔记：${options.pageId}`);
        return 3;
      }

      if (result.errorCode === 'INVALID_PAGE_ID') {
        console.error('--page 必须是正整数。');
        return 2;
      }

      console.error(
        result.message ??
          `导出失败（${result.errorCode}），可以用 --page 检查笔记 ID。`,
      );
      return 1;
    }

    warnOmittedDiagnostics(result.bundle, options);

    const bundle = projectBundle(result.bundle, options.select);
    const output = formatOutput(bundle, options.format);

    if (options.outPath) {
      writeOutputFile(options.outPath, output);
      process.stdout.write(
        `已导出笔记 ${options.pageId} 到 ${options.outPath}（${options.format}，${Buffer.byteLength(output)} 字节）\n`,
      );
      return 0;
    }

    process.stdout.write(output);

    return 0;
  } finally {
    db.close();
  }
};

try {
  process.exitCode = main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = error instanceof ExportError ? 2 : 1;
}
