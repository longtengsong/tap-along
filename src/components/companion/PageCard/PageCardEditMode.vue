<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { tapAlongApi } from '@/api/tap-along';
import NoteIdBadge from '@/components/companion/PageCard/NoteIdBadge.vue';
import AppButton from '@/components/ui/AppButton.vue';
import NoteEditor from '@/renderer/note/NoteEditor.vue';
import type { NoteDoc } from '@/shared/note-doc';
import type { ImageCapabilityStatus } from '@/shared/providers';

const props = defineProps<{
  doc: NoteDoc;
  imageCapability?: ImageCapabilityStatus;
  /** 笔记 ID（`pages.id`）。新建态尚无 ID，故为可选。 */
  noteId?: number;
}>();

const emit = defineEmits<{
  'update:doc': [doc: NoteDoc];
  save: [];
  cancel: [];
}>();

const { t } = useI18n();
const uploadingCount = ref(0);
/** 只有真实存在且合法的 ID 才渲染徽标；无 ID 时既不占位也不报错。 */
const resolvedNoteId = computed(() =>
  typeof props.noteId === 'number' &&
  Number.isInteger(props.noteId) &&
  props.noteId > 0
    ? props.noteId
    : null,
);

const save = () => {
  if (uploadingCount.value > 0) {
    return;
  }

  emit('save');
};
</script>

<template>
  <div v-if="resolvedNoteId !== null" class="edit-meta">
    <NoteIdBadge :note-id="resolvedNoteId" />
  </div>
  <NoteEditor
    class="edit-area"
    :doc="doc"
    :aria-label="t('companion.editBodyAria')"
    :image-capability="imageCapability"
    :upload-image="tapAlongApi.createPageImage"
    autofocus
    @update:doc="emit('update:doc', $event)"
    @uploading-change="uploadingCount = $event"
  />
  <div class="edit-actions">
    <AppButton variant="text" @click="emit('cancel')">
      {{ t('common.cancel') }}
    </AppButton>
    <AppButton
      size="small"
      :disabled="uploadingCount > 0"
      :aria-busy="uploadingCount > 0"
      @click="save"
    >
      {{ t('actions.saveEdit') }}
    </AppButton>
  </div>
</template>

<style scoped>
.edit-meta {
  flex: none;
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 6px;
}

.edit-area {
  /* 卡片内部由父级 flex 分配高度：把编辑器自带的内部下限换成本调用点的
     下限，保留“正文区可被压缩、卡片不撑出会话列”的原有行为。 */
  --note-editor-min-height: 92px;
  min-height: 92px;
  margin-top: 12px;
  padding: 13px 15px;
  border: 0;
  border-radius: 10px;
  background: var(--line-soft);
  font-size: 15px;
  line-height: 1.85;
}

.edit-area:focus-within {
  box-shadow: inset 0 0 0 1px #d9d2c7;
}

/* 正文区高度跟随卡片实际可用高度（卡片是 flex 容器）；这里只做上界兜底，
   避免正文按内容撑高——图片再高也只在正文区内部滚动。 */
.edit-area :deep(.ProseMirror) {
  max-height: 100%;
}

.edit-actions {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 7px;
  margin-top: 10px;
}
</style>
