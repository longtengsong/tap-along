import { readFileSync } from 'node:fs';
import path from 'node:path';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import { describe, expect, it } from 'vitest';
import NoteEditor from '@/renderer/note/NoteEditor.vue';
import type { NoteDoc } from '@/shared/note-doc';

const sourceRoot = path.resolve(import.meta.dirname, '../../src');

const sourceOf = (relativePath: string): string =>
  readFileSync(path.join(sourceRoot, relativePath), 'utf8');

/** 取出 SFC 里 <style> 块的内容（scoped 属性不影响类选择器断言）。 */
const styleOf = (relativePath: string): string => {
  const source = sourceOf(relativePath);

  return [...source.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)]
    .map((match) => match[1])
    .join('\n');
};

/** 取出某个类选择器（含 :deep() 展开后的形态）声明块里的声明文本。 */
const declarationsOf = (css: string, selector: string): string => {
  const normalized = css
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/:deep\(([^)]*)\)/g, ' $1')
    .replace(/[ \t]+/g, ' ');
  const index = normalized.indexOf(`${selector} {`);

  if (index === -1) {
    return '';
  }

  return normalized.slice(index, normalized.indexOf('}', index));
};

/** 某条属性的所有声明值（保持源码顺序，用于断言“先兜底、后增强”）。 */
const valuesOf = (declarations: string, property: string): string[] =>
  [...declarations.matchAll(new RegExp(`${property}:\\s*([^;]+);`, 'g'))].map(
    (match) => match[1].trim(),
  );

/** 取出样式表里所有 @container 查询块（条件 + 块内声明）。 */
const containerBlocks = (
  css: string,
): { condition: string; body: string }[] => {
  const blocks: { condition: string; body: string }[] = [];
  const pattern = /@container\s*\(([^)]*)\)\s*\{/g;
  let match = pattern.exec(css);

  while (match) {
    let cursor = pattern.lastIndex;
    let depth = 1;
    const start = cursor;

    while (cursor < css.length && depth > 0) {
      if (css[cursor] === '{') {
        depth += 1;
      } else if (css[cursor] === '}') {
        depth -= 1;
      }
      cursor += 1;
    }

    blocks.push({
      condition: match[1].trim(),
      body: css.slice(start, cursor - 1),
    });
    pattern.lastIndex = cursor;
    match = pattern.exec(css);
  }

  return blocks;
};

const noteDoc: NoteDoc = {
  type: 'doc',
  content: [
    {
      type: 'paragraph',
      content: [
        { type: 'text', text: '图前' },
        { type: 'noteImage', attrs: { imageId: 'image-1', alt: '示意图' } },
      ],
    },
  ],
};

const uploadImage = async () => ({
  ok: false as const,
  errorCode: 'IMAGE_SAVE_FAILED' as const,
});

/**
 * 打磨轮（第三轮）的约束：
 * 1) 编辑态图片限高相对编辑器容器（cqh），且保留视口单位兜底；
 * 2) 编辑器自身有内部下限，父级未给确定高度时不会塌成 0；
 * 3) 已失效的 compact prop/class 清理干净。
 *
 * 布局像素由浏览器级探针验证；这里断言“约束声明确实存在且顺序正确”，
 * 避免 happy-dom 无布局导致的假阳性。
 */
describe('笔记图片限高相对编辑器容器', () => {
  it('编辑态图片：视口兜底 + 容器高度确定时按编辑区高度限高', () => {
    const editorCss = styleOf('renderer/note/NoteImageNodeView.vue');
    const imageDecl = declarationsOf(editorCss, '.note-image__img');

    // 基础规则：无条件下都有一条明确的视口上限（向后兼容）
    expect(valuesOf(imageDecl, 'max-height')).toEqual(['70vh']);
    expect(imageDecl).toMatch(/width:\s*auto/);
    expect(imageDecl).toMatch(/height:\s*auto/);
    expect(imageDecl).toMatch(/object-fit:\s*contain/);

    // 增强规则：只在 size 容器高度确定（>0）时启用 cqh。
    // 容器高度不确定时 cqh 会解析成 0，若无闸门，图片会被压成 0 高。
    const gates = containerBlocks(editorCss);
    const gate = gates.find((block) =>
      /min-height:\s*1px/.test(block.condition),
    );
    expect(gate, '应有一个“容器高度 > 0”的 @container 闸门').toBeTruthy();
    const gatedDecl = declarationsOf(gate?.body ?? '', '.note-image__img');
    expect(
      gatedDecl,
      '闸门内应按容器高度限高（cqh），并保留视口上限作为上界',
    ).toMatch(/max-height:\s*min\([^)]*\d+cqh\)/);
    expect(gatedDecl).toMatch(/90cqh/);

    // 编辑器兜底层（:deep(.ProseMirror img)）保持同一套规则，
    // 否则节点视图的限高会被编辑器层的 70vh 覆盖回视口单位。
    const shellCss = styleOf('renderer/note/NoteEditor.vue');
    expect(
      valuesOf(declarationsOf(shellCss, '.ProseMirror img'), 'max-height'),
    ).toEqual(['70vh']);

    const shellGate = containerBlocks(shellCss).find((block) =>
      /min-height:\s*1px/.test(block.condition),
    );
    expect(shellGate, '编辑器层也应有同一个闸门').toBeTruthy();
    expect(declarationsOf(shellGate?.body ?? '', '.ProseMirror img')).toMatch(
      /max-height:\s*min\([^)]*90cqh\)/,
    );
  });

  it('阅读态（无 size 容器上下文）仍保留明确的视口高度上限', () => {
    const readerCss = styleOf('components/note/NoteDocView.vue');
    const imageDecl = declarationsOf(readerCss, '.note-doc__image');
    const maxHeights = valuesOf(imageDecl, 'max-height');

    // 全文浮层高度本身就是视口比例（min(86vh, 900px)），且浮层内没有
    // size 容器；这里必须显式给视口上限，不能出现“无声明 ⇒ 无上限”。
    expect(maxHeights.length).toBeGreaterThanOrEqual(1);
    expect(maxHeights[0]).toMatch(/^\d+vh$/);
    expect(parseInt(maxHeights[0], 10)).toBeLessThanOrEqual(70);
    expect(
      readerCss,
      '阅读浮层正文不应伪装成 size 容器（会造成面板高度塌陷）',
    ).not.toMatch(/container-type:\s*size/);
  });
});

describe('编辑器内部下限', () => {
  it('父级没给高度时编辑器仍有可用下限，且调用点可覆盖该下限', () => {
    const shellCss = styleOf('renderer/note/NoteEditor.vue');
    const rootDecl = declarationsOf(shellCss, '.note-editor');
    const minHeights = valuesOf(rootDecl, 'min-height');

    expect(
      minHeights,
      '编辑器根节点必须声明内部下限（不能只剩 min-height: 0）',
    ).toHaveLength(1);
    expect(minHeights[0]).toMatch(/^var\(--note-editor-min-height,\s*\d+px\)$/);

    const fallbackPx = Number(minHeights[0].match(/,\s*(\d+)px\)/)?.[1] ?? '0');
    expect(fallbackPx, '内部下限必须是正的高度').toBeGreaterThan(0);

    // 两个现有调用点用同一个自定义属性声明自己的下限：
    // 卡片仍然由父级 flex 分配（下限 92px），新建页仍由表单 flex 分配（230px）。
    const cardEditCss = styleOf(
      'components/companion/PageCard/PageCardEditMode.vue',
    );
    const cardDecl = declarationsOf(cardEditCss, '.edit-area');
    expect(cardDecl).toMatch(/--note-editor-min-height:\s*92px/);
    expect(valuesOf(cardDecl, 'min-height')).toContain('92px');

    const newPageCss = styleOf('components/newpage/NewPageForm.vue');
    const fieldDecl = declarationsOf(newPageCss, '.note-field');
    expect(fieldDecl).toMatch(/--note-editor-min-height:\s*230px/);
    expect(valuesOf(fieldDecl, 'min-height')).toContain('230px');

    // 调用点的下限不得大于编辑器自带兜底之外的高度分配，
    // 即卡片/表单自己声明的下限与自定义属性一致（不会互相打架）。
    expect(cardDecl).not.toMatch(/min-height:\s*var\(/);
    expect(fieldDecl).not.toMatch(/min-height:\s*var\(/);
  });
});

describe('compact prop 清理', () => {
  it('NoteEditor 不再声明 compact prop / class，调用点也不再传', async () => {
    const shellSource = sourceOf('renderer/note/NoteEditor.vue');

    expect(shellSource).not.toMatch(/compact\?:/);
    expect(shellSource).not.toMatch(/note-editor--compact/);

    const cardEditSource = sourceOf(
      'components/companion/PageCard/PageCardEditMode.vue',
    );
    expect(cardEditSource).not.toMatch(/\bcompact\b/);

    const editor = mount(NoteEditor, {
      props: { doc: noteDoc, ariaLabel: '正文', uploadImage },
    });

    await nextTick();
    await nextTick();

    const root = editor.find('.note-editor');
    expect(root.exists()).toBe(true);
    expect(root.classes()).not.toContain('note-editor--compact');
    // 其余行为不变：invalid 仍然是有效 class 绑定
    await editor.setProps({ invalid: true });
    expect(editor.find('.note-editor').classes()).toContain(
      'note-editor--invalid',
    );

    editor.unmount();
  });
});
