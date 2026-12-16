import type {
  PageSnapshot,
  TeacherAskPayload,
  TeacherCancelPayload,
  TeacherCancelResult,
  TeacherChunkEvent,
  TeacherDoneEvent,
  TeacherMaintenancePayload,
  TeacherResumePayload,
  TeacherStartResult,
} from '../../shared/pages.ts';
import {
  extractContentKeyword,
  resolveMockReplyLanguage,
  type ReplyLanguage,
} from '../../shared/conversation-language.ts';
import {
  CLOSE_ROUND_LIMIT,
  hasCloseIntent,
} from '../../shared/close-intent.ts';
import { translateFixedMessage } from '../../i18n/fixed-messages.ts';
import type { PagesRepository, RetrievalPage } from '../db/pages.ts';
import type { CompressedPagePrompt } from '../prompts/index.ts';
import { hasGuidanceSessionNotes } from '../prompts/teacher-context.ts';
import type { ResearchEvidence } from '../../shared/search.ts';
import {
  GUIDANCE_RELATED_NOTE_EXCERPT_LIMIT,
  TEACHER_RECENT_NOTES_FALLBACK_LIMIT,
  type GuidanceRelatedNote,
} from '../../shared/guidance.ts';
import {
  getTeacherFailureCode,
  ProviderRequestError,
} from './model-teacher.ts';
import { sanitizeCitations } from './citations.ts';
import type { ResearchRoute } from './intent-router.ts';
import type { ResearchCoordinator } from './research.ts';
import { SearchError } from './web-search.ts';

export interface TeacherGeneratorInput {
  requestId?: string;
  page: PageSnapshot;
  userText: string;
  replyLanguage: ReplyLanguage;
  contextPage?: PageSnapshot;
  compressedPages?: CompressedPagePrompt[];
  maintenanceKind?: 'edit' | 'append';
  research?: ResearchEvidence[];
  /** guidance 建议为空时的最近笔记兜底；由服务层取数后传入。 */
  recentNotes?: GuidanceRelatedNote[];
  signal?: AbortSignal;
}

export type TeacherGenerator = (
  input: TeacherGeneratorInput,
) => AsyncIterable<string>;

export interface TeacherStartOutcome {
  result: TeacherStartResult;
  completion?: Promise<TeacherDoneEvent>;
}

type TeacherEventEmitter = (
  event: TeacherChunkEvent | TeacherDoneEvent,
) => void;

interface ActiveTeacherRequest {
  controller: AbortController;
}

type TeacherRepository = Pick<
  PagesRepository,
  | 'beginTeacherTurn'
  | 'completeTeacherTurn'
  | 'findById'
  | 'appendTeacherPrompt'
> &
  Partial<
    Pick<
      PagesRepository,
      | 'listClosedDescendantBodies'
      | 'listRecentPagesForRetrieval'
      | 'completeResearchAnswer'
    >
  >;

const wait = (duration: number) =>
  new Promise((resolve) => setTimeout(resolve, duration));

const throwIfCancelled = (signal: AbortSignal) => {
  if (signal.aborted) {
    throw new Error('老师请求已取消');
  }
};

const shouldSuggestClose = (page: PageSnapshot, userText: string) =>
  hasCloseIntent(userText) || page.teachingRoundCount >= CLOSE_ROUND_LIMIT;

/** 用户表示「不知道 / 不懂 / 说不上来」的文本特征：拆步回应，而不是换话题。 */
const STUCK_INTENT_PATTERN =
  /(不知道|不懂|不太懂|搞不懂|看不懂|听不懂|不明白|没明白|没看懂|不理解|说不上来|没想清楚|没思路|没头绪|no idea|don't understand|not sure)/i;

/**
 * 把最近页映射成教学轮次的兜底笔记：纯函数，无 db 运行时依赖。
 * 按传入顺序（数据库最近顺序）取前 limit 条，跳过排除集合命中的页
 * （如已作为 closed_context 注入时间线的 compressedPages，避免同一正文
 * 两次进提示词）、过滤正文空白的项并按页去重；
 * 截断口径与 guidance 写入端一致（正文 trim 后截到摘录上限）。
 */
export const toRecentFallbackNotes = (
  pages: RetrievalPage[],
  limit = TEACHER_RECENT_NOTES_FALLBACK_LIMIT,
  excludePageIds: ReadonlySet<number> = new Set(),
): GuidanceRelatedNote[] => {
  const notes: GuidanceRelatedNote[] = [];
  const seen = new Set<number>();

  for (const page of pages) {
    if (notes.length >= limit) {
      break;
    }

    const excerpt = page.body
      .trim()
      .slice(0, GUIDANCE_RELATED_NOTE_EXCERPT_LIMIT);

    if (excludePageIds.has(page.id) || seen.has(page.id) || !excerpt) {
      continue;
    }

    seen.add(page.id);
    notes.push({
      pageId: page.id,
      title: page.title,
      source: page.source,
      excerpt,
    });
  }

  return notes;
};

const parseTeacherCancelPayload = (
  payload: unknown,
): TeacherCancelPayload | null => {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return null;
  }

  const input = payload as Partial<TeacherCancelPayload>;

  if (typeof input.requestId !== 'string' || !input.requestId.trim()) {
    return null;
  }

  return { requestId: input.requestId.trim() };
};

const parseTeacherPayload = (payload: unknown): TeacherAskPayload | null => {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return null;
  }

  const input = payload as Partial<TeacherAskPayload>;

  if (
    !Number.isInteger(input.pageId) ||
    (input.pageId ?? 0) <= 0 ||
    typeof input.userText !== 'string' ||
    !input.userText.trim() ||
    typeof input.requestId !== 'string' ||
    !input.requestId.trim()
  ) {
    return null;
  }

  return {
    pageId: input.pageId as number,
    userText: input.userText.trim(),
    requestId: input.requestId.trim(),
    ...(input.skipResearch === true ? { skipResearch: true } : {}),
  };
};

const parseResumePayload = (payload: unknown): TeacherResumePayload | null => {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return null;
  }

  const input = payload as Partial<TeacherResumePayload>;

  if (
    !Number.isInteger(input.targetPageId) ||
    (input.targetPageId ?? 0) <= 0 ||
    !Number.isInteger(input.contextPageId) ||
    (input.contextPageId ?? 0) <= 0 ||
    input.targetPageId === input.contextPageId ||
    typeof input.requestId !== 'string' ||
    !input.requestId.trim()
  ) {
    return null;
  }

  return {
    targetPageId: input.targetPageId as number,
    contextPageId: input.contextPageId as number,
    requestId: input.requestId.trim(),
  };
};

const parseMaintenancePayload = (
  payload: unknown,
): TeacherMaintenancePayload | null => {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return null;
  }

  const input = payload as Partial<TeacherMaintenancePayload>;

  if (
    !Number.isInteger(input.pageId) ||
    (input.pageId ?? 0) <= 0 ||
    (input.kind !== 'edit' && input.kind !== 'append') ||
    typeof input.triggerText !== 'string' ||
    !input.triggerText.trim() ||
    typeof input.requestId !== 'string' ||
    !input.requestId.trim()
  ) {
    return null;
  }

  return {
    pageId: input.pageId as number,
    kind: input.kind,
    triggerText: input.triggerText.trim(),
    requestId: input.requestId.trim(),
  };
};

export const createOpeningTeacherMessage = (body: string) => {
  const replyLanguage = resolveMockReplyLanguage(body);

  return translateFixedMessage(replyLanguage, 'teacherFallback.firstQuestion', {
    keyword: extractContentKeyword(body, replyLanguage),
  });
};

const createMockReply = (
  page: PageSnapshot,
  userText: string,
  replyLanguage: ReplyLanguage,
  contextPage?: PageSnapshot,
  maintenanceKind?: 'edit' | 'append',
) => {
  const keyword = extractContentKeyword(page.body, replyLanguage);

  if (contextPage) {
    const contextKeywordLanguage = resolveMockReplyLanguage(contextPage.body);
    const targetKeywordLanguage = resolveMockReplyLanguage(page.body);

    return {
      text: translateFixedMessage(
        replyLanguage,
        'teacherFallback.resumeWithContext',
        {
          contextTitle: contextPage.title,
          contextKeyword: extractContentKeyword(
            contextPage.body,
            contextKeywordLanguage,
          ),
          targetKeyword: extractContentKeyword(
            page.body,
            targetKeywordLanguage,
          ),
        },
      ),
      suggestClose: false,
    };
  }

  if (maintenanceKind) {
    if (shouldSuggestClose(page, userText)) {
      return {
        text: translateFixedMessage(
          replyLanguage,
          'teacherFallback.suggestCloseAfterMaintain',
        ),
        suggestClose: true,
      };
    }

    return {
      text:
        maintenanceKind === 'append'
          ? translateFixedMessage(
              replyLanguage,
              'teacherFallback.afterAppend',
              {
                question: translateFixedMessage(
                  replyLanguage,
                  'teacherFallback.activeOrDriven',
                ),
              },
            )
          : translateFixedMessage(replyLanguage, 'teacherFallback.afterEdit', {
              keyword,
            }),
      suggestClose: false,
    };
  }

  if (shouldSuggestClose(page, userText)) {
    return {
      text: translateFixedMessage(
        replyLanguage,
        'teacherFallback.suggestCloseInTalk',
      ),
      suggestClose: true,
    };
  }

  // 与真人链路同契约：用户说「不知道 / 不懂」时不换新话题，
  // 把当前念头拆小一步，等用户接得住再继续。
  if (STUCK_INTENT_PATTERN.test(userText)) {
    return {
      text: translateFixedMessage(
        replyLanguage,
        'teacherFallback.stuckBreakDown',
        {
          keyword,
        },
      ),
      suggestClose: false,
    };
  }

  // 与真人链路同契约：先对用户输入做 1 句实质回应，再至多追问 1 次；
  // 追问始终锚定当前念头，用户表达收住意图之前不换话题。
  const substantiveEcho = translateFixedMessage(
    replyLanguage,
    'teacherFallback.substantiveEcho',
    {
      userKeyword: extractContentKeyword(userText, replyLanguage),
      keyword,
    },
  );
  const followUp = translateFixedMessage(
    replyLanguage,
    'teacherFallback.followUp',
    {
      keyword,
      optionA: replyLanguage === 'en' ? 'task-driven' : '任务牵引',
      optionB: replyLanguage === 'en' ? 'your own choice' : '你主动分配',
    },
  );

  return {
    text: `${substantiveEcho}${replyLanguage === 'en' ? ' ' : ''}${followUp}`,
    suggestClose: false,
  };
};

export const createMockTeacherStream: TeacherGenerator = async function* ({
  page,
  userText,
  replyLanguage,
  contextPage,
  maintenanceKind,
  research,
}) {
  if (research && research.length > 0) {
    throw new ProviderRequestError('PROVIDER_NOT_CONFIGURED');
  }

  const reply = createMockReply(
    page,
    userText,
    replyLanguage,
    contextPage,
    maintenanceKind,
  );
  const characters = Array.from(reply.text);

  for (let index = 0; index < characters.length; index += 3) {
    await wait(70);
    yield characters.slice(index, index + 3).join('');
  }
};

export class TeacherService {
  private readonly activeRequests = new Map<string, ActiveTeacherRequest>();
  private readonly repository: TeacherRepository;
  private readonly generate: TeacherGenerator;
  private readonly research?: ResearchCoordinator;

  constructor(
    repository: TeacherRepository,
    generate: TeacherGenerator = createMockTeacherStream,
    research?: ResearchCoordinator,
  ) {
    this.repository = repository;
    this.generate = generate;
    this.research = research;
  }

  private getCompressedPages(
    pageId: number,
    includeSelf: boolean,
    fallback?: PageSnapshot,
  ): CompressedPagePrompt[] {
    const pages =
      this.repository.listClosedDescendantBodies?.(pageId, includeSelf) ?? [];

    if (pages.length > 0) {
      return pages;
    }

    return fallback
      ? [
          {
            pageId: fallback.id,
            body: fallback.body,
            depth: 0,
            rootPageId: fallback.id,
          },
        ]
      : [];
  }

  cancel(payload: unknown): TeacherCancelResult {
    const input = parseTeacherCancelPayload(payload);

    if (!input) {
      return { ok: false, errorCode: 'TEACHER_INVALID_REQUEST' };
    }

    const active = this.activeRequests.get(input.requestId);

    if (!active) {
      return { ok: true };
    }

    active.controller.abort();
    return { ok: true };
  }

  start(payload: unknown, emit: TeacherEventEmitter): TeacherStartOutcome {
    const input = parseTeacherPayload(payload);

    if (!input) {
      return {
        result: {
          ok: false,
          errorCode: 'TEACHER_INVALID_REQUEST',
        },
      };
    }

    if (this.activeRequests.has(input.requestId)) {
      return {
        result: { ok: true, requestId: input.requestId },
      };
    }

    let page: PageSnapshot | null;

    try {
      page = this.repository.beginTeacherTurn(
        input.pageId,
        input.userText,
        input.requestId,
      );
    } catch (error) {
      console.error('保存老师问答失败：', error);
      return {
        result: {
          ok: false,
          requestId: input.requestId,
          errorCode: 'TEACHER_NO_RESPONSE',
        },
      };
    }

    if (!page) {
      return {
        result: {
          ok: false,
          requestId: input.requestId,
          errorCode: 'TEACHER_PAGE_NOT_FOUND',
        },
      };
    }

    if (
      page.messages.some(
        (message) =>
          message.role === 'teacher' && message.requestId === input.requestId,
      )
    ) {
      return {
        result: { ok: true, requestId: input.requestId },
      };
    }

    let compressedPages: CompressedPagePrompt[];

    try {
      compressedPages = this.getCompressedPages(page.id, false);
    } catch (error) {
      console.error('读取已合上后代页面失败：', error);
      return {
        result: {
          ok: false,
          requestId: input.requestId,
          errorCode: 'TEACHER_NO_RESPONSE',
        },
      };
    }

    const active: ActiveTeacherRequest = { controller: new AbortController() };
    this.activeRequests.set(input.requestId, active);
    const completion = this.streamResponse(
      page,
      input,
      emit,
      active.controller.signal,
      compressedPages,
    ).finally(() => {
      if (this.activeRequests.get(input.requestId) === active) {
        this.activeRequests.delete(input.requestId);
      }
    });

    return {
      result: { ok: true, requestId: input.requestId },
      completion,
    };
  }

  startResume(
    payload: unknown,
    emit: TeacherEventEmitter,
  ): TeacherStartOutcome {
    const input = parseResumePayload(payload);

    if (!input) {
      return {
        result: {
          ok: false,
          errorCode: 'TEACHER_INVALID_REQUEST',
        },
      };
    }

    if (this.activeRequests.has(input.requestId)) {
      return {
        result: { ok: true, requestId: input.requestId },
      };
    }

    let targetPage: PageSnapshot | null;
    let contextPage: PageSnapshot | null;

    try {
      targetPage = this.repository.findById(input.targetPageId);
      contextPage = this.repository.findById(input.contextPageId);
    } catch (error) {
      console.error('读取跨页上下文失败：', error);
      return {
        result: {
          ok: false,
          requestId: input.requestId,
          errorCode: 'TEACHER_NO_RESPONSE',
        },
      };
    }

    if (!targetPage || !contextPage) {
      return {
        result: {
          ok: false,
          requestId: input.requestId,
          errorCode: 'TEACHER_PAGE_NOT_FOUND',
        },
      };
    }

    if (targetPage.status !== 'reading') {
      return {
        result: {
          ok: false,
          requestId: input.requestId,
          errorCode: 'PAGE_CLOSED',
        },
      };
    }

    if (contextPage.status !== 'closed') {
      return {
        result: {
          ok: false,
          requestId: input.requestId,
          errorCode: 'TEACHER_INVALID_REQUEST',
        },
      };
    }

    if (
      targetPage.messages.some(
        (message) =>
          message.role === 'teacher' && message.requestId === input.requestId,
      )
    ) {
      return {
        result: { ok: true, requestId: input.requestId },
      };
    }

    let compressedPages: CompressedPagePrompt[];

    try {
      compressedPages = this.getCompressedPages(
        contextPage.id,
        true,
        contextPage,
      );
    } catch (error) {
      console.error('读取跨页后代正文失败：', error);
      return {
        result: {
          ok: false,
          requestId: input.requestId,
          errorCode: 'TEACHER_NO_RESPONSE',
        },
      };
    }

    const active: ActiveTeacherRequest = { controller: new AbortController() };
    this.activeRequests.set(input.requestId, active);
    const completion = this.streamResume(
      targetPage,
      contextPage,
      input,
      emit,
      active.controller.signal,
      compressedPages,
    ).finally(() => {
      if (this.activeRequests.get(input.requestId) === active) {
        this.activeRequests.delete(input.requestId);
      }
    });

    return {
      result: { ok: true, requestId: input.requestId },
      completion,
    };
  }

  startMaintenance(
    payload: unknown,
    emit: TeacherEventEmitter,
  ): TeacherStartOutcome {
    const input = parseMaintenancePayload(payload);

    if (!input) {
      return {
        result: {
          ok: false,
          errorCode: 'TEACHER_INVALID_REQUEST',
        },
      };
    }

    if (this.activeRequests.has(input.requestId)) {
      return {
        result: { ok: true, requestId: input.requestId },
      };
    }

    let page: PageSnapshot | null;

    try {
      page = this.repository.findById(input.pageId);
    } catch (error) {
      console.error('读取维护页边失败：', error);
      return {
        result: {
          ok: false,
          requestId: input.requestId,
          errorCode: 'TEACHER_NO_RESPONSE',
        },
      };
    }

    if (!page) {
      return {
        result: {
          ok: false,
          requestId: input.requestId,
          errorCode: 'TEACHER_PAGE_NOT_FOUND',
        },
      };
    }

    if (page.status !== 'reading') {
      return {
        result: {
          ok: false,
          requestId: input.requestId,
          errorCode: 'PAGE_CLOSED',
        },
      };
    }

    if (
      page.messages.some(
        (message) =>
          message.role === 'teacher' && message.requestId === input.requestId,
      )
    ) {
      return {
        result: { ok: true, requestId: input.requestId },
      };
    }

    let compressedPages: CompressedPagePrompt[];

    try {
      compressedPages = this.getCompressedPages(page.id, false);
    } catch (error) {
      console.error('读取维护页后代正文失败：', error);
      return {
        result: {
          ok: false,
          requestId: input.requestId,
          errorCode: 'TEACHER_NO_RESPONSE',
        },
      };
    }

    const previousUserTexts = page.messages
      .filter((message) => message.role === 'user')
      .map((message) => message.text);
    const replyLanguage = resolveMockReplyLanguage(input.triggerText, [
      page.body,
      ...previousUserTexts,
    ]);

    const active: ActiveTeacherRequest = { controller: new AbortController() };
    this.activeRequests.set(input.requestId, active);
    const completion = this.streamMaintenance(
      page,
      input,
      replyLanguage,
      emit,
      active.controller.signal,
      compressedPages,
    ).finally(() => {
      if (this.activeRequests.get(input.requestId) === active) {
        this.activeRequests.delete(input.requestId);
      }
    });

    return {
      result: { ok: true, requestId: input.requestId },
      completion,
    };
  }

  private async streamMaintenance(
    page: PageSnapshot,
    input: TeacherMaintenancePayload,
    replyLanguage: ReplyLanguage,
    emit: TeacherEventEmitter,
    signal: AbortSignal,
    compressedPages: CompressedPagePrompt[],
  ): Promise<TeacherDoneEvent> {
    let reply = '';

    try {
      throwIfCancelled(signal);
      for await (const chunk of this.generate({
        requestId: input.requestId,
        page,
        userText: input.triggerText,
        replyLanguage,
        compressedPages,
        maintenanceKind: input.kind,
        signal,
      })) {
        throwIfCancelled(signal);
        if (!chunk) {
          continue;
        }

        reply += chunk;
        emit({
          pageId: page.id,
          requestId: input.requestId,
          chunk,
        });
      }

      throwIfCancelled(signal);
      if (!reply) {
        throw new Error('老师没有返回维护回应');
      }

      const result = this.repository.appendTeacherPrompt(
        page.id,
        reply,
        input.requestId,
      );

      if (!result.ok) {
        throw new Error('保存维护回应失败');
      }

      throwIfCancelled(signal);
      const doneEvent: TeacherDoneEvent = {
        ok: true,
        pageId: page.id,
        requestId: input.requestId,
        reply,
        suggestClose: shouldSuggestClose(page, input.triggerText),
      };
      emit(doneEvent);
      return doneEvent;
    } catch (error) {
      const cancelled = signal.aborted;

      if (!cancelled) {
        console.error('生成维护老师回应失败：', error);
      }

      const failedEvent: TeacherDoneEvent = {
        ok: false,
        pageId: page.id,
        requestId: input.requestId,
        ...(cancelled
          ? { cancelled: true }
          : { errorCode: getTeacherFailureCode(error) }),
      };
      emit(failedEvent);
      return failedEvent;
    }
  }

  private async streamResume(
    targetPage: PageSnapshot,
    contextPage: PageSnapshot,
    input: TeacherResumePayload,
    emit: TeacherEventEmitter,
    signal: AbortSignal,
    compressedPages: CompressedPagePrompt[],
  ): Promise<TeacherDoneEvent> {
    let reply = '';
    const targetUserTexts = targetPage.messages
      .filter((message) => message.role === 'user')
      .map((message) => message.text);
    const latestUserText = targetUserTexts.at(-1) ?? targetPage.body;
    const replyLanguage = resolveMockReplyLanguage(latestUserText, [
      targetPage.body,
      ...targetUserTexts.slice(0, -1),
      ...compressedPages.map((page) => page.body).reverse(),
    ]);

    try {
      throwIfCancelled(signal);
      for await (const chunk of this.generate({
        requestId: input.requestId,
        page: targetPage,
        contextPage,
        userText: latestUserText,
        replyLanguage,
        compressedPages,
        signal,
      })) {
        throwIfCancelled(signal);
        if (!chunk) {
          continue;
        }

        reply += chunk;
        emit({
          pageId: targetPage.id,
          requestId: input.requestId,
          chunk,
        });
      }

      throwIfCancelled(signal);
      if (!reply) {
        throw new Error('老师没有返回跨页问题');
      }

      const result = this.repository.appendTeacherPrompt(
        targetPage.id,
        reply,
        input.requestId,
      );

      if (!result.ok) {
        throw new Error('保存跨页问题失败');
      }

      throwIfCancelled(signal);
      const doneEvent: TeacherDoneEvent = {
        ok: true,
        pageId: targetPage.id,
        requestId: input.requestId,
        reply,
        suggestClose: false,
      };
      emit(doneEvent);
      return doneEvent;
    } catch (error) {
      const cancelled = signal.aborted;

      if (!cancelled) {
        console.error('生成跨页老师问题失败：', error);
      }

      const failedEvent: TeacherDoneEvent = {
        ok: false,
        pageId: targetPage.id,
        requestId: input.requestId,
        ...(cancelled
          ? { cancelled: true }
          : { errorCode: getTeacherFailureCode(error) }),
      };
      emit(failedEvent);
      return failedEvent;
    }
  }

  private async streamResearch(
    page: PageSnapshot,
    input: TeacherAskPayload,
    route: ResearchRoute,
    research: ResearchCoordinator,
    emit: TeacherEventEmitter,
    signal: AbortSignal,
    compressedPages: CompressedPagePrompt[],
  ): Promise<TeacherDoneEvent> {
    let reply = '';
    const previousUserTexts = page.messages
      .filter(
        (message) =>
          message.role === 'user' && message.requestId !== input.requestId,
      )
      .map((message) => message.text);
    const replyLanguage = resolveMockReplyLanguage(
      input.userText,
      previousUserTexts,
    );

    try {
      throwIfCancelled(signal);
      const evidence = await research.search({
        queries: route.queries,
        signal,
      });
      throwIfCancelled(signal);

      if (evidence.length === 0) {
        throw new SearchError('RESEARCH_NO_EVIDENCE');
      }

      for await (const chunk of this.generate({
        requestId: input.requestId,
        page,
        userText: input.userText,
        replyLanguage,
        compressedPages,
        research: evidence,
        signal,
      })) {
        throwIfCancelled(signal);
        if (!chunk) {
          continue;
        }

        reply += chunk;
        emit({
          pageId: input.pageId,
          requestId: input.requestId,
          chunk,
        });
      }

      throwIfCancelled(signal);
      if (!reply) {
        throw new Error('联网回答为空');
      }

      const citation = sanitizeCitations(reply, evidence);

      if (!citation.reply.trim()) {
        throw new Error('联网回答没有可展示内容');
      }

      const updatedPage = this.repository.completeResearchAnswer?.(
        input.pageId,
        citation.reply,
        citation.sources,
        input.requestId,
      );

      if (!updatedPage) {
        throw new Error('保存联网回答后无法读取页边');
      }

      throwIfCancelled(signal);
      const doneEvent: TeacherDoneEvent = {
        ok: true,
        pageId: input.pageId,
        requestId: input.requestId,
        reply: citation.reply,
        suggestClose: false,
        mode: 'answer',
        sources: citation.sources,
        citationStatus: citation.citationStatus,
      };
      emit(doneEvent);
      return doneEvent;
    } catch (error) {
      const cancelled = signal.aborted;

      if (!cancelled) {
        console.error('生成联网回答失败：', error);
      }

      const failedEvent: TeacherDoneEvent = {
        ok: false,
        pageId: input.pageId,
        requestId: input.requestId,
        ...(cancelled
          ? { cancelled: true }
          : {
              errorCode:
                error instanceof SearchError
                  ? error.errorCode
                  : getTeacherFailureCode(error),
            }),
      };
      emit(failedEvent);
      return failedEvent;
    }
  }

  private async streamResponse(
    page: PageSnapshot,
    input: TeacherAskPayload,
    emit: TeacherEventEmitter,
    signal: AbortSignal,
    compressedPages: CompressedPagePrompt[],
  ): Promise<TeacherDoneEvent> {
    let reply = '';
    const previousUserTexts = page.messages
      .filter(
        (message) =>
          message.role === 'user' && message.requestId !== input.requestId,
      )
      .map((message) => message.text);
    const replyLanguage = resolveMockReplyLanguage(
      input.userText,
      previousUserTexts,
    );
    let route: ResearchRoute = { mode: 'reflect', queries: [] };
    const research = this.research;

    if (research && !input.skipResearch) {
      try {
        route = await research.route({
          page,
          userText: input.userText,
          signal,
        });
      } catch (error) {
        if (signal.aborted) {
          const cancelledEvent: TeacherDoneEvent = {
            ok: false,
            pageId: input.pageId,
            requestId: input.requestId,
            cancelled: true,
          };
          emit(cancelledEvent);
          return cancelledEvent;
        }

        if (
          !(error instanceof ProviderRequestError) ||
          error.errorCode !== 'PROVIDER_NOT_CONFIGURED'
        ) {
          console.error('判断是否需要联网失败：', error);
        }
      }
    }

    if (route.mode === 'research' && research && !input.skipResearch) {
      return this.streamResearch(
        page,
        input,
        route,
        research,
        emit,
        signal,
        compressedPages,
      );
    }

    // 兜底是增益上下文：guidance 建议为空时才取最近笔记，取数失败软失败
    // （记日志、本轮照常），区别于 compressedPages 的硬失败。
    let recentNotes: GuidanceRelatedNote[] | undefined;

    if (!hasGuidanceSessionNotes(page)) {
      // 已作为 closed_context 注入时间线的页不再进兜底，避免同一正文
      // 两次进提示词；compressedPages 不可用时集合为空，排除自然不生效。
      const compressedPageIds = new Set(
        compressedPages.map((compressedPage) => compressedPage.pageId),
      );

      try {
        recentNotes = toRecentFallbackNotes(
          this.repository.listRecentPagesForRetrieval?.(
            input.pageId,
            TEACHER_RECENT_NOTES_FALLBACK_LIMIT,
          ) ?? [],
          TEACHER_RECENT_NOTES_FALLBACK_LIMIT,
          compressedPageIds,
        );
      } catch (error) {
        console.error('读取最近笔记兜底失败：', error);
      }
    }

    try {
      throwIfCancelled(signal);
      for await (const chunk of this.generate({
        requestId: input.requestId,
        page,
        userText: input.userText,
        replyLanguage,
        compressedPages,
        ...(recentNotes?.length ? { recentNotes } : {}),
        signal,
      })) {
        throwIfCancelled(signal);
        if (!chunk) {
          continue;
        }

        reply += chunk;
        emit({
          pageId: input.pageId,
          requestId: input.requestId,
          chunk,
        });
      }

      throwIfCancelled(signal);
      if (!reply) {
        throw new Error('老师没有返回内容');
      }

      const suggestClose = shouldSuggestClose(page, input.userText);
      const updatedPage = this.repository.completeTeacherTurn(
        input.pageId,
        reply,
        suggestClose,
        input.requestId,
      );

      if (!updatedPage) {
        throw new Error('保存老师回应后无法读取页边');
      }

      throwIfCancelled(signal);
      const doneEvent: TeacherDoneEvent = {
        ok: true,
        pageId: input.pageId,
        requestId: input.requestId,
        reply,
        suggestClose,
        ...(input.skipResearch ? { researchSkipped: true } : {}),
      };
      emit(doneEvent);
      return doneEvent;
    } catch (error) {
      const cancelled = signal.aborted;

      if (!cancelled) {
        console.error('生成老师回应失败：', error);
      }

      const failedEvent: TeacherDoneEvent = {
        ok: false,
        pageId: input.pageId,
        requestId: input.requestId,
        ...(cancelled
          ? { cancelled: true }
          : { errorCode: getTeacherFailureCode(error) }),
      };
      emit(failedEvent);
      return failedEvent;
    }
  }
}
