<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { tapAlongApi } from '@/api/tap-along';
import NoteIdCopyFallback from './NoteIdCopyFallback.vue';
import { ERROR_MESSAGE_KEYS } from '@/shared/errors';

/**
 * 固定附加在导出材料之后的「提示词审计员」工作指令。
 *
 * 材料在前、指令在后：模板首句「上文是……」预设了这个顺序。它是一段固定
 * 的中文工作指令，不随界面语言变化，因此不放进 i18n；内容由用户逐字指定，
 * 改一个字都可能让网页端 AI 偏离期望的输出结构，调整前请先确认真实需求。
 */
const AUDITOR_PROMPT = `你是一名提示词审计员。上文是我从一款伴读应用导出的完整材料：笔记、全部对话，
以及每一轮模型实际收到的 system/user 消息原文。你的任务不是泛泛点评，
而是产出一份「提示词修改提案」，供另一个负责改代码的 AI 直接执行。

对每条发现，输出一个「## 提案 N」块，含以下六个字段，缺一不可：

- 锚点原文：逐字引用你建议修改的 prompt 片段（≤3 行，必须与导出中出现的
  原文一字不差；改代码的 AI 靠它精确定位）
- 所属提示词：从这些里选——reading companion 主提示词 / 语言策略 / 注入防护 /
  guidance 规划步 / research 回答；都不属于就写「未知-新增」
- 问题证据：引用具体轮次（如「轮次 4 的模型回复……」）说明该提示词导致了
  什么不理想行为；没有对话证据的猜测不要提
- 建议文本：修改后的完整片段（逐字，可直接整体替换锚点原文）
- 预期变化：改后对话应有什么可观察的不同（1–2 句）
- 置信度：高 / 中 / 低（低 = 需要更多笔记样本佐证）

硬约束：
1. 只基于导出材料中的证据；不要想象导出里没出现的行为或界面
2. 一次最多 5 条提案，按置信度从高到低排序；证据不足就只输出「无提案」
3. 不得提议改变产品定位（伴读不代答、先实质回应再至多一问、单问句收尾、
   不代写笔记）——除非证据表明该规则本身是问题根源，且要在提案里显式说明
   「这是定位级变更」
4. 不要输出代码、diff、文件路径；只输出上述字段
5. 全程使用导出材料的主要语言`;

/** 材料与指令之间恰好一个 Markdown 分隔线（前后各一个空行）。 */
const AUDITOR_SUFFIX = `\n\n---\n\n${AUDITOR_PROMPT}`;

/**
 * 笔记 ID 徽标 + 两种复制动作（设计 D4 的 UI 出口）：
 * - 点 `#<id>`：只复制 ID 数字本身（不带 `#`、空格、换行）；
 * - 点「复制给 AI 分析」：复制 IPC 回传的 Markdown（缺失时退化为 JSON），
 *   并在末尾附加固定的提示词审计指令。
 *
 * 剪贴板策略（D4 / D9）：优先 `navigator.clipboard.writeText`，
 * 被拒/不可用时退化为隐藏 textarea + `document.execCommand('copy')`；
 * 两级都失败才弹自包含覆盖层，**不允许静默失败**。
 * 不新增 main 端剪贴板能力。
 */
const props = defineProps<{
  noteId: number;
}>();

const { t } = useI18n();
const exporting = ref(false);
const copied = ref<'id' | 'ai' | null>(null);
const errorMessage = ref('');
const fallbackText = ref<string | null>(null);
let resetTimer: ReturnType<typeof setTimeout> | null = null;

const idText = computed(() => String(props.noteId));

const flash = (kind: 'id' | 'ai') => {
  copied.value = kind;

  if (resetTimer) {
    clearTimeout(resetTimer);
  }

  resetTimer = setTimeout(() => {
    copied.value = null;
    resetTimer = null;
  }, 1600);
};

const legacyCopy = (text: string) => {
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.top = '-1000px';
  area.style.opacity = '0';
  document.body.appendChild(area);

  try {
    area.select();
    area.setSelectionRange(0, text.length);
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    area.remove();
  }
};

const writeClipboard = async (text: string) => {
  const clipboard = navigator.clipboard;

  if (clipboard && typeof clipboard.writeText === 'function') {
    try {
      await clipboard.writeText(text);
      return true;
    } catch {
      // 权限被拒或非安全上下文：落到 execCommand。
    }
  }

  return legacyCopy(text);
};

const copyId = async () => {
  errorMessage.value = '';

  if (await writeClipboard(idText.value)) {
    flash('id');
    return;
  }

  fallbackText.value = idText.value;
};

const copyForAi = async () => {
  if (exporting.value) {
    return;
  }

  exporting.value = true;
  errorMessage.value = '';

  try {
    const result = await tapAlongApi.exportNote(props.noteId);

    if (!result.ok) {
      errorMessage.value = t(ERROR_MESSAGE_KEYS[result.errorCode]);
      return;
    }

    const material =
      typeof result.markdown === 'string' && result.markdown.trim()
        ? result.markdown
        : JSON.stringify(result.bundle);
    // 唯一的拼接点：材料 + 分隔 + 指令，正常复制与降级覆盖层共用这份 text。
    const text = `${material}${AUDITOR_SUFFIX}`;

    if (await writeClipboard(text)) {
      flash('ai');
      return;
    }

    fallbackText.value = text;
  } catch {
    errorMessage.value = t(ERROR_MESSAGE_KEYS.EXPORT_FAILED);
  } finally {
    exporting.value = false;
  }
};

onBeforeUnmount(() => {
  if (resetTimer) {
    clearTimeout(resetTimer);
    resetTimer = null;
  }
});
</script>

<template>
  <span class="note-id">
    <button
      type="button"
      class="note-id__badge"
      :title="t('noteCard.copyIdHint')"
      :aria-label="t('noteCard.copyId')"
      @click="copyId"
    >
      {{ t('noteCard.idLabel', { id: idText }) }}
    </button>
    <span v-if="copied === 'id'" class="note-id__status" role="status">
      {{ t('noteCard.copied') }}
    </span>
    <button
      type="button"
      class="note-id__ai"
      :disabled="exporting"
      :aria-busy="exporting"
      :title="t('noteCard.copyForAiHint')"
      @click="copyForAi"
    >
      {{
        exporting
          ? t('noteCard.copyingForAi')
          : copied === 'ai'
            ? t('noteCard.copied')
            : t('noteCard.copyForAi')
      }}
    </button>
    <span v-if="errorMessage" class="note-id__error" role="alert">
      {{ errorMessage }}
    </span>
    <NoteIdCopyFallback
      v-if="fallbackText !== null"
      :text="fallbackText"
      @close="fallbackText = null"
    />
  </span>
</template>

<style scoped>
.note-id {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
  /* 常驻可见的胶囊边界：75% ink-soft 混卡片底色 ≈ rgb(143,139,132)，
     对 #fffefa 实测 3.36:1（WCAG 1.4.11 非文本 3:1 口径），
     比原先只有 hover 才出现的 --line（1.30:1）稳定可辨。 */
  --note-id-edge: color-mix(in srgb, var(--ink-soft) 75%, var(--paper-raised));
}

.note-id__badge,
.note-id__ai {
  padding: 1px 8px;
  border: 1px solid var(--note-id-edge);
  border-radius: 999px;
  /* 极浅底色 + 细边框提可见度，仍是低层级信息，不抢标题。 */
  background: var(--paper-deep);
  /* 文字由 --ink-ghost(#c8c2b7, 1.76:1) 提到 --ink-soft(#69655d, 对卡片 5.75:1、
     对本底色 5.10:1)，满足 WCAG AA 正文 4.5:1。 */
  color: var(--ink-soft);
  font-family: var(--mono, ui-monospace, 'SFMono-Regular', monospace);
  font-size: 11.5px;
  line-height: 1.6;
  letter-spacing: 0.04em;
  cursor: pointer;
  transition:
    color 160ms ease,
    border-color 160ms ease,
    background-color 160ms ease;
}

.note-id__ai {
  font-family: inherit;
}

.note-id__badge:hover,
.note-id__ai:hover:not(:disabled) {
  border-color: var(--moss);
  background: var(--paper);
  /* moss 对 --paper 4.93:1、对卡片 5.10:1，hover 高亮不牺牲可读性。 */
  color: var(--moss);
}

.note-id__badge:focus-visible,
.note-id__ai:focus-visible {
  /* moss 对卡片底色 5.10:1，focus ring 对比度足够。 */
  outline: 2px solid var(--moss);
  outline-offset: 2px;
}

.note-id__ai:disabled {
  /* 「正在整理…」：虚线边 + 常规底色表示暂不可点，文字保持 5.75:1，
     不再用 opacity 0.55 把可读性一起压掉。 */
  border-style: dashed;
  background: var(--paper-raised);
  cursor: default;
}

.note-id__status {
  color: var(--moss);
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: 0.04em;
}

.note-id__error {
  flex: 1 1 100%;
  color: #96645a;
  font-size: 11.5px;
  line-height: 1.6;
}
</style>
