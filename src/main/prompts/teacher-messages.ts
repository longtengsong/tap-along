import type { PageSnapshot } from '../../shared/pages.ts';
import type { ResearchEvidence } from '../../shared/search.ts';
import type { PromptCatalogValues } from '../../shared/prompts.ts';
import type { GuidanceRelatedNote } from '../../shared/guidance.ts';
import { PROMPT_CATALOG } from './catalog.ts';
import { escapePromptData } from './teacher-context.ts';
import { buildResearchMessages } from './research.ts';
import {
  buildCompressedPageContext,
  buildCurrentPageContext,
  buildPageImagesMessage,
  buildRecentNotesFallbackContext,
  buildSessionNotesContext,
  buildResumePageContext,
  toPageMessages,
  toTimelineMessages,
  type ChatMessage,
  type CompressedPagePrompt,
} from './teacher-context.ts';

export interface DisciplineTurnInput {
  /** 开场问题；null ⇒ 省略 goalPreamble。 */
  sessionGoal: string | null;
  /** 非默认动作的回合指令（渲染后）；默认推进轮为 null。 */
  instruction: string | null;
  /** 违例重试时追加的说明。 */
  retryNote?: string;
}

export interface TeacherPromptInput {
  page: PageSnapshot;
  userText: string;
  contextPage?: PageSnapshot;
  compressedPages?: CompressedPagePrompt[];
  maintenanceKind?: 'edit' | 'append';
  research?: ResearchEvidence[];
  /** guidance 建议为空时的最近笔记兜底；会话背景非空时整体忽略。 */
  recentNotes?: GuidanceRelatedNote[];
  /** 纪律回合指令（ask 模式注入消息末尾；resume/maintenance/research 不消费）。 */
  discipline?: DisciplineTurnInput;
}

const normalizeCompressedPages = (pages: CompressedPagePrompt[]) => {
  const seen = new Set<number>();

  return [...pages]
    .filter(
      (page) =>
        Number.isInteger(page.pageId) && page.pageId > 0 && page.body.trim(),
    )
    .sort(
      (left, right) => left.depth - right.depth || left.pageId - right.pageId,
    )
    .filter((page) => {
      if (seen.has(page.pageId)) {
        return false;
      }

      seen.add(page.pageId);
      return true;
    });
};

const toSystemMessage = (content: string): ChatMessage[] =>
  content.trim() ? [{ role: 'system', content }] : [];

const buildSessionNotes = (page: PageSnapshot): ChatMessage[] => {
  const notes = buildSessionNotesContext(page);

  return notes ? [notes] : [];
};

const buildRecentNotesFallback = (
  notes?: GuidanceRelatedNote[],
): ChatMessage[] => {
  const context = notes ? buildRecentNotesFallbackContext(notes) : undefined;

  return context ? [context] : [];
};

const buildCompressedContextPolicy = (
  pages: CompressedPagePrompt[],
  promptCatalog: PromptCatalogValues,
) =>
  pages.length === 0
    ? []
    : toSystemMessage(promptCatalog.teacher.compressedContextPolicy);

const renderCompressedPage = (
  page: CompressedPagePrompt,
  promptCatalog: PromptCatalogValues,
): ChatMessage => ({
  role: 'system',
  content: buildCompressedPageContext(page, promptCatalog),
});

const buildTimeline = (
  page: PageSnapshot,
  compressedPages: CompressedPagePrompt[],
  promptCatalog: PromptCatalogValues,
  options: { trailingPlacement?: 'end' | 'beforeLastMessage' } = {},
) =>
  toTimelineMessages(
    page,
    compressedPages,
    (compressedPage) => renderCompressedPage(compressedPage, promptCatalog),
    options,
  );

/**
 * 纪律注入块（技术方案 §6.3）：goalPreamble＋回合指令＋重试说明拼接为一条
 * system 权威指令，置于用户最新消息之后（对抗轮次稀释）；无内容则不注入。
 */
const buildDisciplineBlock = (
  discipline: DisciplineTurnInput | undefined,
  promptCatalog: PromptCatalogValues,
): string => {
  if (!discipline) {
    return '';
  }

  const goalPreamble = discipline.sessionGoal
    ? promptCatalog.teacher.turnDirectives.goalPreamble.replaceAll(
        // 会话目标是用户内容，注入前转义（与 teacher-context 同款口径）。
        '{{question}}',
        escapePromptData(discipline.sessionGoal),
      )
    : null;
  const retryNote = discipline.retryNote?.trim() ? discipline.retryNote : null;
  const block = [goalPreamble, discipline.instruction, retryNote]
    .filter((part): part is string => Boolean(part && part.trim()))
    .join('\n');

  return block.trim();
};

export const buildTeacherMessages = (
  {
    page,
    userText,
    compressedPages = [],
    recentNotes,
    discipline,
  }: TeacherPromptInput,
  promptCatalog: PromptCatalogValues = PROMPT_CATALOG,
): ChatMessage[] => {
  const normalizedCompressedPages = normalizeCompressedPages(compressedPages);
  const lastHistoryMessage = toPageMessages(page).at(-1);
  const userTextInHistory =
    lastHistoryMessage?.role === 'user' &&
    lastHistoryMessage.content === userText;
  const currentPageImages = buildPageImagesMessage(page, 'the current note');
  const sessionNotes = buildSessionNotes(page);
  const messages: ChatMessage[] = [
    ...toSystemMessage(promptCatalog.teacher.system),
    ...toSystemMessage(promptCatalog.teacher.languagePolicy),
    ...toSystemMessage(promptCatalog.teacher.contextBoundary),
    ...buildCompressedContextPolicy(normalizedCompressedPages, promptCatalog),
    ...toSystemMessage(buildCurrentPageContext(page, promptCatalog)),
    ...(currentPageImages ? [currentPageImages] : []),
    ...sessionNotes,
    ...(sessionNotes.length === 0 ? buildRecentNotesFallback(recentNotes) : []),
    // 最新提问已落盘时保留在最后，无锚点的老上下文插在它之前。
    ...buildTimeline(page, normalizedCompressedPages, promptCatalog, {
      trailingPlacement: userTextInHistory ? 'beforeLastMessage' : 'end',
    }),
  ];

  if (!userTextInHistory) {
    messages.push({ role: 'user', content: userText });
  }

  const disciplineBlock = buildDisciplineBlock(discipline, promptCatalog);
  if (disciplineBlock) {
    messages.push({ role: 'system', content: disciplineBlock });
  }

  return messages;
};

export const buildResumeTeacherMessages = (
  {
    page,
    contextPage,
    compressedPages = [],
  }: TeacherPromptInput & {
    contextPage: PageSnapshot;
  },
  promptCatalog: PromptCatalogValues = PROMPT_CATALOG,
): ChatMessage[] => {
  const normalizedCompressedPages = normalizeCompressedPages([
    ...compressedPages,
    {
      pageId: contextPage.id,
      body: contextPage.body,
      depth: 0,
      rootPageId: contextPage.id,
    },
  ]);
  const targetPageImages = buildPageImagesMessage(page, 'the target note');
  const contextPageImages = buildPageImagesMessage(
    contextPage,
    'the earlier note being connected',
  );
  const messages: ChatMessage[] = [
    ...toSystemMessage(promptCatalog.teacher.system),
    ...toSystemMessage(promptCatalog.teacher.languagePolicy),
    ...toSystemMessage(promptCatalog.teacher.resume),
    ...toSystemMessage(promptCatalog.teacher.contextBoundary),
    ...buildCompressedContextPolicy(normalizedCompressedPages, promptCatalog),
    ...toSystemMessage(
      buildResumePageContext(page, 'targetPage', promptCatalog),
    ),
    ...(targetPageImages ? [targetPageImages] : []),
    ...(contextPageImages ? [contextPageImages] : []),
    ...buildSessionNotes(page),
    ...buildTimeline(page, normalizedCompressedPages, promptCatalog),
  ];

  return messages;
};

export const buildMaintenanceTeacherMessages = (
  {
    page,
    userText,
    maintenanceKind,
    compressedPages = [],
  }: TeacherPromptInput & {
    maintenanceKind: 'edit' | 'append';
  },
  promptCatalog: PromptCatalogValues = PROMPT_CATALOG,
): ChatMessage[] => {
  const action = promptCatalog.teacher.maintenanceAction[maintenanceKind];
  const normalizedCompressedPages = normalizeCompressedPages(compressedPages);
  const currentPageImages = buildPageImagesMessage(page, 'the current note');

  return [
    ...toSystemMessage(promptCatalog.teacher.system),
    ...toSystemMessage(promptCatalog.teacher.languagePolicy),
    ...toSystemMessage(promptCatalog.teacher.maintenance),
    ...toSystemMessage(action),
    ...toSystemMessage(promptCatalog.teacher.contextBoundary),
    ...buildCompressedContextPolicy(normalizedCompressedPages, promptCatalog),
    ...toSystemMessage(buildCurrentPageContext(page, promptCatalog)),
    ...(currentPageImages ? [currentPageImages] : []),
    ...buildSessionNotes(page),
    ...buildTimeline(page, normalizedCompressedPages, promptCatalog),
    { role: 'user', content: userText },
  ];
};

export const composeTeacherMessages = (
  input: TeacherPromptInput,
  promptCatalog: PromptCatalogValues = PROMPT_CATALOG,
): ChatMessage[] => {
  if (input.research && input.research.length > 0) {
    const background = [
      ...buildSessionNotes(input.page),
      ...normalizeCompressedPages(input.compressedPages ?? []).map(
        (compressedPage) => renderCompressedPage(compressedPage, promptCatalog),
      ),
    ];

    return buildResearchMessages({
      page: input.page,
      userText: input.userText,
      evidence: input.research,
      background,
    });
  }

  if (input.maintenanceKind) {
    return buildMaintenanceTeacherMessages(
      {
        ...input,
        maintenanceKind: input.maintenanceKind,
      },
      promptCatalog,
    );
  }

  if (input.contextPage) {
    return buildResumeTeacherMessages(
      {
        ...input,
        contextPage: input.contextPage,
      },
      promptCatalog,
    );
  }

  return buildTeacherMessages(input, promptCatalog);
};
