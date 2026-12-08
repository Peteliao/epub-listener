<script setup lang="ts">
defineProps<{
  title: string
  hint?: string
  note?: string
  checked: boolean
  dirty?: boolean
  disabled?: boolean
}>()

const emit = defineEmits<{ toggle: []; revert: [] }>()
</script>

<template>
  <div class="switch-row" :class="{ 'is-dirty': dirty }">
    <div class="switch-copy">
      <div class="switch-copy__head">
        <h3 class="switch-row__title">{{ title }}</h3>
        <button
          v-if="dirty"
          type="button"
          class="switch-row__revert"
          @click="emit('revert')"
        >
          还原
        </button>
      </div>
      <p v-if="hint" class="switch-row__hint">{{ hint }}</p>
      <p v-if="note" class="switch-row__note">{{ note }}</p>
    </div>
    <button
      type="button"
      class="switch"
      role="switch"
      :aria-label="title"
      :aria-checked="checked"
      :disabled="disabled"
      :class="{ 'is-on': checked }"
      @click="emit('toggle')"
    >
      <span></span>
    </button>
  </div>
</template>

<style scoped>
.switch-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 20px;
}

.switch-copy {
  min-width: 0;
}

.switch-copy__head {
  display: flex;
  align-items: center;
  gap: 10px;
}

.switch-row__title {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: var(--app-fg);
}

.switch-row__revert {
  padding: 2px 8px;
  border: 1px solid color-mix(in srgb, var(--app-accent) 32%, transparent);
  border-radius: 999px;
  font-size: 10.5px;
  letter-spacing: 0.04em;
  color: var(--app-accent);
}

.switch-row__hint {
  margin: 5px 0 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--app-muted);
}

.switch-row__note {
  margin: 6px 0 0;
  font-size: 11.5px;
  line-height: 1.6;
  color: color-mix(in srgb, var(--app-accent) 72%, var(--app-muted));
}

.switch {
  flex: none;
  width: 50px;
  height: 30px;
  padding: 3px;
  border-radius: 999px;
  background: color-mix(in srgb, var(--app-fg) 16%, transparent);
  transition: background-color 0.2s ease, opacity 0.2s ease;
}

.switch span {
  display: block;
  width: 24px;
  height: 24px;
  border-radius: 50%;
  background: var(--app-ui);
  box-shadow: 0 2px 5px rgba(0, 0, 0, 0.18);
  transition: transform 0.2s ease;
}

.switch.is-on {
  background: var(--app-accent);
}

.switch.is-on span {
  transform: translateX(20px);
  background: var(--app-bg);
}

.switch:disabled {
  opacity: 0.4;
}
</style>
