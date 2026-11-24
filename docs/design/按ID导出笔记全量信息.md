# 按笔记 ID 导出全量信息 — 架构契约

> 状态：设计定稿（实现前约束）｜不变量级别：契约
> 一句话：**笔记 ID（`pages.id`）是唯一入口，「导出什么」由数据库 schema 决定，而不是由导出代码里的字段清单决定。**

## 目录

- [0. 范围与目标](#0-范围与目标)
- [1. D1 契约形状](#1-d1-契约形状)
- [2. D2 扩展规则（核心）](#2-d2-扩展规则核心)
- [3. D3 模块边界与依赖方向](#3-d3-模块边界与依赖方向)
- [4. D4 两个出口：IPC 与 CLI](#4-d4-两个出口ipc-与-cli)
- [5. D5 关联策略](#5-d5-关联策略)
- [6. D6 安全与规模](#6-d6-安全与规模)
- [7. D7 错误与降级](#7-d7-错误与降级)
- [8. D8 验收与测试策略](#8-d8-验收与测试策略)
- [9. D9 风险与「实现时决定」](#9-d9-风险与实现时决定)
- [10. 任务拆分建议](#10-任务拆分建议)

## 0. 范围与目标

**目标**：给定 `pages.id`，稳定产出「该笔记的全部信息」—— 笔记主行所有列 + 全部对话消息 + 每轮模型实际收到的 `messages[]` 快照 + 用户/AI 回复 + 图片引用行。且**未来增删导出内容不改导出代码**。UI 上（卡片头 + 编辑态）能拿到并复制该 ID。

**不在范围**：跨笔记批量导出、递归导出子笔记（`parent_page_id` 只导出 ID 本身）、备份还原（已有 `src/main/ipc/backup.ts`）、导出核心落盘。

**不可破坏的现状**：`pages:get` 语义、`companion_log` 存储格式、`request_inspections` 主键 `request_id TEXT`（加 `page_id` 列是允许的增量，但不是本任务前提）。

## 1. D1 契约形状

**结论**：单一 JSON 真源 `NoteExportBundle` + 由它**纯函数派生**的 Markdown。JSON 是契约，Markdown 是视图，Markdown 不含 JSON 之外的任何信息。

**为什么不是「只给 Markdown」**：消费者（外部 AI）需要精确引用字段；Markdown 渲染中键名会丢失，字段增删也无从表达。
**为什么不是「只给 JSON」**：用户原话要求「点一下复制给外部 AI 分析」，长 JSON 粘贴体验差；Markdown 便于人读与对话粘贴。二者由同一份 bundle 派生，不会漂移。

### 1.1 顶层结构

```jsonc
{
  "kind": "tap-along.note-export",
  "schemaVersion": 1,
  "exportedAt": "2026-11-20T09:30:00.000Z",
  "noteId": 42,
  "note": {
    /* pages 一行，原样透传，含全部列 */
  },
  "conversation": {
    "messages": [
      /* companion_log 解析后的数组，原样透传 */
    ],
    "degraded": null, // null | "missing" | "invalid-json"
    "rawExcerpt": null, // 仅 degraded=invalid-json 时的原文截断
  },
  "turns": [
    {
      "requestId": "req-1718...",
      "assistantReply": "…", // 便于直接读；与 inspection.reply 同源
      "inspection": {
        /* request_inspections 一行，原样透传；缺失时为 null */
      },
      "requestMessages": [
        /* 模型实际收到的 messages[] 快照；缺失时 [] */
      ],
      "diagnostics": [], // 该轮独有问题
    },
  ],
  "relatedTables": {
    "page_image_refs": [
      /* 与 page 关联的行，原样透传，按注册点驱动 */
    ],
  },
  "diagnostics": [
    { "level": "warn", "code": "MISSING_INSPECTION", "requestId": "req-…" },
  ],
}
```

### 1.2 字段契约

| 字段                      | 类型                                  | 必填 | 语义                                                            |
| ------------------------- | ------------------------------------- | ---- | --------------------------------------------------------------- |
| `kind`                    | `"tap-along.note-export"`             | 是   | 格式判别位，消费方先校验                                        |
| `schemaVersion`           | `number`                              | 是   | 破坏性变更才递增（见 D2）                                       |
| `exportedAt`              | ISO 8601 字符串                       | 是   | 唯一非确定性字段                                                |
| `noteId`                  | `number`（正整数）                    | 是   | `pages.id`，与输入一致                                          |
| `note`                    | `Record<string, unknown>`             | 是   | `pages` 行**原样**，键 = 列名，含未来新增列                     |
| `conversation.messages`   | `Array<Record<string, unknown>>`      | 是   | `companion_log` 解析结果；不可解析时为 `[]`                     |
| `conversation.degraded`   | `null \| "missing" \| "invalid-json"` | 是   | 显式标记降级，不得静默                                          |
| `turns[].requestId`       | `string`                              | 是   | 唯一键，按 `messages` 出现顺序排序                              |
| `turns[].inspection`      | `Record<string, unknown> \| null`     | 是   | `request_inspections` 行原样                                    |
| `turns[].requestMessages` | `Array<unknown>`                      | 是   | 从 `inspection.messages` 解析；这是「模型实际收到的提示词快照」 |
| `relatedTables`           | `Record<string, unknown[]>`           | 是   | 键 = 表名；当前只含 `page_image_refs`（+ 未来注册项）           |
| `diagnostics`             | `Array<{level,code,requestId?}>`      | 是   | 永不因诊断而失败                                                |

**命名风格（刻意混合，必须写进代码注释）**：`note` / `inspection` / `messages` 内的键保持 **DB 的 snake_case**（透传保真，禁止重映射）；契约自身的键用 **camelCase**（`noteId`/`requestMessages`）。重映射会破坏 D2 的零改动承诺。

### 1.3 最小例子（3 条消息 + 1 份 inspection）

```jsonc
{
  "kind": "tap-along.note-export",
  "schemaVersion": 1,
  "exportedAt": "2026-11-20T09:30:00.000Z",
  "noteId": 42,
  "note": {
    "id": 42,
    "body": "注意力是稀缺资源。",
    "companion_log": "[…]",
    "teaching_round_count": 1,
    "created_at": "2026-11-20 09:00:00",
  },
  "conversation": {
    "messages": [
      {
        "role": "teacher",
        "text": "读到什么让你停下？",
        "requestId": "opening",
      },
      { "role": "student", "text": "想到工作里的会议。", "requestId": "req-1" },
      {
        "role": "teacher",
        "text": "会议和注意力是什么关系？",
        "requestId": "req-1",
      },
    ],
    "degraded": null,
    "rawExcerpt": null,
  },
  "turns": [
    {
      "requestId": "req-1",
      "assistantReply": "会议和注意力是什么关系？",
      "inspection": {
        "request_id": "req-1",
        "status": "ok",
        "provider_id": "deepseek",
        "model": "deepseek-chat",
        "messages": "[…]",
        "reply": "会议和注意力是什么关系？",
        "latency_ms": 812,
        "prompt_version": "v7",
        "prompt_hash": "ab12",
        "temperature": 0.7,
        "created_at": 1732000000000,
      },
      "requestMessages": [
        { "role": "system", "content": "…" },
        { "role": "user", "content": "…" },
      ],
      "diagnostics": [],
    },
  ],
  "relatedTables": {
    "page_image_refs": [{ "page_id": 42, "image_id": "img_ab12" }],
  },
  "diagnostics": [],
}
```

## 2. D2 扩展规则（核心）

**结论**：三条机制叠加 —— ① **行原样透传**（`SELECT *` 结果直接 spread，禁止任何字段白名单/投影/映射）；② **关联表集中注册点**（一张 `RELATED_TABLES` 描述符数组，声明「哪些表与 page 关联、用什么 join」）；③ **契约只承诺稳定字段名 + `schemaVersion`**。

**为什么不是「显式列清单 + 逐字段映射」**：清单正是「增删内容要改代码」的根源。仓库里 `tools/prompts/turn-export.mjs:300-313` 已用「手写列清单 + `available` 探针补 `NULL AS`」来对抗旧库缺列 —— 这恰恰是新核心必须淘汰的模式（探针越写越长）；`SELECT *` 天然免维护。
**为什么不是「把整库 dump 出去」**：越界（会包含其他笔记与密钥，违反 D6）。

### 2.1 变更 → 需改文件数量

| #   | 变更                         | 需改文件                                                 | 说明                                            |
| --- | ---------------------------- | -------------------------------------------------------- | ----------------------------------------------- |
| ①   | `pages` 加一列               | **0 处**                                                 | 透传，`bundle.note` 自动出现新键                |
| ②   | `pages` 删一列               | **0 处代码**；`NOTE_EXPORT_SCHEMA_VERSION` 常量 1 处递增 | 字段消失属破坏性变更                            |
| ③   | `request_inspections` 加一列 | **0 处**                                                 | 透传；也不动 `turn-export.mjs`                  |
| ④   | 新增一张与 page 关联的表     | **1 处**（`RELATED_TABLES` 追加一项）                    | 该项声明 `{ table, joinVia: 'page_id' \| ... }` |

### 2.2 诚实边界（必须写进实现注释，禁止夸大）

「零改动」的**精确范围**是：**列级增删** + **以 `page_id` 外键关联的新表**。以下情形**仍需改代码**，且属正常：

- 新表不是 `page_id` 外键（如靠文本键、多跳关联）→ 注册项内要写专用 join 描述；
- 需要「派生/聚合」内容（如统计、摘要）→ 属新语义，需改组装层；
- 需要改变某个关联表的**含义**（如把 `page_image_refs` 换成内联 base64）→ 破坏性变更。

### 2.3 「减少内容」与消费方规则

- **增加**：不递增 `schemaVersion`。消费方**必须忽略未知字段**（前向兼容）。
- **删除/改义**：递增 `schemaVersion`。核心**不主动 drop 字段**——列没了透传自然消失；禁止在核心写「旧字段补 null」的垫片。
- **消费方契约**：先校验 `kind`，再读 `schemaVersion`；缺失字段一律视为 `null`，不得抛错；`diagnostics` 非空不等于导出失败。

## 3. D3 模块边界与依赖方向

**结论**：核心必须是**零依赖纯逻辑**，且以 `.mjs` + `// @ts-check` + JSDoc 形式存在于 `src/main/note-export/`，由 main 与 tools 两个壳分别注入 DB 适配器。

**四层拆分（全部纯函数/可复用）**

| 模块                                       | 职责                                                   | 禁止                                                  |
| ------------------------------------------ | ------------------------------------------------------ | ----------------------------------------------------- |
| `src/main/note-export/related-tables.mjs`  | `RELATED_TABLES` 注册点 + `planRelatedQueries(pageId)` | 任何 I/O                                              |
| `src/main/note-export/assemble.mjs`        | 行集合 → `NoteExportBundle`                            | 任何 I/O、`import electron`                           |
| `src/main/note-export/render-markdown.mjs` | bundle → Markdown 字符串                               | 读写文件                                              |
| `src/main/note-export/run.mjs`             | 串起三者；接收 `{ all(sql, params) }` 适配器           | `import 'node:sqlite'`、`electron`、`fs`、`clipboard` |

**主进程与 tools 复用同一份逻辑 —— 两个方案**

- **方案 A：只依赖编译产物**（CLI `require('.vite/build/main.cjs')`）。代价：bundle 是 CJS 单文件且含 electron/主进程入口副作用，`require` 会拉起重初始化或直接失败；发布态路径不稳定。**否决**。
- **方案 B：核心写成零依赖 ESM `.mjs` + `// @ts-check` + JSDoc**（不用手写 `.d.ts`：声明文件与实现会漂移，`@ts-check` 直接检查实现，接进 `npm run typecheck` 后改坏即 CI 红）。main（`src/main/services/note-export.ts`）把 `DatabaseSync` 包成 `{ all }`；CLI（`tools/prompts/export-note.mjs`）同样包 `node:sqlite`。构建需确保 `.mjs` 被 forge 打包（或改为 `.js` 同款）。**推荐**。

**Markdown 视图的保真边界（H2/M2）**：Markdown 由 bundle 纯函数派生，**数据行必须走通用渲染**——消息里 `role`/`text` 之外的字段、`request_inspections` 的未知列、bundle 新增的顶层 section 默认都会出现（后两者长值截断/整段 JSON，且显式标注），不得维护「这次渲染哪些字段」的白名单。正文与消息文本是**逐字原文**（不包代码围栏，保留笔记自己的 Markdown 可读性），因此本工具自己的 `##` 分节标题统一带 ` · 本次导出` 后缀；AI/消费方以带后缀的标题定位章节边界，正文里伪造的裸 `## 诊断` 不是本工具的章节。

**推荐方案 B 的关键设计**：核心**不执行 SQL、不持有连接**，只产出 SQL 文本与参数（`plan*Queries`）并消费行；这样 D2 的 ④ 只需改注册点，且 main/CLI 不会各写一份 SQL 而漂移。

**依赖方向（单向，禁止反向）**

```
src/shared/note-export.ts (纯类型, erasable, 无 runtime import)
        ↑                 ↑
src/main/note-export/*.mjs → src/main/services/note-export.ts → src/main/ipc/pages.ts
                                                        ↖ src/preload.ts ← src/api/tap-along.ts ← Vue UI
tools/prompts/export-note.mjs → src/main/note-export/*.mjs (同层，不得 import src/main/services 或 ipc)
```

禁止：核心 `import` `electron`/`ipcMain`/`clipboard`/`fs`/`node:sqlite`/`net`；`src/main` 不得 `import tools/`；`renderer`/`preload` 不得 `import src/main/`（跨进程只能走 IPC）。契约类型放 `src/shared/note-export.ts` 而非 `src/main`：preload/renderer 需要类型，但 `src/shared` 会被前端打包，故该文件**只能有类型与常量，不得有逻辑**。

## 4. D4 两个出口：IPC 与 CLI

**结论**：两个薄壳，共用 D3 核心，行为一致（同一 db 同一 pageId → 稳定字段深相等）。

**出口一：IPC**

- 通道常量加入 `src/shared/pages.ts:113` 的 `PAGE_CHANNELS`：`export: 'pages:export'`（沿用现有命名风格，勿造新前缀）。
- handler 加在 `src/main/ipc/pages.ts`（注册处 `:443` 附近），签名 `exportNote(deps, payload: unknown): NoteExportResult`，参数校验与 `getPage`（`:217`）同风格：`pageId` 必须是正整数。
- 结果类型仿 `src/shared/pages.ts:95` `PageOperationResult`：
  `type NoteExportResult = { ok: true; bundle: NoteExportBundle } | { ok: false; errorCode: 'INVALID_PAGE_ID' | 'PAGE_NOT_FOUND' | 'EXPORT_FAILED' | 'EXPORT_TOO_LARGE' }`
- preload 白名单：`src/preload.ts:58-174` 内加 `exportNote: (payload) => ipcRenderer.invoke(PAGE_CHANNELS.export, payload)`；同时补 `src/shared/pages.ts:267-272` 的 `TapAlongBridge` 可选方法。
- renderer 封装：`src/api/tap-along.ts` 加 `exportNote(payload): Promise<NoteExportResult>`（无 bridge 时返回 `{ ok: false, errorCode: 'EXPORT_FAILED' }`，与 `getPage` 的降级风格一致，不抛）。
- UI 调用点：`PageCard` 头部（`CompanionScreen.vue:212` 传入处）+ 编辑态组件。**实现前先 `ls` 定位 `NoteEditor.vue` 真实路径**（`src/components/companion/` 与 `src/renderer/note/` 两个候选，未定）。UI 暴露两个动作：**复制 ID**（唯一入口）与**复制全文 Markdown**（喂给外部 AI）；卡片头默认复制 ID。

**出口二：CLI**

- 新文件 `tools/prompts/export-note.mjs`（仿 `export-turns.mjs` 的 `parseArgs`/`ExportError`/`--help` 结构），参数：`--page <id>`（必填）、`--db <path>`、`--format json|md`（默认 `json`）、`--out <path>`（缺省 stdout，写文件后 stdout 只打一行摘要）、`--select <list>`、`--max-bytes <n>`/`--max-messages <n>`（默认不设限，按需收紧）、`--help`。
- 默认**只写 stdout**，核心不写文件；`--out` 由壳执行，与 `export-turns.mjs` 一致。
- 与 IPC 共用核心：壳只提供 `{ all }` 适配器 + 参数解析 + 退出码映射（`0` 成功 / `2` 参数非法 / `3` 笔记不存在 / `1` 其他）。
- 不建议修改 `export-turns.mjs` 的既有语义（它是批量/评测用途），只新增文件。

## 5. D5 关联策略

**结论**：以 `companion_log` 消息里的 `requestId` 作为唯一 join 键，批量 `WHERE request_id IN (…)` 反查 `request_inspections`，删除 `'opening'` 与空值，分块（建议 500/块）规避 SQLite 参数上限。

**为什么不是 SQL 里 `JOIN pages`/`LIKE` 扫描**：`request_inspections` 无 `page_id`（`schema.ts:60-75`），任何跨表 JOIN 都要在 SQL 里解析 JSON，慢且不可索引；「先解析消息、再按主键 IN 查」是 O(轮次) 且走主键索引。
**为什么不用 `turn-export.mjs` 的全表 `buildPageIndex`（:113-150）**：那是全量批处理，单笔记导出应避免读全库。

**将来加 `page_id` 列时如何满足 D2**：注册点把该项的 `joinVia` 从 `{ kind: 'requestId' }` 改为 `{ kind: 'page_id' }` —— **只此一处**。同时**必须保留 requestId 回退**：迁移前的老行 `page_id IS NULL` 只能靠 requestId 找到，否则导出会静默丢轮次（本条为硬不变量）。

`relatedTables.page_image_refs` 直接 `WHERE page_id = ?`（`schema.ts:37-43`，唯一已有 `page_id` 的表）。

## 6. D6 安全与规模

**结论**：仅本地、不联网、核心不落盘；超限显式报错而非静默截断。

- **不联网**：核心不 `import` `net`/`http`/`fetch`；无遥测。
- **不落盘**：核心返回对象/字符串。写入方：UI → 剪贴板；CLI → `--out` 或 stdout。
- **规模防护**：阈值**由壳注入**，核心不写死。IPC 默认 2 MiB / 5000 条，超限返回 `EXPORT_TOO_LARGE` 并提示「本窗口无法复制；可用命令行导出」；CLI 默认**不设限**（超限笔记必须能从命令行完整导出），可用 `--max-bytes`/`--max-messages` 显式收紧。不得出现「同一份库两个出口都导不出」。
- **图片只留引用**：输出 `tap-image://<imageId>` 形式 ID，绝不内联 base64、绝不写磁盘绝对路径；`page_images.file_name` 若可能是路径则只保留 `id`/`mime`/`byte_length`（实现时确认 `page-images.ts` 的存储语义）。
- **不得包含清单**：① API 密钥/凭据（settings、provider 配置）② 其他笔记的任何行 ③ 数据库文件绝对路径/用户目录/主机名 ④ 系统提示中的内部文件路径 ⑤ FTS 内部行（`pages_fts`）⑥ 子笔记正文（只留 `parent_page_id` 数字）。

## 7. D7 错误与降级

**结论**：核心**永不抛出可预期异常**；所有异常情形落 `diagnostics` 或返回错误码，进程不崩。

| 情形                                     | 表现                                                                                               |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `pageId` 非正整数（`0/-1/1.5/'3'/null`） | `{ ok: false, errorCode: 'INVALID_PAGE_ID' }`；CLI 退出码 2                                        |
| 笔记不存在                               | `{ ok: false, errorCode: 'PAGE_NOT_FOUND' }`；CLI 退出码 3                                         |
| `companion_log` 为 `null`/空             | `messages: []`，`degraded: "missing"`                                                              |
| `companion_log` 非法 JSON                | `messages: []`，`degraded: "invalid-json"`，`rawExcerpt` 保留前 N 字节（建议 2 KiB）               |
| 某轮 `inspection` 缺失                   | 该 `turn` 仍输出，`inspection: null`，`requestMessages: []`，`diagnostics` 加 `MISSING_INSPECTION` |
| 消息无 `requestId` 或是 `'opening'`      | 只出现在 `conversation.messages`，不生成 `turn`，记 `MISSING_REQUEST_ID`（`'opening'` 不记）       |
| `inspection.messages` 非法 JSON          | `requestMessages: []` + `INVALID_REQUEST_MESSAGES`                                                 |
| 序列化超限（仅壳设了阈值时）             | `EXPORT_TOO_LARGE`（D6）；IPC 提示改用命令行，CLI 默认不设限                                       |
| 未知/编程错误                            | 壳捕获 → `EXPORT_FAILED`，`console.error` 记录，IPC 不 reject                                      |

## 8. D8 验收与测试策略

标 **[真实]** = 必须由真实入口驱动（真实 sqlite / 真实 IPC handler / 真实 CLI 进程 / 真实组件挂载）；**[静态]** = 只可静态推断。

1. **[真实 IPC]** 已知 `pageId` → `ok: true`，`bundle.noteId === pageId`，`bundle.note.body` 与 `pages:get` 一致。
2. **[真实 IPC]** `pageId ∈ {0, -1, 1.5, '3', null}` → `INVALID_PAGE_ID`，进程不崩。
3. **[真实 IPC]** 不存在 ID → `PAGE_NOT_FOUND`。
4. **[真实 CLI 进程]** `node tools/prompts/export-note.mjs --page <id>` → 退出码 0，stdout 可 `JSON.parse`，且与 IPC 出口在 `note`/`conversation`/`turns` 上深相等（同一 db）。
5. **[真实 CLI 进程]** `--page` 缺失或非法 → 退出码 2 + stderr 提示，stdout 无 JSON。
6. **[真实组件事件]** 卡片头点击复制 → `navigator.clipboard.writeText` 被调用且实参含该 `noteId`（spy 剪贴板 + 触发真实 click）。
7. **[真实 IPC]** 临时 db 执行 `ALTER TABLE pages ADD COLUMN probe_col TEXT` 后，`bundle.note.probe_col` 自动出现，**导出代码零改动**。
8. **[真实 IPC]** 临时 db 建 `page_probe(page_id INTEGER, x TEXT)` 并在注册点登记后，`bundle.relatedTables.page_probe` 出现该行，证明 ④ 只需 1 处改动。
9. **[真实 IPC]** 超限构造 → `EXPORT_TOO_LARGE`，不 hang。
10. **[真实 CLI 进程]** 对真实 db 输出做禁词扫描：不含密钥字段名/绝对路径/其他 `pageId` 的主体内容。
11. **[静态]** 核心 `.mjs` 的 import 图中无 `electron`/`fs`/`node:sqlite`/`clipboard`/`net`。
12. **[静态]** `src/shared/note-export.ts` 无 runtime 逻辑；renderer 侧未 import `src/main/`。

**禁止**：不得用「自写的镜像脚本」重实现一遍导出逻辑来证明结果可复现（那只是同义反复）；除纯格式化单测外，不得只 mock 仓储而不走真实 sqlite。第 7、8 条必须用真实 handler + 真实临时 db 驱动。

## 9. D9 风险与「实现时决定」

| 事项                          | 约束                                                                                                                                                         |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `NoteEditor.vue` 真实路径冲突 | 实现前先 `ls`/glob 定位；两个候选路径都不得盲改                                                                                                              |
| Markdown 标题层级             | 建议 `#` 笔记 / `##` 对话 / `###` 轮次；层级不超过 h4，不得输出 HTML 标签                                                                                    |
| 剪贴板降级                    | 优先 `navigator.clipboard.writeText`；失败降级为「展示只读文本框 + 手动全选」，**不为剪贴板新增 main 端 IPC**                                                |
| 字段命名                      | 透传区 snake_case、契约区 camelCase，刻意混合，需注释                                                                                                        |
| 时间字段类型不统一            | `pages.created_at` 是 TIMESTAMP 字符串，`request_inspections.created_at` 是 INTEGER 毫秒（`schema.ts:73`）。**透传不归一化**，在契约文档写明让消费方自行判断 |
| `.mjs` 打包                   | 需确认 forge/vite 是否把 `src/main/note-export/*.mjs` 打进产物；若不行则改用 `.js`（同款零依赖）                                                             |
| `schemaVersion` 语义漂移      | 只在破坏性变更时递增；additive 递增会误导消费方                                                                                                              |
| IPC 结构化克隆成本            | 上限 2 MiB 下可接受；超限走 `EXPORT_TOO_LARGE`                                                                                                               |
| 排序确定性                    | `turns` 按消息出现顺序；`relatedTables` 内按该表主键排序，保证同 db 多次导出稳定（除 `exportedAt`）                                                          |

## 10. 任务拆分建议

| #   | 子任务                                               | 落点                                                                      | 依赖       |
| --- | ---------------------------------------------------- | ------------------------------------------------------------------------- | ---------- |
| T1  | 契约类型 + 常量                                      | `src/shared/note-export.ts`（仅类型）、`PAGE_CHANNELS.export`             | —          |
| T2  | 注册点 + 纯核心（assemble/plan/render/run）+ `.d.ts` | `src/main/note-export/`                                                   | T1         |
| T3  | main 服务薄壳 + IPC handler + 结果类型               | `src/main/services/note-export.ts`、`src/main/ipc/pages.ts`               | T2, T1     |
| T4  | preload 白名单 + renderer api                        | `src/preload.ts`、`src/shared/pages.ts`（Bridge）、`src/api/tap-along.ts` | T3         |
| T5  | UI：卡片头 + 编辑态 的「复制 ID / 复制全文」         | `PageCard`、`NoteEditor`（先定位路径）                                    | T4         |
| T6  | CLI `--page` 出口                                    | `tools/prompts/export-note.mjs`                                           | T2         |
| T7  | 验收 D8 第 1–12 条                                   | 测试落点由验证者定                                                        | T3, T5, T6 |

T2 是唯一有接口风险的子任务；T3–T6 都是薄壳，应保持「零业务逻辑」。
