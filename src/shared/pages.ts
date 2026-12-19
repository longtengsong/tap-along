import type { AppErrorCode } from './errors.ts';
import type { DisciplineRecord } from './discipline.ts';
import type { NoteDoc } from './note-doc.ts';
import type { NoteExportPayload, NoteExportResult } from './note-export.ts';
import type { BackupBridge } from './backup.ts';
import type { ContextBridge } from './context.ts';
import type { GuidanceBridge, GuidanceView } from './guidance.ts';
import type { ImageBridge } from './images.ts';
import type { DeveloperPromptsBridge } from './prompts.ts';
import type { ProviderBridge } from './providers.ts';
import type { SearchBridge, TeacherSource } from './search.ts';
import type { ShellBridge } from './shell.ts';
import type { SettingsBridge } from './settings.ts';

export type PageLifecycleStatus = 'reading' | 'closed';

export type ParseStatus = 'pending' | 'reading' | 'done' | 'failed';

export type PageMessageRole = 'teacher' | 'user' | 'maintenance';

export type PageActionType =
  | 'edited_note'
  | 'appended_note'
  | 'end'
  | 'reopened'
  | 'forked';

export interface PageMessageSnapshot {
  role: PageMessageRole;
  text: string;
  actionType?: PageActionType;
  content?: string;
  /**
   * 分叉锚点记录指向的新页编号。
   * 父页日志中的 forked 记录用它把子页正文定位到用户真正另起一页的时刻。
   */
  childPageId?: number;
  suggestClose?: boolean;
  requestId?: string;
  createdAt?: number;
  mode?: 'answer';
  sources?: TeacherSource[];
}

export interface PageSnapshot {
  id: number;
  /**
   * 另起这一页时所在的父页编号；从应用最外层新建的页面为空。
   * 重启后前端沿这条链恢复 A → B → C 的阅读页叠。
   */
  parentPageId?: number | null;
  title: string;
  /** 手动编辑过的标题不会被自动生成覆盖。 */
  titleSource?: 'model' | 'user';
  body: string;
  /** 富文本文档；旧页面没有，按纯文本显示。 */
  doc?: NoteDoc;
  source: string;
  status: PageLifecycleStatus;
  parseStatus: ParseStatus;
  teachingRoundCount: number;
  messages: PageMessageSnapshot[];
  guidance?: GuidanceView;
}

export interface SavePagePayload {
  doc?: NoteDoc;
  /** 旧客户端/测试兼容；有 doc 时主进程优先 doc。 */
  body?: string;
  source: string;
  parentPageId?: number;
}

export interface AppendPagePayload {
  pageId: number;
  content: string;
  requestId: string;
}

export interface EditPagePayload {
  pageId: number;
  doc?: NoteDoc;
  /** 旧客户端/测试兼容；有 doc 时主进程优先 doc。 */
  body?: string;
  requestId: string;
}

export interface ClosePagePayload {
  pageId: number;
  requestId: string;
}

export interface ListPagesPayload {
  limit?: number;
}

export interface PageOperationResult {
  ok: boolean;
  page?: PageSnapshot;
  errorCode?: AppErrorCode;
}

export interface PageListResult {
  ok: boolean;
  pages?: PageSnapshot[];
  errorCode?: AppErrorCode;
}

export interface PageClearAllResult {
  ok: boolean;
  cleared?: number;
  errorCode?: AppErrorCode;
}

export const PAGE_CHANNELS = {
  save: 'pages:save',
  get: 'pages:get',
  export: 'pages:export',
  list: 'pages:list',
  listClosed: 'pages:list-closed',
  append: 'pages:append',
  edit: 'pages:edit',
  close: 'pages:close',
  clearAll: 'pages:clear-all',
} as const;

export const TITLE_CHANNELS = {
  updated: 'title:updated',
  generate: 'title:generate',
  update: 'title:update',
} as const;

export interface PageTitleUpdatedEvent {
  pageId: number;
  title: string;
}

export interface GeneratePageTitlePayload {
  pageId: number;
}

export interface GeneratePageTitleResult {
  ok: boolean;
  title?: string;
  errorCode?: AppErrorCode;
}

export interface UpdatePageTitlePayload {
  pageId: number;
  title: string;
}

export interface UpdatePageTitleResult {
  ok: boolean;
  title?: string;
  errorCode?: AppErrorCode;
}

export interface TeacherAskPayload {
  pageId: number;
  userText: string;
  requestId: string;
  /** 用户放弃检索后，本轮直接用模型已有知识回答。 */
  skipResearch?: boolean;
}

export interface TeacherResumePayload {
  targetPageId: number;
  contextPageId: number;
  requestId: string;
}

export interface TeacherMaintenancePayload {
  pageId: number;
  kind: 'edit' | 'append';
  triggerText: string;
  requestId: string;
}

export interface TeacherStartResult {
  ok: boolean;
  requestId?: string;
  errorCode?: AppErrorCode;
}

export interface TeacherChunkEvent {
  pageId: number;
  requestId: string;
  chunk: string;
}

export interface TeacherDoneEvent {
  ok: boolean;
  pageId: number;
  requestId: string;
  reply?: string;
  suggestClose?: boolean;
  errorCode?: AppErrorCode;
  cancelled?: boolean;
  mode?: 'reflect' | 'answer';
  sources?: TeacherSource[];
  citationStatus?: 'cited' | 'uncited';
  /** 本轮未联网，回答只基于模型已有知识。 */
  researchSkipped?: boolean;
}

export interface TeacherCancelPayload {
  requestId: string;
}

export interface TeacherCancelResult {
  ok: boolean;
  errorCode?: AppErrorCode;
}

export type TeacherRequestInspectionStatus = 'sent' | 'failed' | 'fallback';

export interface TeacherRequestInspectionMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface TeacherRequestInspection {
  requestId: string;
  status: TeacherRequestInspectionStatus;
  providerId?: string;
  model?: string;
  messages: TeacherRequestInspectionMessage[];
  createdAt: number;
  errorCode?: AppErrorCode;
  /** 模型正常结束后回写的完整回复。 */
  reply?: string;
  /** 从发出请求到读完最后一块内容的耗时。 */
  latencyMs?: number;
  /** 请求实际使用的 Prompt 版本。 */
  promptVersion?: string;
  /** 当前生效 Prompt 目录的内容指纹，用于区分开发者改动。 */
  promptHash?: string;
  /** 请求实际使用的温度。 */
  temperature?: number;
  /** 教师纪律裁决字段（技术方案 §9.2；渲染层不识别即忽略）。 */
  discipline?: DisciplineRecord;
}

export interface TeacherRequestInspectionResult {
  ok: boolean;
  request?: TeacherRequestInspection;
  errorCode?: AppErrorCode;
}

export const TEACHER_CHANNELS = {
  ask: 'teacher:ask',
  resume: 'teacher:resume',
  maintenance: 'teacher:maintenance',
  cancel: 'teacher:cancel',
  chunk: 'teacher:chunk',
  done: 'teacher:done',
  inspectRequest: 'teacher:inspect-request',
} as const;

export interface TapAlongBridge
  extends
    ProviderBridge,
    ContextBridge,
    BackupBridge,
    SettingsBridge,
    DeveloperPromptsBridge,
    GuidanceBridge,
    ImageBridge,
    SearchBridge,
    ShellBridge {
  savePage?: (payload: SavePagePayload) => Promise<PageOperationResult>;
  getPage?: (pageId: number) => Promise<PageOperationResult>;
  exportNote?: (payload: NoteExportPayload) => Promise<NoteExportResult>;
  listPages?: (payload: ListPagesPayload) => Promise<PageListResult>;
  listClosedPages?: (payload: ListPagesPayload) => Promise<PageListResult>;
  editPage?: (payload: EditPagePayload) => Promise<PageOperationResult>;
  appendPage?: (payload: AppendPagePayload) => Promise<PageOperationResult>;
  closePage?: (payload: ClosePagePayload) => Promise<PageOperationResult>;
  clearAllPages?: () => Promise<PageClearAllResult>;
  onPageTitleUpdated?: (
    callback: (event: PageTitleUpdatedEvent) => void,
  ) => () => void;
  generatePageTitle?: (
    payload: GeneratePageTitlePayload,
  ) => Promise<GeneratePageTitleResult>;
  updatePageTitle?: (
    payload: UpdatePageTitlePayload,
  ) => Promise<UpdatePageTitleResult>;
  askTeacher?: (payload: TeacherAskPayload) => Promise<TeacherStartResult>;
  resumeTeacher?: (
    payload: TeacherResumePayload,
  ) => Promise<TeacherStartResult>;
  maintainTeacher?: (
    payload: TeacherMaintenancePayload,
  ) => Promise<TeacherStartResult>;
  cancelTeacher?: (
    payload: TeacherCancelPayload,
  ) => Promise<TeacherCancelResult>;
  onTeacherChunk?: (callback: (event: TeacherChunkEvent) => void) => () => void;
  onTeacherDone?: (callback: (event: TeacherDoneEvent) => void) => () => void;
  inspectTeacherRequest?: (
    requestId: string,
  ) => Promise<TeacherRequestInspectionResult>;
}
