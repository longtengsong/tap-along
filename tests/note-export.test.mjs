import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PAGE_CHANNELS, TITLE_CHANNELS } from '../src/shared/pages.ts';
import {
  allocateDatabasePath,
  closeDatabase,
  openDatabase,
} from '../src/main/db/client.ts';
import { exportNote, registerPageHandlers } from '../src/main/ipc/pages.ts';
import {
  createDatabaseAllAdapter,
  createNoteExportService,
} from '../src/main/services/note-export.ts';
import {
  NOTE_EXPORT_DEFAULT_LIMITS,
  buildNoteExport,
} from '../src/main/note-export/run.mjs';
import { assembleNoteExport } from '../src/main/note-export/assemble.mjs';
import {
  listNoteExportSections,
  renderNoteExportMarkdown,
  sectionHeading,
} from '../src/main/note-export/render-markdown.mjs';
import {
  NOTE_EXPORT_SCHEMA_VERSION,
  planInspectionQueries,
  planRelatedQueries,
} from '../src/main/note-export/related-tables.mjs';

const FIXED_TIME = new Date('2026-11-20T09:30:00.000Z');

/**
 * 只注入假适配器（允许）：被测逻辑是纯组装，不走真实 DB 也能断言契约。
 */
const createRowsAdapter = (rowsByTable) => {
  const queries = [];

  return {
    queries,
    all(sql, params = []) {
      queries.push({ sql, params });

      const match = /FROM\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/.exec(sql);

      return match ? (rowsByTable[match[1]] ?? []) : [];
    },
  };
};

const pageRow = (companionLog) => ({
  id: 42,
  parent_page_id: 7,
  edge_title: '注意力是稀缺资源',
  body: '注意力是稀缺资源。',
  body_doc: null,
  source: '课程',
  parse_status: 'done',
  companion_log: companionLog,
  guidance: null,
  page_status: 'reading',
  teaching_round_count: 1,
  created_at: '2026-11-20 09:00:00',
  updated_at: '2026-11-20 09:05:00',
});

const conversationLog = () =>
  JSON.stringify([
    { role: 'teacher', text: '读到什么让你停下？', requestId: 'opening' },
    { role: 'student', text: '想到工作里的会议。', requestId: 'req-1' },
    { role: 'teacher', text: '会议和注意力是什么关系？', requestId: 'req-1' },
    { role: 'student', text: '没有 requestId 的一条。' },
    { role: 'student', text: '第二轮。', requestId: 'req-2' },
  ]);

const inspectionRow = () => ({
  request_id: 'req-1',
  status: 'ok',
  provider_id: 'deepseek',
  model: 'deepseek-chat',
  messages: JSON.stringify([
    { role: 'system', content: '你是老师。' },
    { role: 'user', content: '注意力是稀缺资源。' },
  ]),
  error_code: null,
  reply: '会议和注意力是什么关系？',
  latency_ms: 812,
  prompt_version: 'v7',
  prompt_hash: 'ab12',
  temperature: 0.7,
  created_at: 1_732_000_000_000,
});

const imageRefRow = () => ({ page_id: 42, image_id: 'img_ab12' });

const buildWith = (overrides = {}) => {
  const db = createRowsAdapter({
    pages: [pageRow(conversationLog())],
    request_inspections: [inspectionRow()],
    page_image_refs: [imageRefRow()],
    ...overrides,
  });

  return { db, result: buildNoteExport({ db, pageId: 42, now: FIXED_TIME }) };
};

test('导出核心应返回契约要求的全部字段', () => {
  const { db, result } = buildWith();

  assert.equal(result.ok, true, '已知笔记应导出成功');

  const { bundle } = result;

  assert.equal(bundle.kind, 'tap-along.note-export');
  assert.equal(bundle.schemaVersion, NOTE_EXPORT_SCHEMA_VERSION);
  assert.equal(bundle.schemaVersion, 1);
  assert.equal(bundle.exportedAt, FIXED_TIME.toISOString());
  assert.equal(bundle.noteId, 42);
  assert.deepEqual(bundle.note, pageRow(conversationLog()));
  assert.deepEqual(bundle.conversation.messages, JSON.parse(conversationLog()));
  assert.equal(bundle.conversation.degraded, null);
  assert.equal(bundle.conversation.rawExcerpt, null);
  assert.deepEqual(bundle.relatedTables, { page_image_refs: [imageRefRow()] });
  assert.deepEqual(bundle.sections, [
    'note',
    'conversation',
    'turns',
    'relatedTables',
    'diagnostics',
  ]);

  // 只查 3 类 SELECT，且全部是 SELECT *（无字段清单）
  assert.equal(db.queries.length, 3);
  for (const query of db.queries) {
    assert.match(query.sql, /^SELECT \* FROM /);
  }
  assert.deepEqual(
    db.queries.map((query) => query.sql).sort(),
    [
      'SELECT * FROM "page_image_refs" WHERE "page_id" IN (?) ORDER BY "page_id", "image_id"',
      'SELECT * FROM "request_inspections" WHERE "request_id" IN (?, ?) ORDER BY "created_at", "request_id"',
      'SELECT * FROM pages WHERE id = ?',
    ].sort(),
  );
});

test('轮次应按消息出现顺序组装，缺失检查记录要显式降级', () => {
  const { db, result } = buildWith();

  assert.deepEqual(
    result.bundle.turns.map((turn) => turn.requestId),
    ['req-1', 'req-2'],
    '同一 requestId 的多条消息只算一轮，顺序按首次出现',
  );

  const [first, second] = result.bundle.turns;

  assert.equal(first.assistantReply, '会议和注意力是什么关系？');
  assert.deepEqual(first.inspection, inspectionRow());
  assert.deepEqual(first.requestMessages, JSON.parse(inspectionRow().messages));
  assert.deepEqual(first.diagnostics, []);

  assert.equal(second.assistantReply, null);
  assert.equal(second.inspection, null);
  assert.deepEqual(second.requestMessages, []);
  assert.deepEqual(second.diagnostics, [
    { level: 'warn', code: 'MISSING_INSPECTION', requestId: 'req-2' },
  ]);

  assert.deepEqual(
    result.bundle.diagnostics,
    [
      { level: 'warn', code: 'MISSING_REQUEST_ID' },
      // M1：turn 级诊断聚合进顶层，消费方只读 bundle.diagnostics 也不会误判为干净。
      { level: 'warn', code: 'MISSING_INSPECTION', requestId: 'req-2' },
    ],
    '无 requestId 的消息只进对话并记诊断；缺失检查同时进顶层；opening 不记诊断',
  );

  assert.ok(
    db.queries.some((query) => query.sql.includes('request_inspections')),
    '应按 requestId 反查检查表',
  );
});

test('M1：turn 级诊断应聚合进顶层 diagnostics，Markdown 诊断段输出计数与码', () => {
  const { result } = buildWith();

  assert.ok(
    result.bundle.diagnostics.some(
      (diagnostic) =>
        diagnostic.code === 'MISSING_INSPECTION' &&
        diagnostic.requestId === 'req-2',
    ),
    '顶层 diagnostics 必须含 turn 级 MISSING_INSPECTION',
  );
  assert.deepEqual(
    result.bundle.turns[1].diagnostics,
    [{ level: 'warn', code: 'MISSING_INSPECTION', requestId: 'req-2' }],
    'turn 级诊断保留原样，不因聚合而被搬走',
  );

  const markdown = renderNoteExportMarkdown(result.bundle);

  assert.ok(markdown.includes(sectionHeading('诊断')), '应含诊断分节');
  assert.match(markdown, /- 共 2 条/, '诊断分节应输出计数');
  assert.match(markdown, /MISSING_INSPECTION（req-2）/, '诊断分节应输出码');
});

test('inspection.messages 非法时应降级为空数组并记诊断', () => {
  const db = createRowsAdapter({
    pages: [pageRow(conversationLog())],
    request_inspections: [{ ...inspectionRow(), messages: 'not-json' }],
    page_image_refs: [],
  });
  const result = buildNoteExport({ db, pageId: 42, now: FIXED_TIME });

  assert.equal(result.ok, true);
  assert.deepEqual(result.bundle.turns[0].requestMessages, []);
  assert.deepEqual(result.bundle.turns[0].diagnostics, [
    { level: 'warn', code: 'INVALID_REQUEST_MESSAGES', requestId: 'req-1' },
  ]);
  assert.ok(
    result.bundle.diagnostics.some(
      (diagnostic) => diagnostic.code === 'INVALID_REQUEST_MESSAGES',
    ),
    'turn 级 INVALID_REQUEST_MESSAGES 也必须进顶层',
  );
});

test('companion_log 缺失或非法 JSON 时应标记 degraded', () => {
  const cases = [
    { log: null, degraded: 'missing', excerpt: null },
    { log: '', degraded: 'missing', excerpt: null },
    { log: 'not-json', degraded: 'invalid-json', excerpt: 'not-json' },
    { log: '{"a":1}', degraded: 'invalid-json', excerpt: '{"a":1}' },
    { log: 42, degraded: 'invalid-json', excerpt: '42' },
  ];

  for (const item of cases) {
    const db = createRowsAdapter({
      pages: [pageRow(item.log)],
      request_inspections: [],
      page_image_refs: [],
    });
    const result = buildNoteExport({ db, pageId: 42, now: FIXED_TIME });

    assert.equal(result.ok, true, `${String(item.log)} 不应导致失败`);
    assert.deepEqual(result.bundle.conversation.messages, []);
    assert.equal(result.bundle.conversation.degraded, item.degraded);
    assert.equal(result.bundle.conversation.rawExcerpt, item.excerpt);
    assert.deepEqual(result.bundle.turns, []);
  }
});

test('非法 JSON 的原文摘录应截断到 2 KiB', () => {
  const raw = 'x'.repeat(3000);
  const db = createRowsAdapter({
    pages: [pageRow(raw)],
    request_inspections: [],
    page_image_refs: [],
  });
  const result = buildNoteExport({ db, pageId: 42, now: FIXED_TIME });

  assert.equal(result.bundle.conversation.degraded, 'invalid-json');
  assert.equal(Buffer.byteLength(result.bundle.conversation.rawExcerpt), 2048);
});

test('非法 pageId 应直接拒绝且不触达数据库', () => {
  for (const pageId of [0, -1, 1.5, '3', null, undefined, Number.NaN]) {
    const db = {
      all() {
        throw new Error('不应查询数据库');
      },
    };

    assert.deepEqual(buildNoteExport({ db, pageId }), {
      ok: false,
      errorCode: 'INVALID_PAGE_ID',
    });
  }
});

test('笔记不存在时应返回 PAGE_NOT_FOUND', () => {
  const db = createRowsAdapter({ pages: [] });

  assert.deepEqual(buildNoteExport({ db, pageId: 99, now: FIXED_TIME }), {
    ok: false,
    errorCode: 'PAGE_NOT_FOUND',
  });
});

test('适配器异常或缺失时应返回 EXPORT_FAILED 而不是抛出', () => {
  assert.deepEqual(
    buildNoteExport({
      db: {
        all() {
          throw new Error('磁盘炸了');
        },
      },
      pageId: 42,
    }),
    { ok: false, errorCode: 'EXPORT_FAILED' },
  );

  assert.deepEqual(buildNoteExport({ db: undefined, pageId: 42 }), {
    ok: false,
    errorCode: 'EXPORT_FAILED',
  });
});

test('超过默认 5000 条消息或 2 MiB 时应返回 EXPORT_TOO_LARGE（IPC 默认）', () => {
  const manyMessages = JSON.stringify(
    Array.from({ length: 5001 }, (_, index) => ({
      role: 'student',
      text: '消息',
      requestId: `r-${index}`,
    })),
  );
  const tooMany = buildNoteExport({
    db: createRowsAdapter({
      pages: [pageRow(manyMessages)],
      request_inspections: [],
      page_image_refs: [],
    }),
    pageId: 42,
    now: FIXED_TIME,
  });

  assert.equal(tooMany.ok, false);
  assert.equal(tooMany.errorCode, 'EXPORT_TOO_LARGE');
  assert.match(tooMany.message, /5000/);
  assert.doesNotMatch(
    tooMany.message,
    /CLI|命令行/,
    '核心不知道自己在哪个出口，不得写「请用 CLI」这类自指提示',
  );

  const hugeMessage = JSON.stringify([
    { role: 'student', text: 'x'.repeat(2.2 * 1024 * 1024), requestId: 'r-1' },
  ]);
  const bigDb = {
    pages: [pageRow(hugeMessage)],
    request_inspections: [],
    page_image_refs: [],
  };
  const tooLarge = buildNoteExport({
    db: createRowsAdapter(bigDb),
    pageId: 42,
    now: FIXED_TIME,
  });

  assert.equal(tooLarge.ok, false);
  assert.equal(tooLarge.errorCode, 'EXPORT_TOO_LARGE');
  assert.match(tooLarge.message, /MiB/);
  assert.doesNotMatch(tooLarge.message, /CLI|命令行/);

  // H1：上限由壳注入。CLI 传 null（不设限）时同一份数据必须能导出成功。
  const unlimited = buildNoteExport({
    db: createRowsAdapter(bigDb),
    pageId: 42,
    now: FIXED_TIME,
    limits: null,
  });

  assert.equal(unlimited.ok, true, 'limits:null 表示不设限');
  assert.equal(unlimited.bundle.noteId, 42);

  // 只收紧一维：未给的另一维不设限。
  const tightened = buildNoteExport({
    db: createRowsAdapter(bigDb),
    pageId: 42,
    now: FIXED_TIME,
    limits: { maxBytes: 1024, maxMessages: null },
  });

  assert.equal(tightened.ok, false);
  assert.equal(tightened.errorCode, 'EXPORT_TOO_LARGE');
  assert.match(tightened.message, /1024/);

  assert.equal(NOTE_EXPORT_DEFAULT_LIMITS.maxBytes, 2 * 1024 * 1024);
  assert.equal(NOTE_EXPORT_DEFAULT_LIMITS.maxMessages, 5000);
});

test('LOW：同一 requestId 的重复 inspection 行不得静默丢弃，至少记诊断', () => {
  const db = createRowsAdapter({
    pages: [pageRow(conversationLog())],
    request_inspections: [
      { ...inspectionRow(), status: 'ok' },
      { ...inspectionRow(), status: 'retry' },
    ],
    page_image_refs: [],
  });
  const result = buildNoteExport({ db, pageId: 42, now: FIXED_TIME });

  assert.equal(result.ok, true);
  assert.ok(
    result.bundle.diagnostics.some(
      (diagnostic) =>
        diagnostic.code === 'DUPLICATE_INSPECTION_ROWS' &&
        diagnostic.requestId === 'req-1',
    ),
    '重号行被丢弃时必须有诊断，不得静默',
  );
});

test('关联查询计划应按注册点生成并分块', () => {
  assert.deepEqual(planRelatedQueries(42), [
    {
      table: 'page_image_refs',
      target: 'relatedTables',
      sql: 'SELECT * FROM "page_image_refs" WHERE "page_id" IN (?) ORDER BY "page_id", "image_id"',
      params: [42],
    },
  ]);

  const requestIds = Array.from({ length: 1200 }, (_, index) => `r-${index}`);
  const queries = planInspectionQueries([...requestIds, ...requestIds]);

  assert.equal(queries.length, 3, '500/块，去重后 1200 条 → 3 块');
  assert.deepEqual(
    queries.map((query) => query.params.length),
    [500, 500, 200],
  );
  assert.equal(queries[0].params[0], 'r-0');
});

test('Markdown 视图应包含核心章节且不超过 h4', () => {
  const { result } = buildWith();
  const markdown = renderNoteExportMarkdown(result.bundle);

  assert.match(markdown, /^# 注意力是稀缺资源/m);
  assert.match(markdown, /## 笔记/);
  assert.match(markdown, /## 对话（5 条消息）/);
  assert.match(markdown, /## 轮次（2 轮）/);
  assert.match(markdown, /### 轮次 1：req-1/);
  assert.match(markdown, /#### 模型实际收到的消息/);
  assert.match(markdown, /## 关联表/);
  assert.match(markdown, /### page_image_refs（1 行）/);
  assert.match(markdown, /## 诊断/);
  assert.doesNotMatch(markdown, /^#####/m, '标题不超过 h4');
  assert.doesNotMatch(
    markdown,
    /<(div|span|table|script)\b/i,
    '除表格换行 <br> 外不输出 HTML 标签',
  );
  assert.ok(
    markdown.includes(sectionHeading('诊断')),
    '本工具分节标题应带 · 本次导出 标记',
  );
});

// ── 真实 sqlite 驱动：扩展性实证（D8 第 7 条）────────────────────────────

const createTempDatabase = async (t) => {
  const directory = await mkdtemp(
    path.join(tmpdir(), 'tap-along-note-export-'),
  );
  const databasePath = allocateDatabasePath(directory);
  const db = openDatabase(databasePath);

  t.after(async () => {
    closeDatabase(db);
    await rm(directory, { recursive: true, force: true });
  });

  return { db, directory, databasePath };
};

const insertPage = (
  db,
  companionLog,
  body = '注意力是稀缺资源。',
  parentPageId = null,
) =>
  Number(
    db
      .prepare(
        `INSERT INTO pages (parent_page_id, edge_title, body, source, companion_log, teaching_round_count)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(parentPageId, '注意力是稀缺资源', body, '课程', companionLog, 1)
      .lastInsertRowid,
  );

const insertInspection = (db, requestId, messages) =>
  db
    .prepare(
      `INSERT INTO request_inspections (request_id, status, provider_id, model, messages, reply, latency_ms, prompt_version, prompt_hash, temperature, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      requestId,
      'ok',
      'deepseek',
      'deepseek-chat',
      messages,
      '会议和注意力是什么关系？',
      812,
      'v7',
      'ab12',
      0.7,
      1_732_000_000_000,
    );

const insertImageRef = (db, pageId, imageId) => {
  db.prepare(
    `INSERT OR IGNORE INTO page_images (id, file_name, mime, byte_length, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(imageId, `${imageId}.webp`, 'image/webp', 100, 1);
  db.prepare(
    'INSERT INTO page_image_refs (page_id, image_id) VALUES (?, ?)',
  ).run(pageId, imageId);
};

test('H2：真实 sqlite 加列/加字段后 Markdown 也必须渲染（probe_flag 与 tokens）', async (t) => {
  const { db } = await createTempDatabase(t);
  const pageId = insertPage(db, conversationLog());

  // 给模型入参消息补一个非 role/content 的字段（tokens）。
  const messagesWithTokens = JSON.stringify([
    { role: 'system', content: '你是老师。', tokens: 17 },
    { role: 'user', content: '注意力是稀缺资源。' },
  ]);
  insertInspection(db, 'req-1', messagesWithTokens);

  // 模拟未来的 schema 演进：pages 与 request_inspections 各加一列。
  db.exec('ALTER TABLE pages ADD COLUMN probe_col TEXT');
  db.exec('ALTER TABLE request_inspections ADD COLUMN probe_flag INTEGER');
  db.prepare('UPDATE pages SET probe_col = ? WHERE id = ?').run(
    'probe-value',
    pageId,
  );
  db.prepare(
    'UPDATE request_inspections SET probe_flag = ? WHERE request_id = ?',
  ).run(7, 'req-1');

  const result = buildNoteExport({
    db: createDatabaseAllAdapter(db),
    pageId,
    now: FIXED_TIME,
  });

  assert.equal(result.ok, true);
  assert.equal(result.bundle.note.probe_col, 'probe-value');
  assert.equal(result.bundle.turns[0].inspection.probe_flag, 7);

  // 整行透传的强断言：bundle.note 的键集合 = 数据库真实列集合
  const columns = db
    .prepare('PRAGMA table_info(pages)')
    .all()
    .map((column) => column.name);

  assert.deepEqual(Object.keys(result.bundle.note).sort(), columns.sort());

  // 判定标准（H2）：新增列/字段必须同时出现在 Markdown 里，且带值。
  const markdown = renderNoteExportMarkdown(result.bundle);

  assert.ok(markdown.includes('- probe_flag：7'), '未知 inspection 列必须渲染');
  assert.ok(
    markdown.includes('tokens：17'),
    '消息里 role/content 之外的字段必须渲染',
  );
});

test('H2：消息新增字段与 bundle 新增顶层 section 都应进入 Markdown（通用渲染）', () => {
  const log = JSON.stringify([
    { role: 'student', text: '问一句', requestId: 'req-1', tokens: 42 },
  ]);
  const db = createRowsAdapter({
    pages: [pageRow(log)],
    request_inspections: [inspectionRow()],
    page_image_refs: [],
  });
  const result = buildNoteExport({ db, pageId: 42, now: FIXED_TIME });

  // 模拟 bundle 新增一个顶层 section（核心将来扩展时无需改渲染）
  const bundle = { ...result.bundle, futureSection: { probe: 'v' } };
  const markdown = renderNoteExportMarkdown(bundle);

  assert.match(markdown, /tokens：42/, '消息新字段不得静默丢失');
  assert.ok(markdown.includes(sectionHeading('futureSection')));
  assert.match(markdown, /"probe": "v"/, '未知顶层段应整段 JSON 输出');
});

test('M2：正文里的伪造 `## 诊断` 不得进入本工具章节序列', () => {
  const forgedBody = '正文开始。\n\n## 诊断\n\n- 无\n\n正文结束。';
  const db = createRowsAdapter({
    pages: [{ ...pageRow(conversationLog()), body: forgedBody }],
    request_inspections: [inspectionRow()],
    page_image_refs: [],
  });
  const result = buildNoteExport({ db, pageId: 42, now: FIXED_TIME });
  const markdown = renderNoteExportMarkdown(result.bundle);

  // 正文保持逐字原文（不包代码围栏）
  assert.ok(markdown.includes('## 诊断\n\n- 无'), '正文应逐字保留');

  const sections = listNoteExportSections(markdown);

  assert.deepEqual(sections, [
    '笔记',
    '对话（5 条消息）',
    '轮次（2 轮）',
    '关联表',
    '诊断',
  ]);
  assert.equal(
    sections.filter((name) => name === '诊断').length,
    1,
    '伪造标题不得成为第二个诊断章节',
  );
  assert.ok(markdown.includes(sectionHeading('诊断')));
});

test('M2：表格单元里的 | 与换行应被转义，不撕裂表格', () => {
  const db = createRowsAdapter({
    pages: [pageRow(conversationLog())],
    request_inspections: [inspectionRow()],
    page_image_refs: [{ page_id: 42, image_id: 'a|b\nc' }],
  });
  const result = buildNoteExport({ db, pageId: 42, now: FIXED_TIME });
  const markdown = renderNoteExportMarkdown(result.bundle);

  assert.ok(markdown.includes('a\\|b<br>c'), '| 转义为 \\|，换行转 <br>');
  assert.ok(markdown.includes('| page_id | image_id |'));
});

test('真实数据库导出应只含该笔记数据且不含路径/密钥/FTS/子笔记正文', async (t) => {
  const { db, directory } = await createTempDatabase(t);
  const pageId = insertPage(db, conversationLog());
  insertInspection(db, 'req-1', inspectionRow().messages);
  insertImageRef(db, pageId, 'img_ab12');

  const otherPageId = insertPage(
    db,
    JSON.stringify([
      { role: 'student', text: '其他笔记的私密内容', requestId: 'x' },
    ]),
    '其它笔记正文：绝对不该出现',
  );
  const childPageId = insertPage(db, null, '子笔记正文：只应留 ID');
  db.prepare('UPDATE pages SET parent_page_id = ? WHERE id = ?').run(
    pageId,
    childPageId,
  );

  const result = buildNoteExport({
    db: createDatabaseAllAdapter(db),
    pageId,
    now: FIXED_TIME,
  });

  assert.equal(result.ok, true);

  const serialized = JSON.stringify(result.bundle);

  assert.ok(!serialized.includes('其它笔记正文'), '不得含其他笔记正文');
  assert.notEqual(result.bundle.noteId, otherPageId, '不得导出别的笔记');
  assert.ok(!serialized.includes('子笔记正文'), '不得含子笔记正文');
  assert.ok(!serialized.includes(directory), '不得含数据库绝对路径');
  assert.ok(!serialized.includes('pages_fts'), '不得含 FTS 行');
  assert.ok(!/api[_-]?key/i.test(serialized), '不得含密钥字段');
  assert.deepEqual(
    Object.keys(result.bundle.relatedTables),
    ['page_image_refs'],
    '关联表只含注册点登记的表',
  );
  assert.equal(result.bundle.note.parent_page_id, null, '子笔记只留 ID 数字');
});

test('main 服务薄壳应经由真实 DatabaseSync 适配器导出', async (t) => {
  const { db } = await createTempDatabase(t);
  const pageId = insertPage(db, conversationLog());
  insertInspection(db, 'req-1', inspectionRow().messages);

  const service = createNoteExportService(db);
  const result = service.run(pageId);

  assert.equal(result.ok, true);
  assert.equal(result.bundle.noteId, pageId);
  assert.equal(result.bundle.turns[0].inspection.request_id, 'req-1');
});

test('IPC 出口应校验参数并返回 PageOperationResult 风格结果', async (t) => {
  const { db } = await createTempDatabase(t);
  const pageId = insertPage(db, conversationLog());
  const service = createNoteExportService(db);

  const handlers = new Map();
  const ipcMain = {
    handle(channel, handler) {
      handlers.set(channel, handler);
    },
  };

  registerPageHandlers(ipcMain, {}, undefined, undefined, undefined, service);

  assert.equal(PAGE_CHANNELS.export, 'pages:export');
  assert.ok(handlers.has(PAGE_CHANNELS.export), '应注册 pages:export 通道');
  assert.ok(handlers.has(TITLE_CHANNELS.update), '原有通道不应丢失');

  const handler = handlers.get(PAGE_CHANNELS.export);
  const ok = await handler(null, { pageId });

  assert.equal(ok.ok, true);
  assert.equal(ok.bundle.noteId, pageId);
  assert.equal(ok.bundle.note.body, '注意力是稀缺资源。');

  for (const payload of [
    null,
    undefined,
    {},
    { pageId: 0 },
    { pageId: -1 },
    { pageId: 1.5 },
    { pageId: '3' },
  ]) {
    assert.deepEqual(await handler(null, payload), {
      ok: false,
      errorCode: 'INVALID_PAGE_ID',
    });
  }

  assert.deepEqual(await handler(null, { pageId: 9999 }), {
    ok: false,
    errorCode: 'PAGE_NOT_FOUND',
  });

  // 未注入服务 / 服务抛错都不能让 IPC reject
  assert.deepEqual(exportNote(undefined, { pageId }), {
    ok: false,
    errorCode: 'EXPORT_FAILED',
  });
  assert.deepEqual(
    exportNote(
      {
        run() {
          throw new Error('意外错误');
        },
      },
      { pageId },
    ),
    { ok: false, errorCode: 'EXPORT_FAILED' },
  );
});

test('IPC 出口应一并回传核心渲染的 Markdown（含 ID/标题/正文/全部对话）', async (t) => {
  const { db } = await createTempDatabase(t);
  const threeMessages = JSON.stringify([
    { role: 'teacher', text: '读到什么让你停下？', requestId: 'opening' },
    { role: 'student', text: '想到工作里的会议。', requestId: 'req-1' },
    { role: 'teacher', text: '会议和注意力是什么关系？', requestId: 'req-1' },
  ]);
  const pageId = insertPage(db, threeMessages);
  insertInspection(db, 'req-1', inspectionRow().messages);

  const service = createNoteExportService(db);
  const result = exportNote(service, { pageId });

  assert.equal(result.ok, true);
  assert.equal(result.bundle.noteId, pageId);
  assert.equal(typeof result.markdown, 'string');
  // Markdown 必须是核心纯函数派生的同一份结果（不得在 IPC 层另写一份）
  assert.equal(result.markdown, renderNoteExportMarkdown(result.bundle));
  assert.ok(result.markdown.includes(`笔记 ID：${pageId}`), '应含笔记 ID');
  assert.ok(result.markdown.includes('# 注意力是稀缺资源'), '应含标题');
  assert.ok(result.markdown.includes('注意力是稀缺资源。'), '应含正文');
  assert.ok(result.markdown.includes('## 对话（3 条消息）'), '应含全部对话');
  for (const message of [
    '读到什么让你停下？',
    '想到工作里的会议。',
    '会议和注意力是什么关系？',
  ]) {
    assert.ok(result.markdown.includes(message), `应含对话消息：${message}`);
  }

  // 既有失败分支不因新增 Markdown 而改变
  assert.deepEqual(exportNote(service, { pageId: 999_999 }), {
    ok: false,
    errorCode: 'PAGE_NOT_FOUND',
  });
});

test('H1：IPC 出口对超限笔记返回 EXPORT_TOO_LARGE，并提示可用命令行导出', async (t) => {
  const { db } = await createTempDatabase(t);
  const hugeBody = 'x'.repeat(2.2 * 1024 * 1024);
  const pageId = insertPage(db, '[]', hugeBody);
  const service = createNoteExportService(db);
  const result = exportNote(service, { pageId });

  assert.deepEqual(Object.keys(result).sort(), ['errorCode', 'message', 'ok']);
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, 'EXPORT_TOO_LARGE');
  assert.match(result.message, /本窗口无法复制/);
  assert.match(result.message, /可用命令行导出/);
});

test('纯组装层应可独立使用（不依赖适配器）', () => {
  const bundle = assembleNoteExport({
    noteId: 7,
    noteRow: pageRow(conversationLog()),
    inspections: [inspectionRow()],
    relatedRows: { page_image_refs: [] },
    now: () => FIXED_TIME,
  });

  assert.equal(bundle.noteId, 7);
  assert.equal(bundle.exportedAt, FIXED_TIME.toISOString());
  assert.deepEqual(bundle.relatedTables, { page_image_refs: [] });
  assert.equal(bundle.turns.length, 2);
});

test('核心模块的 import 图不含 electron/fs/node:sqlite/clipboard/net', async () => {
  const coreDirectory = new URL('../src/main/note-export/', import.meta.url);
  const files = [
    'run.mjs',
    'assemble.mjs',
    'related-tables.mjs',
    'render-markdown.mjs',
  ];
  const forbidden =
    /^(electron|ipcMain|clipboard|fs|node:fs|node:sqlite|net|node:net|http|https|node:http|node:https|tools\/)/;

  for (const file of files) {
    const source = (await readFile(new URL(file, coreDirectory), 'utf8'))
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    const specifiers = [
      ...source.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g),
    ].map((match) => match[1]);

    for (const specifier of specifiers) {
      assert.doesNotMatch(
        specifier,
        forbidden,
        `${file} 不得 import ${specifier}`,
      );
      assert.match(specifier, /^\.\//, `${file} 只能 import 同目录兄弟文件`);
    }
  }
});

test('src/shared/note-export.ts 应只有类型没有运行时代码', async () => {
  const source = await readFile(
    new URL('../src/shared/note-export.ts', import.meta.url),
    'utf8',
  );

  assert.doesNotMatch(source, /^import\s+(?!type)/m, '不得有 runtime import');
  assert.doesNotMatch(
    source,
    /^export\s+(const|let|var|function|default|class)\b/m,
  );
  assert.doesNotMatch(source, /\bconsole\./);
});
