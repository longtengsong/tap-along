<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { tapAlongApi } from '@/api/tap-along';
import NoteIdCopyFallback from './NoteIdCopyFallback.vue';
import { ERROR_MESSAGE_KEYS } from '@/shared/errors';

/**
 * 笔记 ID 徽标 + 两种复制动作（设计 D4 的 UI 出口）：
 * - 点 `#<id>`：只复制 ID 数字本身（不带 `#`、空格、换行）；
 * - 点「复制给 AI 分析」：复制 IPC 回传的 Markdown（缺失时退化为 JSON）。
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

    const text =
      typeof result.markdown === 'string' && result.markdown.trim()
        ? result.markdown
        : JSON.stringify(result.bundle);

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
}

.note-id__badge,
.note-id__ai {
  padding: 1px 7px;
  border: 1px solid transparent;
  border-radius: 999px;
  background: transparent;
  color: var(--ink-ghost);
  font-family: var(--mono, ui-monospace, 'SFMono-Regular', monospace);
  font-size: 10.5px;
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
  border-color: var(--line);
  background: var(--paper);
  color: var(--moss);
}

.note-id__badge:focus-visible,
.note-id__ai:focus-visible {
  outline: 2px solid var(--moss);
  outline-offset: 2px;
}

.note-id__ai:disabled {
  opacity: 0.55;
  cursor: default;
}

.note-id__status {
  color: var(--moss);
  font-size: 10.5px;
  letter-spacing: 0.04em;
}

.note-id__error {
  flex: 1 1 100%;
  color: #96645a;
  font-size: 11px;
  line-height: 1.6;
}
</style>
