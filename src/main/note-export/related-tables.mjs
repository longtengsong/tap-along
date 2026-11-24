// @ts-check
/**
 * 笔记导出的「关联表注册点」。
 *
 * 这里是 D2 的唯一扩展点：新增一张与笔记关联的表，只在这里追加一项描述，
 * 核心组装代码一行不改。
 *
 * 诚实边界（禁止夸大）：注册点只能覆盖「列级增删」与「以 page_id（或 requestId）
 * 为键的关联表」。如果新表靠文本键、多跳关联，或需要派生/聚合内容，仍要改代码
 * （在注册项里写专用 join，或改组装层），这属正常。
 *
 * 本文件禁止任何 I/O：不执行 SQL，只产出 SQL 文本与参数。
 */

/** 格式判别位（消费方先校验 kind，再读 schemaVersion）。 */
export const NOTE_EXPORT_KIND = 'tap-along.note-export';

/**
 * 契约版本。只在**破坏性变更**（删列 / 改字段含义）时递增；
 * 新增列、新增关联表属 additive，不递增，否则会误导消费方。
 */
export const NOTE_EXPORT_SCHEMA_VERSION = 1;

/** 单次 IN (...) 的参数个数，规避 SQLite 参数上限。 */
export const INSPECTION_CHUNK_SIZE = 500;

/**
 * @typedef {{ kind: 'page_id' | 'requestId', column: string }} RelatedJoin
 * @typedef {{
 *   table: string,
 *   target: 'turns' | 'relatedTables',
 *   joinVia: RelatedJoin,
 *   orderBy: ReadonlyArray<string>,
 *   chunkSize?: number,
 * }} RelatedTableSpec
 */

/**
 * 与笔记关联的表。
 *
 * - `request_inspections`：无 page_id（schema.ts:60-75），只能以 companion_log
 *   消息里的 requestId 反查主键；结果并入 `turns`，不进 `relatedTables`。
 *   **将来加 page_id 列时**：把 joinVia 改成 `{ kind: 'page_id', column: 'page_id' }`
 *   只此一处；但**必须保留 requestId 回退**（迁移前的老行 page_id IS NULL 只能靠
 *   requestId 找到），否则导出会静默丢轮次。
 * - `page_image_refs`：唯一已有 page_id 的表（schema.ts:37-43），直接等值查询。
 *   只输出引用行，绝不内联 base64，也不写磁盘绝对路径。
 *
 * @type {ReadonlyArray<RelatedTableSpec>}
 */
export const RELATED_TABLES = [
  {
    table: 'request_inspections',
    target: 'turns',
    joinVia: { kind: 'requestId', column: 'request_id' },
    orderBy: ['created_at', 'request_id'],
    chunkSize: INSPECTION_CHUNK_SIZE,
  },
  {
    table: 'page_image_refs',
    target: 'relatedTables',
    joinVia: { kind: 'page_id', column: 'page_id' },
    orderBy: ['page_id', 'image_id'],
  },
];

const IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * 注册点里的表名/列名直接拼进 SQL，这里做一次标识符校验兜底。
 * @param {unknown} name
 */
const quoteIdentifier = (name) => {
  if (typeof name !== 'string' || !IDENTIFIER_PATTERN.test(name)) {
    throw new Error(`非法的 SQL 标识符：${String(name)}`);
  }

  return `"${name}"`;
};

/**
 * @param {RelatedTableSpec} spec
 * @param {ReadonlyArray<string | number>} values
 */
const buildSelectSql = (spec, values) => {
  const placeholders = values.map(() => '?').join(', ');
  const orderColumns = (spec.orderBy ?? []).map(quoteIdentifier).join(', ');
  const orderClause = orderColumns ? ` ORDER BY ${orderColumns}` : '';

  return `SELECT * FROM ${quoteIdentifier(spec.table)} WHERE ${quoteIdentifier(spec.joinVia.column)} IN (${placeholders})${orderClause}`;
};

/**
 * 生成「以 page_id 关联」的查询计划。
 *
 * @param {number} pageId
 * @returns {Array<{ table: string, target: string, sql: string, params: unknown[] }>}
 */
export const planRelatedQueries = (pageId) =>
  RELATED_TABLES.filter((spec) => spec.joinVia.kind === 'page_id').map(
    (spec) => ({
      table: spec.table,
      target: spec.target,
      sql: buildSelectSql(spec, [pageId]),
      params: [pageId],
    }),
  );

/**
 * 生成「以 requestId 反查」的查询计划，按注册项的 chunkSize 分块。
 *
 * @param {ReadonlyArray<string>} requestIds
 * @returns {Array<{ table: string, target: string, sql: string, params: string[] }>}
 */
export const planInspectionQueries = (requestIds) => {
  const uniqueIds = [
    ...new Set(
      (requestIds ?? []).filter(
        (requestId) => typeof requestId === 'string' && requestId.length > 0,
      ),
    ),
  ];
  const specs = RELATED_TABLES.filter(
    (spec) => spec.joinVia.kind === 'requestId',
  );
  const queries = [];

  for (const spec of specs) {
    const chunkSize = spec.chunkSize ?? INSPECTION_CHUNK_SIZE;

    for (let index = 0; index < uniqueIds.length; index += chunkSize) {
      const chunk = uniqueIds.slice(index, index + chunkSize);

      queries.push({
        table: spec.table,
        target: spec.target,
        sql: buildSelectSql(spec, chunk),
        params: chunk,
      });
    }
  }

  return queries;
};

/** 注册点里所有会进 `relatedTables` 的表名（保持注册顺序，形状稳定）。 */
export const relatedTableNames = () =>
  RELATED_TABLES.filter((spec) => spec.target === 'relatedTables').map(
    (spec) => spec.table,
  );
