import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import {
  allocateDatabasePath,
  openDatabase,
  closeDatabase,
} from '../src/main/db/client.ts';
import { PagesRepository } from '../src/main/db/pages.ts';
import { initializeSchema } from '../src/main/db/schema.ts';

const createRepository = async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'tap-along-disc-'));
  const db = openDatabase(allocateDatabasePath(directory));

  t.after(async () => {
    closeDatabase(db);
    await rm(directory, { recursive: true, force: true });
  });

  return { db, repository: new PagesRepository(db) };
};

const createState = (status = 'decomposing') =>
  JSON.stringify({
    status,
    stuckConsecutive: 1,
    fallbackUnresolved: 0,
    endpointCount: 0,
    stuckFocusText: '卡点原文',
    degradedStreak: 0,
    lastTurnAt: 1_700_000_000_000,
  });

test('discipline_state 列迁移应幂等，重复初始化不报错', (t) => {
  const directory = t.testdir ?? null;
  void directory;
  const db = new DatabaseSync(':memory:');

  try {
    initializeSchema(db);
    initializeSchema(db);

    const columns = db
      .prepare("PRAGMA table_info('pages')")
      .all()
      .map((row) => row.name);

    assert.equal(
      columns.filter((name) => name === 'discipline_state').length,
      1,
    );
  } finally {
    db.close();
  }
});

test('旧库（缺 discipline_state 列）应增量补齐并保留数据', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'tap-along-legacy-'));
  const databasePath = allocateDatabasePath(directory);
  const legacy = new DatabaseSync(databasePath);

  legacy.exec(`
    CREATE TABLE pages (
      id                    INTEGER PRIMARY KEY AUTOINCREMENT,
      edge_title            TEXT,
      body                  TEXT NOT NULL,
      source                TEXT,
      parse_status          TEXT NOT NULL DEFAULT 'pending',
      companion_log         TEXT,
      page_status           TEXT NOT NULL DEFAULT 'reading',
      teaching_round_count  INTEGER DEFAULT 0,
      created_at            TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at            TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  legacy.exec(
    "INSERT INTO pages (body, source, companion_log) VALUES ('旧正文', '旧来源', NULL)",
  );
  legacy.close();

  const db = openDatabase(databasePath);

  t.after(async () => {
    closeDatabase(db);
    await rm(directory, { recursive: true, force: true });
  });

  const repository = new PagesRepository(db);
  const page = repository.listAll()[0];

  assert.equal(page.body, '旧正文');
  assert.equal(repository.findDisciplineState(page.id), null);
});

test('completeTeacherTurn 应同事务写回复与纪律状态，读写往返一致', async (t) => {
  const { repository } = await createRepository(t);
  const page = repository.create('正文', '来源');
  const disciplineState = createState();

  repository.beginTeacherTurn(page.id, '我不懂', 'req-1');
  const updated = repository.completeTeacherTurn(
    page.id,
    '拆小一步的回应？',
    false,
    'req-1',
    disciplineState,
  );

  assert.ok(updated);
  assert.equal(repository.findDisciplineState(page.id), disciplineState);
  // PageSnapshot 共享类型零泄漏：快照不带纪律字段。
  assert.ok(!('disciplineState' in updated));
  assert.ok(!('discipline' in updated));
  assert.equal(
    updated.messages.filter((message) => message.role === 'teacher').length,
    1,
  );

  // 不带状态参数时既有语义不变：状态保留，不覆盖。
  repository.beginTeacherTurn(page.id, '继续', 'req-2');
  repository.completeTeacherTurn(page.id, '再问一句？', false, 'req-2');

  assert.equal(repository.findDisciplineState(page.id), disciplineState);
});

test('completeTeacherTurn 幂等语义不变：同 requestId 不重复落盘', async (t) => {
  const { repository } = await createRepository(t);
  const page = repository.create('正文', '来源');
  const disciplineState = createState();

  repository.beginTeacherTurn(page.id, '我不懂', 'req-1');
  const first = repository.completeTeacherTurn(
    page.id,
    '回应？',
    false,
    'req-1',
    disciplineState,
  );
  const second = repository.completeTeacherTurn(
    page.id,
    '回应？',
    false,
    'req-1',
    createState('advancing'),
  );

  assert.equal(
    repository.findDisciplineState(page.id),
    disciplineState,
    '重放轮不应覆盖首轮写下的状态',
  );
  assert.equal(first.id, second.id);
  assert.equal(
    second.messages.filter((message) => message.role === 'teacher').length,
    1,
  );
});

test('findDisciplineState 对非法页号与空值应返回 null（字符串透传）', async (t) => {
  const { repository } = await createRepository(t);

  assert.equal(repository.findDisciplineState(0), null);
  assert.equal(repository.findDisciplineState(-1), null);
  assert.equal(repository.findDisciplineState(999), null);

  const page = repository.create('正文', '来源');

  assert.equal(repository.findDisciplineState(page.id), null);
});

test('写状态失败应回滚事务：回复与状态都不落盘（崩溃一致性，§4.4）', async (t) => {
  const { db, repository } = await createRepository(t);
  const page = repository.create('正文', '来源');

  repository.beginTeacherTurn(page.id, '我不懂', 'req-1');

  const originalRun = repository.updateLogRoundStateStatement.run.bind(
    repository.updateLogRoundStateStatement,
  );

  repository.updateLogRoundStateStatement = {
    run: () => {
      throw new Error('磁盘写入失败');
    },
  };

  assert.throws(() =>
    repository.completeTeacherTurn(
      page.id,
      '回应？',
      false,
      'req-1',
      createState(),
    ),
  );

  repository.updateLogRoundStateStatement = { run: originalRun };

  const after = repository.findById(page.id);

  assert.equal(
    after.messages.filter((message) => message.role === 'teacher').length,
    0,
    '事务回滚后回复不应落盘',
  );
  assert.equal(repository.findDisciplineState(page.id), null);
  void db;
});
