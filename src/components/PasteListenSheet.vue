<script setup lang="ts">
import { ref, watch } from 'vue'
import Sheet from './Sheet.vue'

const props = defineProps<{
  open: boolean
  busy?: boolean
}>()

const emit = defineEmits<{
  close: []
  submit: [text: string]
}>()

const text = ref('')
const error = ref('')
const reading = ref(false)

watch(
  () => props.open,
  (open) => {
    if (!open) return
    text.value = ''
    error.value = ''
    reading.value = false
  },
)

async function pasteFromClipboard(): Promise<void> {
  if (reading.value || props.busy) return
  reading.value = true
  error.value = ''
  try {
    const clipboard = navigator.clipboard
    if (!clipboard || typeof clipboard.readText !== 'function') {
      throw new Error('clipboard unavailable')
    }
    const value = await clipboard.readText()
    if (!value.trim()) {
      error.value = '剪贴板里没有可朗读的文字，可以直接粘贴到下方。'
      return
    }
    text.value = value
  } catch {
    error.value = '无法读取剪贴板，请在下方输入框长按粘贴。'
  } finally {
    reading.value = false
  }
}

function submit(): void {
  if (props.busy) return
  if (!text.value.trim()) {
    error.value = '请先粘贴要朗读的内容。'
    return
  }
  error.value = ''
  emit('submit', text.value)
}
</script>

<template>
  <Sheet
    :open="open"
    title="粘贴朗读"
    subtitle="把复制的文字放进随手听，不加入普通书架。"
    @close="emit('close')"
  >
    <div class="paste-sheet">
      <label class="paste-sheet__label" for="paste-listen-text">
        要朗读的文字
      </label>
      <textarea
        id="paste-listen-text"
        v-model="text"
        class="paste-sheet__input"
        rows="8"
        maxlength="250000"
        placeholder="在这里长按粘贴，或点击下方「从剪贴板粘贴」。"
        :disabled="busy"
        @input="error = ''"
      ></textarea>
      <p v-if="error" class="paste-sheet__error" role="alert">{{ error }}</p>
      <button
        type="button"
        class="paste-sheet__paste"
        :disabled="busy || reading"
        @click="pasteFromClipboard"
      >
        {{ reading ? '正在读取剪贴板…' : '从剪贴板粘贴' }}
      </button>
      <div class="paste-sheet__actions">
        <button
          type="button"
          class="paste-sheet__btn"
          :disabled="busy"
          @click="emit('close')"
        >
          取消
        </button>
        <button
          type="button"
          class="paste-sheet__btn paste-sheet__btn--primary"
          :disabled="busy"
          @click="submit"
        >
          {{ busy ? '正在准备…' : '开始朗读' }}
        </button>
      </div>
    </div>
  </Sheet>
</template>

<style scoped>
.paste-sheet {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.paste-sheet__label {
  font-size: 12px;
  font-weight: 600;
  color: var(--app-muted);
}

.paste-sheet__input {
  width: 100%;
  min-height: 168px;
  resize: vertical;
  padding: 13px 14px;
  border: 1px solid var(--app-line);
  border-radius: 14px;
  background: color-mix(in srgb, var(--app-ui) 72%, var(--app-bg));
  color: var(--app-fg);
  font: inherit;
  font-size: 14px;
  line-height: 1.75;
  outline: none;
}

.paste-sheet__input:focus {
  border-color: color-mix(in srgb, var(--app-accent) 50%, var(--app-line));
}

.paste-sheet__input:disabled {
  opacity: 0.65;
}

.paste-sheet__error {
  margin: -4px 0 0;
  font-size: 12px;
  line-height: 1.5;
  color: #c8553d;
}

.paste-sheet__paste {
  align-self: flex-start;
  padding: 7px 12px;
  border: 1px solid var(--app-line);
  border-radius: 999px;
  font-size: 12px;
  color: var(--app-accent);
}

.paste-sheet__paste:disabled {
  opacity: 0.5;
}

.paste-sheet__actions {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  margin-top: 6px;
}

.paste-sheet__btn {
  min-width: 94px;
  height: 44px;
  padding: 0 18px;
  border: 1px solid var(--app-line);
  border-radius: 999px;
  font-size: 13.5px;
  font-weight: 600;
  color: var(--app-fg);
}

.paste-sheet__btn--primary {
  border-color: transparent;
  background: var(--app-accent);
  color: var(--app-bg);
}

.paste-sheet__btn:disabled {
  opacity: 0.55;
}
</style>
