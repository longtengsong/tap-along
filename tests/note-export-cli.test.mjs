import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  allocateDatabasePath,
  closeDatabase,
  openDatabase,
} from '../src/main/db/client.ts';
import { exportNote } from '../src/main/ipc/pages.ts';
import { createNoteExportService } from '../src/main/services/note-export.ts';

const cliPath = fileURLToPath(
  new URL('../tools/prompts/export-note.mjs', import.meta.url),
);

const COMPANION_LOG = JSON.stringify([
  { role: 'teacher', text: '读到什么让你停下？', requestId: 'opening' },
  { role: 'student', text: '想到工作里的会议。', requestId: 'req-1' },
  { role: 'teacher', text: '会议和注意力是什么关系？', requestId: 'req-1' },
]);

const INSPECTION_MESSAGES = JSON.stringify([
  { role: 'system', content: '你是老师。' },
  { role: 'user', content: '注意力是稀缺资源。' },
]);

const createTempDatabase = async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'tap-along-export-cli-'));
  const databasePath = allocateDatabasePath(directory);
  const db = openDatabase(databasePath);

  const pageId = Number(
    db
      .prepare(
        `INSERT INTO pages (edge_title, body, source, companion_log, teaching_round_count)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run('注意力是稀缺资源', '注意力是稀缺资源。', '课程', COMPANION_LOG, 1)
      .lastInsertRowid,
  );

  db.prepare(
    `INSERT INTO request_inspections (request_id, status, provider_id, model, messages, reply, latency_ms, prompt_version, prompt_hash, temperature, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    'req-1',
    'ok',
    'deepseek',
    'deepseek-chat',
    INSPECTION_MESSAGES,
    '会议和注意力是什么关系？',
    812,
    'v7',
    'ab12',
    0.7,
    1_732_000_000_000,
  );

  db.prepare(
    `INSERT INTO page_images (id, file_name, mime, byte_length, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run('img_ab12', 'img_ab12.webp', 'image/webp', 100, 1);
  db.prepare(
    'INSERT INTO page_image_refs (page_id, image_id) VALUES (?, ?)',
  ).run(pageId, 'img_ab12');

  closeDatabase(db);

  t.after(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  return { directory, databasePath, pageId };
};

/**
 * NODE_NO_WARNINGS 只关掉 Node 自身对 node:sqlite 的 ExperimentalWarning，
 * 这样 stderr 才能严格断言「成功时无输出」。
 */
const runCli = (args) =>
  spawnSync(process.execPath, [cliPath, ...args], {
    encoding: 'utf8',
    // 超限用例会输出 >2 MiB 的 JSON，默认 1 MiB maxBuffer 会 ENOBUFS。
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, NODE_NO_WARNINGS: '1' },
  });

test('CLI 应以 JSON 输出可解析的 bundle', async (t) => {
  const { databasePath, pageId } = await createTempDatabase(t);
  const { status, stdout, stderr } = runCli([
    '--page',
    String(pageId),
    '--db',
    databasePath,
    '--format',
    'json',
  ]);

  assert.equal(status, 0, stderr);
  assert.equal(stderr, '', '成功时 stderr 应为空');

  const bundle = JSON.parse(stdout);

  assert.equal(bundle.kind, 'tap-along.note-export');
  assert.equal(bundle.schemaVersion, 1);
  assert.equal(bundle.noteId, pageId);
  assert.equal(bundle.note.body, '注意力是稀缺资源。');
  assert.equal(bundle.conversation.messages.length, 3);
  assert.equal(bundle.conversation.degraded, null);
  assert.equal(bundle.turns.length, 1);
  assert.equal(bundle.turns[0].requestId, 'req-1');
  assert.equal(bundle.turns[0].inspection.request_id, 'req-1');
  assert.deepEqual(
    bundle.turns[0].requestMessages,
    JSON.parse(INSPECTION_MESSAGES),
  );
  assert.deepEqual(bundle.relatedTables, {
    page_image_refs: [{ page_id: pageId, image_id: 'img_ab12' }],
  });
  assert.deepEqual(bundle.diagnostics, []);
  assert.deepEqual(bundle.sections, [
    'note',
    'conversation',
    'turns',
    'relatedTables',
    'diagnostics',
  ]);
  assert.ok(!stdout.includes(databasePath), '不得输出数据库绝对路径');
});

test('CLI 应支持 Markdown 输出', async (t) => {
  const { databasePath, pageId } = await createTempDatabase(t);
  const { status, stdout, stderr } = runCli([
    '--page',
    String(pageId),
    '--db',
    databasePath,
    '--format',
    'md',
  ]);

  assert.equal(status, 0, stderr);
  assert.match(stdout, /^# 注意力是稀缺资源/);
  assert.match(stdout, /## 对话（3 条消息）/);
  assert.match(stdout, /### 轮次 1：req-1/);
  assert.match(stdout, /## 关联表/);
  assert.doesNotThrow(() => Buffer.from(stdout, 'utf8'));
});

test('CLI 的 --select 应只输出选中字段（始终保留 kind/schemaVersion）', async (t) => {
  const { databasePath, pageId } = await createTempDatabase(t);
  const { status, stdout, stderr } = runCli([
    '--page',
    String(pageId),
    '--db',
    databasePath,
    '--select',
    'meta,note',
  ]);

  assert.equal(status, 0, stderr);

  const bundle = JSON.parse(stdout);

  assert.deepEqual(Object.keys(bundle).sort(), [
    'exportedAt',
    'kind',
    'note',
    'noteId',
    'omitted',
    'schemaVersion',
    'sections',
  ]);
  assert.equal(bundle.note.id, pageId);
  // M3：投影结果固定说明「含哪些 / 省略了哪些」，降级信号不会无声消失。
  assert.deepEqual(bundle.sections, ['note']);
  assert.deepEqual(bundle.omitted, [
    'conversation',
    'turns',
    'relatedTables',
    'diagnostics',
  ]);
});

test('CLI 在笔记不存在时应以非 0 退出并在 stderr 说明', async (t) => {
  const { databasePath } = await createTempDatabase(t);
  const { status, stdout, stderr } = runCli([
    '--page',
    '99999',
    '--db',
    databasePath,
  ]);

  assert.notEqual(status, 0);
  assert.equal(status, 3);
  assert.equal(stdout, '', '失败时 stdout 不应有 JSON');
  assert.match(stderr, /找不到笔记：99999/);
});

test('CLI 参数非法时退出码应为 2', async (t) => {
  const { databasePath } = await createTempDatabase(t);
  const cases = [
    [],
    ['--page', '0', '--db', databasePath],
    ['--page', '-1', '--db', databasePath],
    ['--page', 'abc', '--db', databasePath],
    ['--page', '1', '--db', databasePath, '--format', 'yaml'],
    ['--page', '1', '--db', databasePath, '--select', 'nope'],
    ['--page', '1', '--db', databasePath, '--format', 'md', '--select', 'note'],
    ['--page', '1', '--db', databasePath, '--max-bytes', '0'],
    ['--page', '1', '--db', databasePath, '--max-bytes', 'abc'],
    ['--page', '1', '--db', databasePath, '--max-messages', '-1'],
    ['--page', '1', '--db', databasePath, '--out'],
    ['--page', '1', '--db', databasePath, '--unknown'],
  ];

  for (const args of cases) {
    const { status, stdout } = runCli(args);

    assert.equal(status, 2, `参数 ${JSON.stringify(args)} 应退出 2`);
    assert.equal(stdout, '');
  }

  const missing = runCli(['--page', '1', '--db', '/nonexistent/tap-along.db']);

  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /找不到数据库文件/);
});

test('CLI --help 应输出用法且退出 0', () => {
  const { status, stdout } = runCli(['--help']);

  assert.equal(status, 0);
  assert.match(stdout, /--page <id>/);
  assert.match(stdout, /--select/);
  assert.match(stdout, /--out/);
  assert.match(stdout, /--max-bytes/);
});

test('M3：--select 省略非空 diagnostics 时应固定带 omitted 并向 stderr 警告', async (t) => {
  const { directory, databasePath } = await createTempDatabase(t);
  const db = openDatabase(databasePath);

  // 再造一条没有 requestId 的消息 → 全量导出必有 MISSING_REQUEST_ID 诊断。
  const pageId = Number(
    db
      .prepare(
        `INSERT INTO pages (edge_title, body, source, companion_log, teaching_round_count)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        '诊断用例',
        '正文',
        '课程',
        JSON.stringify([
          { role: 'teacher', text: '开场', requestId: 'opening' },
          { role: 'student', text: '没有 requestId 的消息' },
        ]),
        0,
      ).lastInsertRowid,
  );

  closeDatabase(db);

  const { status, stdout, stderr } = runCli([
    '--page',
    String(pageId),
    '--db',
    databasePath,
    '--select',
    'note',
  ]);

  assert.equal(status, 0, stderr);

  const bundle = JSON.parse(stdout);

  assert.deepEqual(bundle.omitted, [
    'conversation',
    'turns',
    'relatedTables',
    'diagnostics',
  ]);
  assert.ok(!('diagnostics' in bundle), '选中之外不应出现 diagnostics 字段');
  assert.match(stderr, /省略了 diagnostics/);
  assert.match(stderr, /MISSING_REQUEST_ID/);
  assert.ok(
    !stdout.includes('MISSING_REQUEST_ID'),
    '警告不得污染 stdout 的 JSON',
  );

  // 选中 diagnostics 时不应有警告。
  const full = runCli([
    '--page',
    String(pageId),
    '--db',
    databasePath,
    '--select',
    'note,diagnostics',
  ]);

  assert.equal(full.status, 0, full.stderr);
  assert.equal(full.stderr, '');
  assert.equal(JSON.parse(full.stdout).omitted.length, 3);
  assert.equal(
    JSON.parse(full.stdout).diagnostics[0].code,
    'MISSING_REQUEST_ID',
  );

  await rm(directory, { recursive: true, force: true });
});

test('H1：同一份超 2 MiB 的库，IPC 失败而 CLI 成功导出（判定标准）', async (t) => {
  const directory = await mkdtemp(
    path.join(tmpdir(), 'tap-along-export-cli-large-'),
  );
  const databasePath = allocateDatabasePath(directory);
  const db = openDatabase(databasePath);

  t.after(async () => {
    closeDatabase(db);
    await rm(directory, { recursive: true, force: true });
  });

  const hugeBody = 'x'.repeat(2.2 * 1024 * 1024);
  const pageId = Number(
    db
      .prepare(
        `INSERT INTO pages (edge_title, body, source, companion_log, teaching_round_count)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run('超限笔记', hugeBody, '课程', COMPANION_LOG, 1).lastInsertRowid,
  );

  // IPC 出口：默认 2 MiB 上限 → 明确失败，且提示可改用命令行。
  const ipcResult = exportNote(createNoteExportService(db), { pageId });

  assert.equal(ipcResult.ok, false);
  assert.equal(ipcResult.errorCode, 'EXPORT_TOO_LARGE');
  assert.match(ipcResult.message, /本窗口无法复制/);
  assert.match(ipcResult.message, /可用命令行导出/);

  // CLI 出口：默认不设限 → 同一份库必须导出成功。
  const { status, stdout, stderr } = runCli([
    '--page',
    String(pageId),
    '--db',
    databasePath,
    '--format',
    'json',
  ]);

  assert.equal(status, 0, stderr);

  const bundle = JSON.parse(stdout);

  assert.equal(bundle.noteId, pageId);
  assert.equal(
    bundle.note.body.length,
    hugeBody.length,
    'CLI 应完整导出超限笔记',
  );

  // 用户显式收紧时 CLI 才失败，且文案不自指 CLI。
  const tightened = runCli([
    '--page',
    String(pageId),
    '--db',
    databasePath,
    '--max-bytes',
    '1024',
  ]);

  assert.notEqual(tightened.status, 0);
  assert.match(tightened.stderr, /超过上限/);
  assert.doesNotMatch(tightened.stderr, /请用 CLI|请改用命令行/);
});

test('M5：--out 写文件后 stdout 只打一行摘要', async (t) => {
  const { directory, databasePath, pageId } = await createTempDatabase(t);
  const outPath = path.join(directory, 'note-export.json');
  const { status, stdout, stderr } = runCli([
    '--page',
    String(pageId),
    '--db',
    databasePath,
    '--out',
    outPath,
  ]);

  assert.equal(status, 0, stderr);

  const summaryLines = stdout.trimEnd().split('\n');

  assert.equal(summaryLines.length, 1, 'stdout 只应有一行摘要');
  assert.match(summaryLines[0], /已导出笔记/);
  assert.match(summaryLines[0], /已导出笔记 \d+ 到 /);

  const written = await readFile(outPath, 'utf8');
  const bundle = JSON.parse(written);

  assert.equal(bundle.kind, 'tap-along.note-export');
  assert.equal(bundle.noteId, pageId);
  assert.ok(!stdout.includes('"kind"'), '摘要不得包含整包 JSON');

  const mdPath = path.join(directory, 'note-export.md');
  const mdRun = runCli([
    '--page',
    String(pageId),
    '--db',
    databasePath,
    '--format',
    'md',
    '--out',
    mdPath,
  ]);

  assert.equal(mdRun.status, 0, mdRun.stderr);
  assert.match(await readFile(mdPath, 'utf8'), /^# 注意力是稀缺资源/);
});

test('CLI 与核心共用同一份导出逻辑（无镜像实现）', async () => {
  const source = await readFile(cliPath, 'utf8');

  assert.match(source, /from '\.\.\/\.\.\/src\/main\/note-export\/run\.mjs'/);
  assert.match(
    source,
    /from '\.\.\/\.\.\/src\/main\/note-export\/render-markdown\.mjs'/,
  );
  assert.doesNotMatch(source, /SELECT \*/);
  assert.doesNotMatch(source, /companion_log/);
});
