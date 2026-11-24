// @ts-check
/**
 * Markdown 视图：由 `NoteExportBundle` **纯函数派生**。
 *
 * JSON 是契约，Markdown 是视图；Markdown 不含 JSON 之外的任何信息。
 * 标题层级：`#` 笔记 / `##` 分节 / `###` 轮次与关联表 / `####` 轮内小节，
 * 不超过 h4，除表格里的 `<br>`（单元格内换行）外不输出 HTML 标签。
 *
 * 边界与保真（重要）：
 * - **正文与消息文本是逐字原文**，不转义、不包代码围栏（保留笔记本身的 Markdown
 *   可读性）。因此正文里可以写出 `## 诊断` 这类字面量；**本工具自己的分节标题**
 *   统一带后缀 ` · 本次导出`（`SECTION_MARKER`），AI / 消费方应以带后缀的 `##`
 *   标题定位章节边界，不得用裸标题判断内容归属。
 * - 消息里 `role` / `text`（或 `content`）之外的字段、`request_inspections` 行的
 *   所有「未在别处显式渲染」的列、bundle 新增的顶层 section，都走**通用渲染**：
 *   不在这里维护「渲染哪些字段」的白名单（否则新增列会静默丢失）。长值只截断
 *   并显式标注 `已截断`，不静默丢弃。
 */

/** 本工具生成的分节标题统一后缀，用于区分正文里伪造的裸 `##` 标题。 */
export const SECTION_MARKER = ' · 本次导出';

/** 顶层 section 是数据：这些键由 `#` 头部或分节单独渲染。 */
const BUNDLE_METADATA_KEYS = new Set([
  'kind',
  'schemaVersion',
  'exportedAt',
  'noteId',
  'sections',
]);

/**
 * 顶层 section 的可读渲染在这里；不在这个集合里的顶层键走通用 JSON 分节。
 * @type {Map<string, (bundle: Record<string, any>, lines: string[]) => void>}
 */
const READABLE_SECTION_RENDERERS = new Map();

/** 单个内联值超过该字符数就截断，并显式标注原长。 */
const INLINE_VALUE_LIMIT = 200;

const MISSING = '—';

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
const isRecordLike = (value) =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/**
 * 裸值 → 文本（不转义）。
 * @param {unknown} value
 */
const formatValue = (value) => {
  if (value === null || value === undefined) {
    return MISSING;
  }

  if (typeof value === 'string') {
    return value;
  }

  if (typeof value === 'object') {
    return JSON.stringify(value);
  }

  return String(value);
};

/**
 * 内联「键：值」用：压成单行，超长截断并标注（不静默丢内容）。
 * @param {unknown} value
 */
const formatInlineValue = (value) => {
  const text = formatValue(value).replace(/\r?\n/g, ' ');

  return text.length <= INLINE_VALUE_LIMIT
    ? text
    : `${text.slice(0, INLINE_VALUE_LIMIT)}…（已截断，原 ${text.length} 字符，完整值见 JSON）`;
};

/**
 * 表格单元格：转义 `|`，换行改为 `<br>`，避免撕裂表格。
 * @param {unknown} value
 */
const formatTableCell = (value) =>
  formatValue(value).replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');

/**
 * 标题行内值：换行会让标题失效，压成空格。
 * @param {unknown} value
 */
const formatHeadingValue = (value) => formatValue(value).replace(/\r?\n/g, ' ');

/**
 * 分节标题（带不可由正文自然产生的后缀）。
 * @param {string} name
 */
export const sectionHeading = (name) => `## ${name}${SECTION_MARKER}`;

/**
 * 抽出「本工具生成的 `##` 分节」序列（只认带后缀的标题）。
 * 正文里伪造的裸 `## 诊断` 不会进入这个序列。
 *
 * @param {string} markdown
 * @returns {string[]}
 */
export const listNoteExportSections = (markdown) =>
  (typeof markdown === 'string' ? markdown.split('\n') : [])
    .filter((line) => line.startsWith('## ') && line.endsWith(SECTION_MARKER))
    .map((line) => line.slice(3, line.length - SECTION_MARKER.length));

/** note 行里由正文/对话/关联区单独渲染，不在「笔记字段」里重复。 */
const NOTE_META_EXCLUDED_KEYS = new Set([
  'body',
  'body_doc',
  'companion_log',
  'guidance',
]);

/**
 * 被排除但没有逐字渲染的列：显式提示去 JSON 看，避免静默丢失。
 * @type {Record<string, string>}
 */
const NOTE_META_ELSEWHERE = {
  body_doc: '结构化正文（逐字见 JSON 的 note.body_doc）',
  guidance: '引导数据（逐字见 JSON 的 note.guidance）',
};

/** @param {unknown} note */
const renderNoteMeta = (note) => {
  const source = isRecordLike(note) ? note : {};
  const lines = [];

  for (const [key, value] of Object.entries(source)) {
    if (!NOTE_META_EXCLUDED_KEYS.has(key)) {
      lines.push(`- ${key}：${formatInlineValue(value)}`);
      continue;
    }

    if (key in NOTE_META_ELSEWHERE && value !== null && value !== undefined) {
      lines.push(`- ${key}：${NOTE_META_ELSEWHERE[key]}`);
    }
  }

  return lines;
};

/** 消息正文键的优先顺序：聊天消息用 text，模型入参用 content。 */
const PRIMARY_TEXT_KEYS = ['text', 'content'];

/**
 * 通用消息行：`role` 与正文可读，**其余字段全部**以紧凑「键：值」补齐。
 * 不写字段白名单：消息里新增 `tokens` 之类的字段会自动出现。
 */
/** @param {unknown} message */
const renderMessageLine = (message) => {
  if (!isRecordLike(message)) {
    return `- ${formatInlineValue(message)}`;
  }

  const role =
    typeof message.role === 'string' ? message.role : formatValue(message.role);
  const textKey = PRIMARY_TEXT_KEYS.find(
    (key) => typeof message[key] === 'string',
  );
  const text = textKey ? message[textKey] : null;
  const extras = Object.entries(message).filter(
    ([key]) => key !== 'role' && key !== textKey,
  );
  const extraText =
    extras.length > 0
      ? `（${extras
          .map(([key, value]) => `${key}：${formatInlineValue(value)}`)
          .join('；')}）`
      : '';

  return `- **${formatHeadingValue(role)}**${text === null ? '' : `：${text}`}${extraText}`;
};

/**
 * @param {unknown} diagnostics
 * @param {{ withCount?: boolean }} [options]
 */
const renderDiagnosticLines = (diagnostics, { withCount = false } = {}) => {
  if (!Array.isArray(diagnostics) || diagnostics.length === 0) {
    return ['- 无'];
  }

  const lines = withCount ? [`- 共 ${diagnostics.length} 条`] : [];

  lines.push(
    ...diagnostics.map((diagnostic) => {
      const code = typeof diagnostic?.code === 'string' ? diagnostic.code : '?';
      const requestId =
        typeof diagnostic?.requestId === 'string'
          ? `（${diagnostic.requestId}）`
          : '';

      return `- ${code}${requestId}`;
    }),
  );

  return lines;
};

/**
 * inspection 行里已在别处可读渲染的列：
 * - `request_id`：轮次标题；
 * - `reply`：模型回复；
 * - `messages`：下面的「模型实际收到的消息」（已解码）。
 *
 * 这是「避免重复」的排除集合，不是渲染白名单：其余列全部走通用渲染。
 */
const INSPECTION_KEYS_RENDERED_ELSEWHERE = new Set([
  'request_id',
  'reply',
  'messages',
]);

/** @param {unknown} inspection */
const renderInspectionLines = (inspection) => {
  if (!isRecordLike(inspection)) {
    return [`- 请求检查：${formatInlineValue(inspection)}`];
  }

  return [
    '- 请求检查：已记录',
    ...Object.entries(inspection)
      .filter(([key]) => !INSPECTION_KEYS_RENDERED_ELSEWHERE.has(key))
      .map(([key, value]) => `- ${key}：${formatInlineValue(value)}`),
  ];
};

/**
 * @param {any} turn
 * @param {number} index
 */
const renderTurn = (turn, index) => {
  const lines = [
    `### 轮次 ${index + 1}：${formatHeadingValue(turn?.requestId)}`,
    '',
  ];

  lines.push(
    turn?.assistantReply === null || turn?.assistantReply === undefined
      ? '- 模型回复：未记录'
      : `- 模型回复：${turn.assistantReply}`,
  );
  lines.push(...renderInspectionLines(turn?.inspection));
  lines.push('');

  lines.push('#### 模型实际收到的消息');
  lines.push('');

  if (
    !Array.isArray(turn?.requestMessages) ||
    turn.requestMessages.length === 0
  ) {
    lines.push('- 无');
  } else {
    for (const message of turn.requestMessages) {
      lines.push(renderMessageLine(message));
    }
  }

  if (Array.isArray(turn?.diagnostics) && turn.diagnostics.length > 0) {
    lines.push('');
    lines.push('#### 本轮诊断');
    lines.push('');
    lines.push(...renderDiagnosticLines(turn.diagnostics));
  }

  lines.push('');

  return lines;
};

/**
 * @param {unknown} tableName
 * @param {unknown} rows
 */
const renderRelatedTable = (tableName, rows) => {
  const safeRows = Array.isArray(rows) ? rows : [];
  const lines = [
    `### ${formatHeadingValue(tableName)}（${safeRows.length} 行）`,
    '',
  ];

  if (safeRows.length === 0) {
    lines.push('- 无');
    lines.push('');
    return lines;
  }

  const columns = [
    ...new Set(safeRows.flatMap((row) => Object.keys(row ?? {}))),
  ];

  lines.push(`| ${columns.map(formatTableCell).join(' | ')} |`);
  lines.push(`| ${columns.map(() => '---').join(' | ')} |`);

  for (const row of safeRows) {
    lines.push(
      `| ${columns
        .map((column) => formatTableCell(row?.[column]))
        .join(' | ')} |`,
    );
  }

  lines.push('');

  return lines;
};

/**
 * 未知顶层 section 的通用视图：`## <键名>` + JSON 代码块。
 * bundle 新增的顶层段默认就会渲染出来，不需要改这里。
 */
/**
 * @param {string} key
 * @param {unknown} value
 */
const renderUnknownSection = (key, value) => [
  sectionHeading(formatHeadingValue(key)),
  '',
  '```json',
  JSON.stringify(value, null, 2) ?? 'null',
  '```',
  '',
];

READABLE_SECTION_RENDERERS.set('note', (bundle, lines) => {
  lines.push(sectionHeading('笔记'), '');
  lines.push(
    typeof bundle?.note?.body === 'string' ? bundle.note.body : MISSING,
  );
  lines.push('');
});

READABLE_SECTION_RENDERERS.set('conversation', (bundle, lines) => {
  const conversation = bundle?.conversation ?? {
    messages: [],
    degraded: null,
  };
  const messages = Array.isArray(conversation.messages)
    ? conversation.messages
    : [];

  lines.push(sectionHeading(`对话（${messages.length} 条消息）`), '');

  if (conversation.degraded === 'missing') {
    lines.push('- 对话记录缺失');
  } else if (conversation.degraded === 'invalid-json') {
    lines.push('- 对话记录无法解析（原始内容已截断）');
    lines.push('');
    lines.push('```text');
    lines.push(conversation.rawExcerpt ?? '');
    lines.push('```');
  } else if (messages.length === 0) {
    lines.push('- 无');
  } else {
    lines.push(...messages.map(renderMessageLine));
  }

  lines.push('');
});

READABLE_SECTION_RENDERERS.set('turns', (bundle, lines) => {
  const turns = Array.isArray(bundle?.turns) ? bundle.turns : [];

  lines.push(sectionHeading(`轮次（${turns.length} 轮）`), '');

  if (turns.length === 0) {
    lines.push('- 无');
    lines.push('');
    return;
  }

  turns.forEach((turn, index) => {
    lines.push(...renderTurn(turn, index));
  });
});

READABLE_SECTION_RENDERERS.set('relatedTables', (bundle, lines) => {
  const relatedTables = isRecordLike(bundle?.relatedTables)
    ? bundle.relatedTables
    : {};
  const tableNames = Object.keys(relatedTables);

  lines.push(sectionHeading('关联表'), '');

  if (tableNames.length === 0) {
    lines.push('- 无');
    lines.push('');
    return;
  }

  for (const tableName of tableNames) {
    lines.push(...renderRelatedTable(tableName, relatedTables[tableName]));
  }
});

READABLE_SECTION_RENDERERS.set('diagnostics', (bundle, lines) => {
  lines.push(sectionHeading('诊断'), '');
  lines.push(
    ...renderDiagnosticLines(bundle?.diagnostics, { withCount: true }),
  );
  lines.push('');
});

/**
 * @param {Record<string, any>} bundle
 * @returns {string}
 */
export const renderNoteExportMarkdown = (bundle) => {
  const safeBundle = isRecordLike(bundle) ? bundle : {};
  const note = isRecordLike(safeBundle.note) ? safeBundle.note : {};
  const rawTitle =
    typeof note.edge_title === 'string' && note.edge_title.trim()
      ? note.edge_title.trim()
      : `笔记 #${safeBundle.noteId ?? '?'}`;
  const lines = [
    `# ${formatHeadingValue(rawTitle)}`,
    '',
    `- 笔记 ID：${formatValue(safeBundle.noteId)}`,
    `- 导出格式：${formatValue(safeBundle.kind)} v${formatValue(safeBundle.schemaVersion)}`,
    `- 导出时间：${formatValue(safeBundle.exportedAt)}`,
  ];

  lines.push(...renderNoteMeta(note));
  lines.push('');

  // 先按 bundle 的键序渲染：已知段走可读渲染，未知段默认 JSON 分节。
  for (const [key, value] of Object.entries(safeBundle)) {
    if (BUNDLE_METADATA_KEYS.has(key)) {
      continue;
    }

    const renderer = READABLE_SECTION_RENDERERS.get(key);

    if (renderer) {
      renderer(safeBundle, lines);
      continue;
    }

    lines.push(...renderUnknownSection(key, value));
  }

  return lines.join('\n');
};
