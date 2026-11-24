<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { EditorContent, useEditor } from '@tiptap/vue-3';
import type { JSONContent } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import HardBreak from '@tiptap/extension-hard-break';
import { History } from '@tiptap/extension-history';
import Paragraph from '@tiptap/extension-paragraph';
import Placeholder from '@tiptap/extension-placeholder';
import Text from '@tiptap/extension-text';
import { i18n } from '@/i18n';
import { ERROR_MESSAGE_KEYS, type AppErrorCode } from '@/shared/errors';
import { countNoteImages } from '@/shared/note-doc';
import type { ImageCapabilityStatus } from '@/shared/providers';
import type { NoteDoc } from '@/shared/note-doc';
import { NoteImage } from './note-image-node';
import { claimImagePrivacyNotice } from './image-privacy';
import {
  extractImageFiles,
  NoteImageUploader,
  type UploadPageImage,
} from './image-upload';

const props = withDefaults(
  defineProps<{
    doc: NoteDoc;
    ariaLabel: string;
    placeholder?: string;
    autofocus?: boolean;
    invalid?: boolean;
    imageCapability?: ImageCapabilityStatus;
    uploadImage: UploadPageImage;
  }>(),
  {
    placeholder: '',
    autofocus: false,
    invalid: false,
    imageCapability: 'unknown',
  },
);

const emit = defineEmits<{
  'update:doc': [doc: NoteDoc];
  'uploading-change': [count: number];
  'image-error': [errorCode: AppErrorCode];
}>();

const imageError = ref<AppErrorCode | null>(null);
const showPrivacyNotice = ref(false);
const showUnsupportedNotice = computed(
  () =>
    props.imageCapability === 'unsupported' && countNoteImages(props.doc) > 0,
);
let uploader: NoteImageUploader | null = null;

const dismissPrivacyNotice = () => {
  showPrivacyNotice.value = false;
};

const editor = useEditor({
  extensions: [
    Document,
    Paragraph,
    Text,
    HardBreak,
    History,
    NoteImage,
    Placeholder.configure({
      placeholder: props.placeholder,
      showOnlyWhenEditable: true,
    }),
  ],
  content: props.doc as JSONContent,
  autofocus: props.autofocus ? 'end' : false,
  editorProps: {
    attributes: {
      role: 'textbox',
      'aria-multiline': 'true',
      'aria-label': props.ariaLabel,
      'aria-invalid': props.invalid ? 'true' : 'false',
      spellcheck: 'true',
    },
    handlePaste: (_view, event) => {
      const files = extractImageFiles(event.clipboardData);

      if (files.length === 0 || !uploader) {
        return false;
      }

      event.preventDefault();
      imageError.value = null;
      uploader.addFiles(files);
      return true;
    },
  },
  onUpdate: ({ editor: current }) => {
    emit('update:doc', current.getJSON() as unknown as NoteDoc);
  },
});

watch(
  editor,
  (instance) => {
    if (!instance) {
      uploader = null;
      return;
    }

    uploader = new NoteImageUploader(instance, props.uploadImage, {
      onUploadingChange: (count) => {
        emit('uploading-change', count);
      },
      onError: (errorCode) => {
        imageError.value = errorCode;
        emit('image-error', errorCode);
      },
      onImageUploaded: () => {
        if (claimImagePrivacyNotice(localStorage)) {
          showPrivacyNotice.value = true;
        }
      },
    });
  },
  { immediate: true },
);

watch(
  () => props.invalid,
  (invalid) => {
    editor.value?.view.dom.setAttribute(
      'aria-invalid',
      invalid ? 'true' : 'false',
    );
  },
);

const focus = () => {
  editor.value?.commands.focus();
};

defineExpose({ focus });
</script>

<template>
  <div
    class="note-editor"
    :class="{
      'note-editor--invalid': invalid,
    }"
  >
    <EditorContent class="note-editor__content" :editor="editor" />
    <p v-if="imageError" class="note-editor__error" role="alert">
      {{ i18n.global.t(ERROR_MESSAGE_KEYS[imageError]) }}
    </p>
    <p v-if="showUnsupportedNotice" class="note-editor__notice" role="status">
      {{ i18n.global.t('noteImage.unsupportedNotice') }}
    </p>
    <div v-if="showPrivacyNotice" class="note-editor__privacy" role="status">
      <span>{{ i18n.global.t('noteImage.privacyNotice') }}</span>
      <button type="button" @click="dismissPrivacyNotice">
        {{ i18n.global.t('noteImage.privacyDismiss') }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.note-editor {
  flex: 1;
  min-width: 0;
  max-width: 100%;
  /* 内部下限：父级没有确定高度时（例如被放进普通块容器的调用点），
     编辑器仍保有可用高度，而不是塌成 0。调用点若自己分配高度
     （卡片 flex 分配 / 新建页 flex:1 + min-height），用自定义属性
     把这个兜底换成自己的下限，从而不干扰父级分配。 */
  min-height: var(--note-editor-min-height, 180px);
  display: flex;
  flex-direction: column;
  color: inherit;
  font: inherit;
  line-height: inherit;
}

/* 编辑器内容壳（EditorContent 的 div）：必须是可压缩的 flex 容器，
   否则它会切断 .note-editor → .ProseMirror 的高度链，正文按内容撑高。 */
.note-editor__content {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  /* 尺寸包含：正文内容不参与卡片/表单的内在高度计算，
     编辑区高度只由父容器分配，长图/长文不会挤占同列的对话区。 */
  container-type: size;
}

.note-editor :deep(.ProseMirror) {
  flex: 1;
  min-width: 0;
  max-width: 100%;
  min-height: 0;
  overflow-y: auto;
  outline: none;
  white-space: pre-wrap;
  word-break: break-word;
  overflow-wrap: anywhere;
}

.note-editor :deep(.ProseMirror img) {
  max-width: 100%;
  /* 与 NoteImageNodeView 保持一致：先给视口兜底，再有条件地按编辑区高度 */
  max-height: 70vh;
  height: auto;
  object-fit: contain;
}

/* 闸门同上：容器高度确定时才把 cqh 生效，否则回落到 70vh。 */
@container (min-height: 1px) {
  .note-editor :deep(.ProseMirror img) {
    max-height: min(70vh, 90cqh);
  }
}

.note-editor :deep(.ProseMirror p) {
  margin: 0;
}

.note-editor :deep(.ProseMirror p + p) {
  margin-top: 0.6em;
}

.note-editor :deep(.ProseMirror p.is-editor-empty:first-child::before) {
  content: attr(data-placeholder);
  float: left;
  height: 0;
  color: var(--ink-faint);
  pointer-events: none;
}

.note-editor--invalid {
  box-shadow: inset 0 0 0 1px #c99a8e;
}

.note-editor__error {
  margin: 8px 0 0;
  color: #8f6358;
  font-size: 12px;
  line-height: 1.5;
}

.note-editor__notice {
  margin: 8px 0 0;
  color: var(--ink-faint);
  font-size: 12px;
  line-height: 1.5;
}

.note-editor__privacy {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  margin: 8px 0 0;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--line-soft);
  color: var(--ink-soft);
  font-size: 11.5px;
  line-height: 1.55;
}

.note-editor__privacy button {
  flex-shrink: 0;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--moss);
  font: inherit;
  cursor: pointer;
}
</style>
