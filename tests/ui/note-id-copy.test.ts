import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import PageCard from '@/components/companion/PageCard/PageCard.vue';
import PageCardHeader from '@/components/companion/PageCard/PageCardHeader.vue';
import PageCardEditMode from '@/components/companion/PageCard/PageCardEditMode.vue';
import { docFromPlainText } from '@/shared/note-doc';
import { renderNoteExportMarkdown } from '../../src/main/note-export/render-markdown.mjs';

/**
 * 覆盖「按 ID 导出」的 UI 出口（设计 D4/D8 第 6 条）：
 * 卡片头与编辑态各两处入口 —— 点 `#id` 只复制 ID；「复制给 AI 分析」复制
 * 由核心 `render-markdown.mjs` 真实渲染出的 Markdown（这里直接调用核心，
 * 确保断言的是真 Markdown 而不是测试里另写一份镜像），并在末尾附加固定的
 * 「提示词审计员」指令：`材料 + '\n\n---\n\n' + 指令`。
 */

const { exportNoteMock } = vi.hoisted(() => ({ exportNoteMock: vi.fn() }));

vi.mock('@/api/tap-along', () => ({
  tapAlongApi: {
    exportNote: exportNoteMock,
    createPageImage: vi.fn(async () => ({
      ok: false as const,
      errorCode: 'IMAGE_SAVE_FAILED' as const,
    })),
  },
}));

const NOTE_ID = 12;

const fixtureBundle = () => ({
  kind: 'tap-along.note-export',
  schemaVersion: 1,
  exportedAt: '2026-11-20T09:30:00.000Z',
  noteId: NOTE_ID,
  note: {
    id: NOTE_ID,
    edge_title: '注意力是稀缺资源',
    body: '注意力是稀缺资源。',
    companion_log: '[]',
    teaching_round_count: 1,
    created_at: '2026-11-20 09:00:00',
  },
  conversation: {
    messages: [
      {
        role: 'teacher',
        text: '读到什么让你停下？',
        requestId: 'opening',
      },
      {
        role: 'student',
        text: '想到工作里的会议。',
        requestId: 'req-1',
      },
      {
        role: 'teacher',
        text: '会议和注意力是什么关系？',
        requestId: 'req-1',
      },
    ],
    degraded: null,
    rawExcerpt: null,
  },
  turns: [
    {
      requestId: 'req-1',
      assistantReply: '会议和注意力是什么关系？',
      inspection: { request_id: 'req-1' },
      requestMessages: [{ role: 'system', content: '你是老师。' }],
      diagnostics: [],
    },
  ],
  relatedTables: { page_image_refs: [] },
  diagnostics: [],
});

const fixtureMarkdown = () =>
  renderNoteExportMarkdown(
    fixtureBundle() as unknown as Record<string, unknown>,
  );

/**
 * 「复制给 AI 分析」固定的拼接规则：材料在前、指令在后，中间恰好一条
 * `---` 分隔线。这里不复刻整份指令（组件内是私有常量，外部拿不到），
 * 只按结构 + 六字段锚点做断言，避免测试里出现会漂移的镜像文本。
 */
const AUDITOR_SEPARATOR = '\n\n---\n\n';

const AUDITOR_FIELD_MARKERS = [
  '你是一名提示词审计员',
  '「提示词修改提案」',
  '「## 提案 N」',
  '- 锚点原文',
  '- 所属提示词',
  '- 问题证据',
  '- 建议文本',
  '- 预期变化',
  '- 置信度：高 / 中 / 低',
  '硬约束：',
  '一次最多 5 条提案',
  '不得提议改变产品定位',
  '这是定位级变更',
  '不要输出代码、diff、文件路径',
  '全程使用导出材料的主要语言',
];

/** 断言 `copied` === 材料 + 分隔 + 指令，且指令字段齐全。 */
const expectCopyForAi = (copied: string, material: string) => {
  const parts = copied.split(AUDITOR_SEPARATOR);

  expect(parts).toHaveLength(2);
  expect(parts[0]).toBe(material);
  expect(copied.startsWith(material)).toBe(true);

  const instruction = parts[1] ?? '';

  expect(instruction.length).toBeGreaterThan(0);

  for (const marker of AUDITOR_FIELD_MARKERS) {
    expect(instruction, `指令应包含「${marker}」`).toContain(marker);
  }
};

/** 用可控的 `navigator.clipboard` 替身；返回 writeText spy。 */
const stubClipboard = (
  impl: (text: string) => Promise<void> = async () => {},
) => {
  const writeText = vi.fn(impl);

  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });

  return writeText;
};

const stubExecCommand = (impl: (() => boolean) | undefined) => {
  Object.defineProperty(document, 'execCommand', {
    configurable: true,
    writable: true,
    value: impl,
  });
};

const mountHeader = (noteId?: number) =>
  mount(PageCardHeader, {
    props: {
      title: '注意力是稀缺资源',
      source: '课程',
      status: 'reading' as const,
      ...(noteId === undefined ? {} : { noteId }),
    },
  });

const mountEditMode = (noteId?: number) =>
  mount(PageCardEditMode, {
    props: {
      doc: docFromPlainText('注意力像带宽。'),
      ...(noteId === undefined ? {} : { noteId }),
    },
  });

beforeEach(() => {
  exportNoteMock.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  delete (navigator as { clipboard?: unknown }).clipboard;
  delete (document as { execCommand?: unknown }).execCommand;
  document.body.innerHTML = '';
});

describe('笔记 ID 的复制入口', () => {
  it('阅读态卡片头应显示 #ID，点它只复制 ID 数字本身', async () => {
    const writeText = stubClipboard();
    const wrapper = mountHeader(NOTE_ID);

    const badge = wrapper.find('.note-id__badge');
    expect(badge.exists()).toBe(true);
    expect(badge.text()).toBe(`#${NOTE_ID}`);

    await badge.trigger('click');
    await flushPromises();

    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith('12');
    expect(wrapper.text()).toContain('已复制');
  });

  it('阅读态「复制给 AI 分析」应复制核心渲染的 Markdown 并附加审计指令', async () => {
    const writeText = stubClipboard();
    const markdown = fixtureMarkdown();
    exportNoteMock.mockResolvedValue({
      ok: true,
      bundle: fixtureBundle(),
      markdown,
    });

    const wrapper = mountHeader(NOTE_ID);
    await wrapper.find('.note-id__ai').trigger('click');
    await flushPromises();

    expect(exportNoteMock).toHaveBeenCalledWith(NOTE_ID);
    expect(writeText).toHaveBeenCalledTimes(1);

    const copied = writeText.mock.calls[0][0];
    expectCopyForAi(copied, markdown);
    // 材料保持核心原文：以 `# ` 标题开头，内容与核心渲染一致。
    expect(copied.startsWith('# 注意力是稀缺资源')).toBe(true);
    expect(copied).toContain('笔记 ID：12');
    expect(copied).toContain('注意力是稀缺资源。');
    // 分隔线恰好一条，指令在材料之后。
    expect(copied.split(AUDITOR_SEPARATOR)).toHaveLength(2);
    expect(copied.indexOf('提示词审计员')).toBeGreaterThan(markdown.length);
    expect(copied).toContain('## 提案 N');
  });

  it('编辑态应同样提供两处入口，行为与阅读态一致', async () => {
    const writeText = stubClipboard();
    const markdown = fixtureMarkdown();
    exportNoteMock.mockResolvedValue({
      ok: true,
      bundle: fixtureBundle(),
      markdown,
    });

    const wrapper = mountEditMode(NOTE_ID);
    expect(wrapper.find('.edit-meta .note-id__badge').exists()).toBe(true);

    await wrapper.find('.note-id__badge').trigger('click');
    await flushPromises();
    expect(writeText).toHaveBeenLastCalledWith('12');

    await wrapper.find('.note-id__ai').trigger('click');
    await flushPromises();
    expectCopyForAi(writeText.mock.calls[1][0], markdown);
    expect(writeText).toHaveBeenCalledTimes(2);

    wrapper.unmount();
  });

  it('笔记卡片应把 ID 传到头部与编辑态（两处入口）', () => {
    const page = {
      id: NOTE_ID,
      title: '注意力是稀缺资源',
      body: '注意力是稀缺资源。',
      source: '课程',
      status: 'reading' as const,
      messages: [],
      teacherTurn: 0,
      guidanceError: '',
      editing: false,
      historyOpen: false,
      suggestClose: false,
    };

    const reading = mount(PageCard, { props: { page } });
    expect(reading.find('.note-id__badge').text()).toBe('#12');
    reading.unmount();

    const editing = mount(PageCard, {
      props: {
        page: {
          ...page,
          editing: true,
          editDoc: docFromPlainText('注意力像带宽。'),
        },
      },
    });
    expect(editing.findAll('.note-id__badge')).toHaveLength(2);
    editing.unmount();
  });

  it('没有 ID 的新建态不应渲染徽标，也不出错', () => {
    const header = mountHeader();
    expect(header.find('.note-id__badge').exists()).toBe(false);
    expect(header.text()).not.toContain('#');

    const edit = mountEditMode();
    expect(edit.find('.note-id__badge').exists()).toBe(false);
    expect(edit.find('.edit-meta').exists()).toBe(false);

    edit.unmount();
  });

  it('markdown 缺失时应退化为 JSON 字符串，并同样附加审计指令', async () => {
    const writeText = stubClipboard();
    const bundle = fixtureBundle();
    exportNoteMock.mockResolvedValue({ ok: true, bundle });

    const wrapper = mountHeader(NOTE_ID);
    await wrapper.find('.note-id__ai').trigger('click');
    await flushPromises();

    const copied = writeText.mock.calls[0][0];
    expectCopyForAi(copied, JSON.stringify(bundle));
    expect(copied).toContain('提示词审计员');
  });

  it('剪贴板被拒时应退化为隐藏 textarea + execCommand', async () => {
    const writeText = stubClipboard(async () => {
      throw new Error('denied');
    });
    const execCommand = vi.fn(() => true);
    stubExecCommand(execCommand);

    const wrapper = mountHeader(NOTE_ID);
    await wrapper.find('.note-id__badge').trigger('click');
    await flushPromises();

    expect(writeText).toHaveBeenCalledTimes(1);
    expect(execCommand).toHaveBeenCalledTimes(1);

    // 中间降级成功：不弹覆盖层，仍有可见反馈。
    expect(document.querySelector('.copy-fallback__text')).toBeNull();
    expect(wrapper.text()).toContain('已复制');
  });

  it('两级剪贴板都失败时应弹出覆盖层，文本与应复制内容一致且 Esc 可关', async () => {
    stubClipboard(async () => {
      throw new Error('denied');
    });
    stubExecCommand(() => false);

    const wrapper = mountHeader(NOTE_ID);
    await wrapper.find('.note-id__badge').trigger('click');
    await flushPromises();

    const textarea = document.querySelector<HTMLTextAreaElement>(
      '.copy-fallback__text',
    );
    expect(textarea).not.toBeNull();
    expect(textarea?.value).toBe('12');
    expect(document.body.textContent).toContain('请手动复制以下内容');

    document
      .querySelector('[role="dialog"]')
      ?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    await flushPromises();

    expect(document.querySelector('.copy-fallback__text')).toBeNull();
    wrapper.unmount();
  });

  it('复制给 AI 的两级剪贴板都失败时，覆盖层应装着拼接后的完整内容', async () => {
    stubClipboard(async () => {
      throw new Error('denied');
    });
    stubExecCommand(() => false);
    const markdown = fixtureMarkdown();
    exportNoteMock.mockResolvedValue({
      ok: true,
      bundle: fixtureBundle(),
      markdown,
    });

    const wrapper = mountHeader(NOTE_ID);
    await wrapper.find('.note-id__ai').trigger('click');
    await flushPromises();

    const textarea = document.querySelector<HTMLTextAreaElement>(
      '.copy-fallback__text',
    );
    expect(textarea).not.toBeNull();

    const value = textarea?.value ?? '';
    expectCopyForAi(value, markdown);
    expect(value).toContain('笔记 ID：12');

    wrapper.unmount();
  });

  it('exportNote 返回 EXPORT_TOO_LARGE 时应显示可见提示且不静默失败', async () => {
    const writeText = stubClipboard();
    exportNoteMock.mockResolvedValue({
      ok: false,
      errorCode: 'EXPORT_TOO_LARGE',
    });

    const wrapper = mountHeader(NOTE_ID);
    await wrapper.find('.note-id__ai').trigger('click');
    await flushPromises();

    expect(writeText).not.toHaveBeenCalled();
    expect(wrapper.find('[role="alert"]').exists()).toBe(true);
    expect(wrapper.text()).toContain('内容太大');
  });
});
