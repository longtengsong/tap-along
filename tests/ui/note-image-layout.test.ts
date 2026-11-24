import { readFileSync } from 'node:fs';
import path from 'node:path';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import { describe, expect, it } from 'vitest';
import NoteDocView from '@/components/note/NoteDocView.vue';
import NoteEditor from '@/renderer/note/NoteEditor.vue';
import type { NoteDoc } from '@/shared/note-doc';

const sourceRoot = path.resolve(import.meta.dirname, '../../src');

/** 取出 SFC 里 <style> 块的内容（scoped 属性不影响类选择器断言）。 */
const styleOf = (relativePath: string): string => {
  const source = readFileSync(path.join(sourceRoot, relativePath), 'utf8');

  return [...source.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)]
    .map((match) => match[1])
    .join('\n');
};

/** 取出某个类选择器（含 :deep() 展开后的形态）声明块里的声明文本。 */
const declarationsOf = (css: string, selector: string): string => {
  const normalized = css
    .replace(/:deep\(([^)]*)\)/g, ' $1')
    .replace(/[ \t]+/g, ' ');
  const index = normalized.indexOf(`${selector} {`);

  if (index === -1) {
    return '';
  }

  return normalized.slice(index, normalized.indexOf('}', index));
};

const noteDoc: NoteDoc = {
  type: 'doc',
  content: [
    {
      type: 'paragraph',
      content: [
        { type: 'text', text: '图前' },
        { type: 'noteImage', attrs: { imageId: 'image-1', alt: '示意图' } },
        { type: 'text', text: '图后' },
      ],
    },
  ],
};

const uploadImage = async () => ({
  ok: false as const,
  errorCode: 'IMAGE_SAVE_FAILED' as const,
});

/**
 * 图片不超出容器的样式约束。
 *
 * 说明：单元测试的 DOM 环境不做布局，无法断言像素；这里断言“约束样式确实挂在
 * 实际渲染出的图片类名上”，并退化成 CSS 声明层面的断言，避免脆弱的像素比较。
 */
describe('笔记图片不超出容器', () => {
  it('编辑态与阅读态图片都应受同一套缩放约束', async () => {
    const editor = mount(NoteEditor, {
      props: { doc: noteDoc, ariaLabel: '正文', uploadImage },
    });

    await nextTick();
    await nextTick();

    const editorImage = editor.find('img[src="tap-image://img/image-1"]');
    expect(editorImage.exists()).toBe(true);
    expect(editorImage.classes()).toContain('note-image__img');

    const reader = mount(NoteDocView, { props: { doc: noteDoc } });
    const readerImage = reader.find('img');
    expect(readerImage.exists()).toBe(true);
    expect(readerImage.classes()).toContain('note-doc__image');

    const editorCss = styleOf('renderer/note/NoteImageNodeView.vue');
    const readerCss = styleOf('components/note/NoteDocView.vue');
    const editorShellCss = styleOf('renderer/note/NoteEditor.vue');
    const cardEditCss = styleOf(
      'components/companion/PageCard/PageCardEditMode.vue',
    );

    for (const [css, selector] of [
      [editorCss, '.note-image__img'],
      [readerCss, '.note-doc__image'],
    ] as const) {
      const declarations = declarationsOf(css, selector);

      expect(declarations, `${selector} 应限制宽度不超出容器`).toMatch(
        /max-width:\s*100%/,
      );
      expect(declarations, `${selector} 应限制高度不超出会话区`).toMatch(
        /max-height:\s*\d+vh/,
      );
      expect(declarations, `${selector} 应保持原始宽高比`).toMatch(
        /object-fit:\s*contain/,
      );
      expect(declarations, `${selector} 只缩小不放大`).toMatch(
        /height:\s*auto/,
      );
    }

    // 图片外层容器与 flex 链路都要能被压缩，避免撑开父级。
    expect(declarationsOf(editorCss, '.note-image')).toMatch(
      /max-width:\s*100%/,
    );
    expect(declarationsOf(readerCss, '.note-doc__image-button')).toMatch(
      /max-width:\s*100%/,
    );
    expect(declarationsOf(editorShellCss, '.note-editor')).toMatch(
      /min-width:\s*0/,
    );
    expect(declarationsOf(editorShellCss, '.ProseMirror')).toMatch(
      /overflow-y:\s*auto/,
    );
    // 会话区卡片里的正文区限高，图片再高也只在卡片内部滚动。
    expect(declarationsOf(cardEditCss, '.edit-area .ProseMirror')).toMatch(
      /max-height:/,
    );

    editor.unmount();
    reader.unmount();
  });

  /**
   * 高度链不被打断：EditorContent 渲染出一个 div 壳，如果它只是 display:block，
   * 编辑器壳 → 正文（ProseMirror）的高度链就断了，正文会按内容撑高，把卡片/
   * 输入区顶出容器。happy-dom 不做布局，这里断言 DOM 结构与 CSS 声明两层，
   * 属“链条存在性”断言；真实几何仍由浏览器级验证（探针）覆盖。
   */
  it('编辑器高度链：内容壳必须是可压缩的 flex 容器', async () => {
    const editor = mount(NoteEditor, {
      props: {
        doc: {
          type: 'doc',
          content: [
            {
              type: 'paragraph',
              content: [
                { type: 'text', text: '图前' },
                {
                  type: 'noteImage',
                  attrs: { imageId: 'image-1', alt: '示意图' },
                },
              ],
            },
          ],
        },
        ariaLabel: '正文',
        uploadImage,
      },
    });

    await nextTick();
    await nextTick();

    // DOM 结构：.note-editor > .note-editor__content > .ProseMirror
    const surface = editor.find('.ProseMirror');
    const content = editor.find('.note-editor__content');

    expect(content.exists(), '应有透明的内容壳承载 ProseMirror').toBe(true);
    expect(content.find('.ProseMirror').exists()).toBe(true);
    expect(
      surface.element.parentElement?.classList.contains('note-editor__content'),
      'ProseMirror 与编辑器壳之间不应再夹着别的块级 wrapper',
    ).toBe(true);
    expect(
      content.element.parentElement?.classList.contains('note-editor'),
      '内容壳应直接挂在 .note-editor 下，height 才能从父级传下来',
    ).toBe(true);

    const editorShellCss = styleOf('renderer/note/NoteEditor.vue');
    const shell = declarationsOf(editorShellCss, '.note-editor');
    // 壳自身是 flex 列，高度下限可配置（打磨轮 P2）：缺省带内部下限，
    // 避免父级不给高度时塌成 0；调用点用自定义属性换回自己的下限，
    // 从而仍能把“父容器剩余高度”继续往下传。
    expect(shell).toMatch(/display:\s*flex/);
    expect(shell).toMatch(/flex-direction:\s*column/);
    expect(shell).toMatch(
      /min-height:\s*var\(--note-editor-min-height,\s*\d+px\)/,
    );

    // 内容壳：flex 子项 + 可压缩 + 纵向 flex 容器（缺一即断链）
    const contentDecl = declarationsOf(editorShellCss, '.note-editor__content');
    expect(contentDecl, '内容壳必须是 flex 子项').toMatch(/flex:\s*1/);
    expect(contentDecl, '内容壳必须可压缩').toMatch(/min-height:\s*0/);
    expect(contentDecl, '内容壳必须是纵向 flex 容器').toMatch(
      /flex-direction:\s*column/,
    );
    // 正文内容不参与内在高度计算，否则长图/长文会把同列对话区挤到只剩内边距
    expect(contentDecl, '编辑区尺寸应与正文内容解耦').toMatch(
      /container-type:\s*size/,
    );

    // 正文：可压缩 + 内部滚动，而不是靠 min-height 撑高
    const surfaceDecl = declarationsOf(editorShellCss, '.ProseMirror');
    expect(surfaceDecl).toMatch(/flex:\s*1/);
    expect(surfaceDecl).toMatch(/min-height:\s*0/);
    expect(surfaceDecl).toMatch(/overflow-y:\s*auto/);

    editor.unmount();
  });

  it('编辑态卡片高度跟随容器，不再依赖视口常数', () => {
    const cardCss = styleOf('components/companion/PageCard/PageCard.vue');
    const cardEdit = declarationsOf(cardCss, '.page-card--editing');

    // 卡片自己参与会话列的 flex 布局：可伸缩、可压缩、纵向 flex 容器
    expect(cardEdit, '编辑态卡片应是可伸缩的 flex 项').toMatch(/flex:\s*1\s+1/);
    expect(cardEdit, '编辑态卡片必须可压缩').toMatch(/min-height:\s*0/);
    expect(cardEdit).toMatch(/display:\s*flex/);
    expect(cardEdit).toMatch(/flex-direction:\s*column/);

    // 正文上界跟随卡片（容器相对），不得再出现视口单位魔数
    const cardEditCss = styleOf(
      'components/companion/PageCard/PageCardEditMode.vue',
    );
    const surfaceLimit = declarationsOf(cardEditCss, '.edit-area .ProseMirror');

    expect(surfaceLimit, '正文上界应相对卡片高度').toMatch(
      /max-height:\s*100%/,
    );
    expect(
      surfaceLimit,
      '不应再用 100dvh - 常数 这类与顶栏高度耦合的魔数',
    ).not.toMatch(/(dvh|vh)/);

    // 操作行不参与压缩，避免按钮被挤没
    expect(declarationsOf(cardEditCss, '.edit-actions')).toMatch(
      /flex:\s*none/,
    );
  });
});
