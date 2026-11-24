<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';

/**
 * 剪贴板不可用时的最后一级降级：把要复制的内容原样摆出来让用户手动复制。
 *
 * 自包含覆盖层（Teleport 到 body，不依赖父级定位），只回传 `close`，
 * 不持有任何业务知识 —— 放什么文本由调用方决定。
 */
const props = defineProps<{
  text: string;
}>();

const emit = defineEmits<{
  close: [];
}>();

const { t } = useI18n();
const textarea = ref<HTMLTextAreaElement | null>(null);
const panel = ref<HTMLElement | null>(null);
let previousFocus: HTMLElement | null = null;

const close = () => {
  emit('close');
};

onMounted(() => {
  previousFocus =
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;

  void nextTick(() => {
    textarea.value?.focus();
    textarea.value?.select();
  });
});

onBeforeUnmount(() => {
  if (previousFocus?.isConnected) {
    previousFocus.focus();
  }
});
</script>

<template>
  <Teleport to="body">
    <div
      class="copy-fallback"
      role="presentation"
      @mousedown.self="close"
      @keydown.esc.stop.prevent="close"
    >
      <section
        ref="panel"
        class="copy-fallback__panel"
        role="dialog"
        aria-modal="true"
        :aria-label="t('noteCard.fallbackTitle')"
      >
        <p class="copy-fallback__title">{{ t('noteCard.fallbackTitle') }}</p>
        <p class="copy-fallback__hint">{{ t('noteCard.fallbackHint') }}</p>
        <textarea
          ref="textarea"
          class="copy-fallback__text"
          readonly
          spellcheck="false"
          :value="props.text"
          :aria-label="t('noteCard.fallbackTitle')"
          @mousedown.stop
        />
        <button type="button" class="copy-fallback__close" @click="close">
          {{ t('common.close') }}
        </button>
      </section>
    </div>
  </Teleport>
</template>

<style scoped>
.copy-fallback {
  position: fixed;
  inset: 0;
  z-index: 1200;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: rgb(20 18 15 / 42%);
}

.copy-fallback__panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
  width: min(560px, 100%);
  max-height: min(80vh, 640px);
  padding: 22px 22px 18px;
  border: 1px solid var(--line);
  border-radius: 14px;
  background: var(--paper-raised);
  box-shadow: 0 24px 60px -30px rgb(60 48 30 / 48%);
}

.copy-fallback__title {
  margin: 0;
  color: var(--ink);
  font-family: var(--serif);
  font-size: 15px;
  font-weight: 600;
  line-height: 1.5;
}

.copy-fallback__hint {
  margin: 0;
  color: var(--ink-faint);
  font-size: 11.5px;
  line-height: 1.6;
  letter-spacing: 0.02em;
}

.copy-fallback__text {
  flex: 1 1 auto;
  min-height: 120px;
  max-height: 46vh;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--paper);
  color: var(--ink-soft);
  font-family: var(--mono, ui-monospace, 'SFMono-Regular', monospace);
  font-size: 12px;
  line-height: 1.6;
  resize: none;
}

.copy-fallback__text:focus-visible {
  outline: 2px solid var(--moss);
  outline-offset: 1px;
}

.copy-fallback__close {
  align-self: flex-end;
  padding: 6px 14px;
  border: 1px solid var(--line);
  border-radius: 999px;
  background: var(--paper);
  color: var(--ink-soft);
  font: inherit;
  font-size: 12px;
  letter-spacing: 0.04em;
  cursor: pointer;
}

.copy-fallback__close:hover {
  border-color: var(--ink-ghost);
  color: var(--ink);
}

.copy-fallback__close:focus-visible {
  outline: 2px solid var(--moss);
  outline-offset: 2px;
}
</style>
