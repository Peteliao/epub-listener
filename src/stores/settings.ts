import { computed, ref, watch } from 'vue'
import { defineStore } from 'pinia'
import { WORKER_GAP_MS } from '@/core/text/pauseBudget'
import {
  DEFAULT_SETTINGS,
  READER_PALETTES,
  READER_THEME_ORDER,
  type PausePreset,
  type ReaderSettings,
  type ReaderTheme,
  type TtsEngine,
} from '@/types'

const STORAGE_KEY = 'shusheng.settings.v1'
const MILI_DEFAULT_VOICE_KEY = 'shusheng.mili-linxi-default.v1'
const POCKET_RETURN_KEY = 'shusheng.pocket-return-theme.v1'
const ENGINES: TtsEngine[] = ['system', 'sherpa']
const PAUSE_PRESETS: PausePreset[] = ['compact', 'standard', 'relaxed']

function persistStoredSettings(value: ReaderSettings): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(value))
  } catch {
    // Private browsing may reject writes; settings stay in memory.
  }
}

function readPocketReturnTheme(): ReaderTheme | null {
  try {
    const raw = window.localStorage.getItem(POCKET_RETURN_KEY)
    return READER_THEME_ORDER.includes(raw as ReaderTheme)
      ? (raw as ReaderTheme)
      : null
  } catch {
    return null
  }
}

function writePocketReturnTheme(theme: ReaderTheme | null): void {
  try {
    if (theme) window.localStorage.setItem(POCKET_RETURN_KEY, theme)
    else window.localStorage.removeItem(POCKET_RETURN_KEY)
  } catch {
    // The in-memory restore still covers a normal pocket exit.
  }
}

function syncPocketPageSurface(active: boolean): void {
  if (typeof document === 'undefined') return
  // iOS 26+ samples the page background for the status bar tint, so every
  // layer must be black for pocket mode rather than only the overlay.
  document.documentElement.classList.toggle('pocket-lock', active)
}

function sanitize(raw: unknown): ReaderSettings {
  const source =
    raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}

  const theme = READER_THEME_ORDER.includes(source.theme as ReaderTheme)
    ? (source.theme as ReaderTheme)
    : DEFAULT_SETTINGS.theme

  const fontSize =
    typeof source.fontSize === 'number' && Number.isFinite(source.fontSize)
      ? Math.min(28, Math.max(14, Math.round(source.fontSize)))
      : DEFAULT_SETTINGS.fontSize

  const rate =
    typeof source.rate === 'number' && Number.isFinite(source.rate)
      ? Math.min(2, Math.max(0.5, Math.round(source.rate * 10) / 10))
      : DEFAULT_SETTINGS.rate

  const voiceURI =
    typeof source.voiceURI === 'string' && source.voiceURI ? source.voiceURI : null

  const englishVoiceURI =
    typeof source.englishVoiceURI === 'string' && source.englishVoiceURI
      ? source.englishVoiceURI
      : null

  const englishVolume =
    typeof source.englishVolume === 'number' &&
    Number.isFinite(source.englishVolume)
      ? Math.min(1.2, Math.max(0.6, Math.round(source.englishVolume * 20) / 20))
      : DEFAULT_SETTINGS.englishVolume

  const englishRate =
    typeof source.englishRate === 'number' && Number.isFinite(source.englishRate)
      ? Math.min(1.4, Math.max(0.6, Math.round(source.englishRate * 10) / 10))
      : DEFAULT_SETTINGS.englishRate

  const autoScroll =
    typeof source.autoScroll === 'boolean'
      ? source.autoScroll
      : DEFAULT_SETTINGS.autoScroll

  const engine = ENGINES.includes(source.engine as TtsEngine)
    ? (source.engine as TtsEngine)
    : DEFAULT_SETTINGS.engine

  const aiVoiceId =
    typeof source.aiVoiceId === 'string' && source.aiVoiceId
      ? source.aiVoiceId
      : DEFAULT_SETTINGS.aiVoiceId

  const aiEnglishVoiceId =
    typeof source.aiEnglishVoiceId === 'string' && source.aiEnglishVoiceId
      ? source.aiEnglishVoiceId
      : DEFAULT_SETTINGS.aiEnglishVoiceId

  const aiVariant =
    source.aiVariant === 'full' || source.aiVariant === 'int8'
      ? source.aiVariant
      : source.aiVariant === 'auto'
        ? 'auto'
        : DEFAULT_SETTINGS.aiVariant

  const englishAi =
    typeof source.englishAi === 'boolean'
      ? source.englishAi
      : DEFAULT_SETTINGS.englishAi

  // Old `shusheng.settings.v1` blobs have no such key; defaulting to true
  // enables the offline Chinese route only when a pack is already downloaded.
  const preferChineseOffline =
    typeof source.preferChineseOffline === 'boolean'
      ? source.preferChineseOffline
      : DEFAULT_SETTINGS.preferChineseOffline

  const autoBookPolyphones =
    typeof source.autoBookPolyphones === 'boolean'
      ? source.autoBookPolyphones
      : DEFAULT_SETTINGS.autoBookPolyphones

  const groupSentences =
    typeof source.groupSentences === 'boolean'
      ? source.groupSentences
      : DEFAULT_SETTINGS.groupSentences

  const skipEnglishWhenLocked =
    typeof source.skipEnglishWhenLocked === 'boolean'
      ? source.skipEnglishWhenLocked
      : DEFAULT_SETTINGS.skipEnglishWhenLocked

  const pausePreset = PAUSE_PRESETS.includes(source.pausePreset as PausePreset)
    ? (source.pausePreset as PausePreset)
    : DEFAULT_SETTINGS.pausePreset

  const dialogueGapMs =
    typeof source.dialogueGapMs === 'number' && Number.isFinite(source.dialogueGapMs)
      ? Math.min(WORKER_GAP_MS.dialogueMax, Math.max(WORKER_GAP_MS.dialogueMin, Math.round(source.dialogueGapMs)))
      : DEFAULT_SETTINGS.dialogueGapMs

  const labNoiseScale =
    typeof source.labNoiseScale === 'number' && Number.isFinite(source.labNoiseScale)
      ? Math.min(1.5, Math.max(0.1, Math.round(source.labNoiseScale * 1000) / 1000))
      : null

  const labSilenceScale =
    typeof source.labSilenceScale === 'number' &&
    Number.isFinite(source.labSilenceScale)
      ? Math.min(1.5, Math.max(0.5, Math.round(source.labSilenceScale * 100) / 100))
      : DEFAULT_SETTINGS.labSilenceScale

  // The old opt-in selected what is now the default. Only an explicit new
  // native flag opts out, so existing true/false blobs both migrate to G2P.
  const labNativeFrontend =
    typeof source.labNativeFrontend === 'boolean'
      ? source.labNativeFrontend
      : DEFAULT_SETTINGS.labNativeFrontend

  return {
    theme,
    fontSize,
    rate,
    voiceURI,
    englishVoiceURI,
    englishVolume,
    englishRate,
    autoScroll,
    engine,
    aiVoiceId,
    aiEnglishVoiceId,
    aiVariant,
    englishAi,
    preferChineseOffline,
    autoBookPolyphones,
    groupSentences,
    skipEnglishWhenLocked,
    pausePreset,
    dialogueGapMs,
    labNoiseScale,
    labSilenceScale,
    labNativeFrontend,
  }
}

/**
 * The mili light pack used to default to Suqing. Linxi is now the intended
 * audiobook default, so a stored default-era choice moves to Linxi once; the
 * marker then lets an explicit switch back to Suqing (or Luchuan) persist.
 */
function migrateMiliDefaultVoice(settings: ReaderSettings, hasStored: boolean): ReaderSettings {
  try {
    if (window.localStorage.getItem(MILI_DEFAULT_VOICE_KEY)) return settings
    window.localStorage.setItem(MILI_DEFAULT_VOICE_KEY, '1')
  } catch {
    // Storage unavailable: fall through so a stored legacy blob still migrates.
  }
  if (!hasStored || settings.aiVoiceId !== 'mili-suqing') {
    return settings
  }
  const next = { ...settings, aiVoiceId: DEFAULT_SETTINGS.aiVoiceId }
  persistStoredSettings(next)
  return next
}

function loadSettings(): ReaderSettings {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    const parsed = raw ? sanitize(JSON.parse(raw)) : { ...DEFAULT_SETTINGS }
    return migrateMiliDefaultVoice(parsed, Boolean(raw))
  } catch {
    return { ...DEFAULT_SETTINGS }
  }
}

const POCKET_THEME: ReaderTheme = 'oled'

export const useSettingsStore = defineStore('settings', () => {
  const settings = ref<ReaderSettings>(loadSettings())
  const pendingPocketReturn = readPocketReturnTheme()
  if (pendingPocketReturn) {
    // A previous session ended inside pocket mode; put the hidden theme back.
    settings.value = sanitize({
      ...settings.value,
      theme: pendingPocketReturn,
    })
    writePocketReturnTheme(null)
    persistStoredSettings(settings.value)
  }
  const palette = computed(() => READER_PALETTES[settings.value.theme])
  // Pocket mode swaps the real theme so every consumer, including iOS status
  // bar tinting, sees the OLED palette; the previous theme is restored on exit.
  const pocketThemeActive = ref(false)
  let pocketReturnTheme: ReaderTheme | null = null
  const activeTheme = computed<ReaderTheme>(() => settings.value.theme)
  const activePalette = computed(() => READER_PALETTES[activeTheme.value])

  function setPocketThemeActive(active: boolean): void {
    syncPocketPageSurface(active)
    if (active === pocketThemeActive.value) return
    if (active) {
      pocketThemeActive.value = true
      pocketReturnTheme = settings.value.theme
      if (pocketReturnTheme !== POCKET_THEME) {
        writePocketReturnTheme(pocketReturnTheme)
        patch({ theme: POCKET_THEME })
      }
      return
    }
    const restore =
      pocketReturnTheme ?? readPocketReturnTheme() ?? DEFAULT_SETTINGS.theme
    pocketThemeActive.value = false
    pocketReturnTheme = null
    writePocketReturnTheme(null)
    if (settings.value.theme !== restore) patch({ theme: restore })
  }

  function patch(partial: Partial<ReaderSettings>): void {
    settings.value = sanitize({ ...settings.value, ...partial })
  }

  function reset(): void {
    settings.value = { ...DEFAULT_SETTINGS }
  }

  /** Reading appearance lives in the tune sheets; keep it out of speech resets. */
  function resetSpeech(): void {
    settings.value = sanitize({
      ...DEFAULT_SETTINGS,
      theme: settings.value.theme,
      fontSize: settings.value.fontSize,
      rate: settings.value.rate,
    })
  }

  watch(settings, persistStoredSettings, { deep: true })

  return {
    settings,
    palette,
    activeTheme,
    activePalette,
    setPocketThemeActive,
    patch,
    reset,
    resetSpeech,
  }
})
