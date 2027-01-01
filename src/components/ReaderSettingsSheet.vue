<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type {
  AiModelStatus,
  AiPackStatus,
  AiVariantPreference,
} from '@/core/tts/AiModel'
import type { BookLexiconStatus } from '@/core/tts/BookLexiconService'
import { isIOSDevice } from '@/core/tts/systemVoice'
import type { ReaderDiagnostics } from '@/core/player/ReaderController'
import type { MediaSinkDiagnostics } from '@/core/tts/MediaAudioSink'
import {
  detectDisplayMode,
  flightRecorder,
  type FlightRecorderEvent,
} from '@/core/system/FlightRecorder'
import type { RealLoadResult } from '@/core/system/LockScreenProbe'
import type {
  PausePreset,
  ReaderSettings,
  VoiceOption,
} from '@/types'
import { DEFAULT_SETTINGS, PAUSE_PRESET_SCALES } from '@/types'
import AppIcon from './AppIcon.vue'
import LockScreenProbePanel from './LockScreenProbePanel.vue'
import SettingSwitchRow from './SettingSwitchRow.vue'
import Sheet from './Sheet.vue'
import VoicePackCard from './VoicePackCard.vue'

const props = defineProps<{
  open: boolean
  settings: ReaderSettings
  voices: VoiceOption[]
  englishVoices: VoiceOption[]
  ai: AiModelStatus | null
  bookLexicon: BookLexiconStatus | null
  isPlaying: boolean
  diagnostics: ReaderDiagnostics | null
  buildId: string
  reportCount: number
  runRealLoad?: () => Promise<RealLoadResult>
}>()

const emit = defineEmits<{
  close: []
  patch: [value: Partial<ReaderSettings>]
  resetSpeech: []
  notice: [message: string]
  previewVoice: [voiceURI: string | null]
  previewEnglishVoice: [voiceURI: string | null]
  refreshVoices: []
  downloadAi: [packId: string, voiceId?: string]
  removeAi: [packId: string]
  openStats: []
  openFeedback: []
  openReports: []
  openTour: []
}>()

const isIos = isIOSDevice()

const LAB_KEY = 'shusheng:lab'

function resolveLabMode(): boolean {
  if (import.meta.env.DEV) return true
  try {
    const param = new URLSearchParams(window.location.search).get('lab')
    if (param === '1') {
      window.localStorage.setItem(LAB_KEY, '1')
      return true
    }
    if (param === '0') {
      window.localStorage.removeItem(LAB_KEY)
      return false
    }
    // The home-screen PWA usually opens without a query string; remember the
    // flag so the probe can be reached there as well.
    return window.localStorage.getItem(LAB_KEY) === '1'
  } catch {
    return false
  }
}

const labMode = resolveLabMode()
const showDiagnostics = ref(false)

type SettingsTab = 'speech' | 'voice' | 'english' | 'advanced'

const TABS: Array<{ id: SettingsTab; label: string }> = [
  { id: 'speech', label: '朗读' },
  { id: 'voice', label: '音色' },
  { id: 'english', label: '英文' },
  { id: 'advanced', label: '高级' },
]

/** Reading appearance (theme/font/rate) is owned by the tune sheets. */
const TAB_KEYS: Record<SettingsTab, Array<keyof ReaderSettings>> = {
  speech: [
    'engine',
    'preferChineseOffline',
    'autoScroll',
    'groupSentences',
    'pausePreset',
    'autoBookPolyphones',
  ],
  voice: ['aiVoiceId', 'aiVariant', 'voiceURI'],
  english: [
    'englishAi',
    'aiEnglishVoiceId',
    'skipEnglishWhenLocked',
    'englishVoiceURI',
    'englishVolume',
    'englishRate',
  ],
  advanced: [
    'dialogueGapMs',
    'labNoiseScale',
    'labSilenceScale',
    'labNativeFrontend',
  ],
}

const activeTab = ref<SettingsTab>('speech')

function isDirty(key: keyof ReaderSettings): boolean {
  return props.settings[key] !== DEFAULT_SETTINGS[key]
}

function revert(key: keyof ReaderSettings): void {
  emit('patch', { [key]: DEFAULT_SETTINGS[key] } as Partial<ReaderSettings>)
}

function tabDirty(tab: SettingsTab): boolean {
  return TAB_KEYS[tab].some(isDirty)
}

const dirtyCount = computed(
  () => Object.values(TAB_KEYS).flat().filter(isDirty).length,
)

const PAUSE_PRESETS: Array<{ value: PausePreset; label: string; hint: string }> = [
  { value: 'compact', label: '紧凑', hint: `${PAUSE_PRESET_SCALES.compact}×` },
  { value: 'standard', label: '自然', hint: `${PAUSE_PRESET_SCALES.standard}×` },
  { value: 'relaxed', label: '舒缓', hint: `${PAUSE_PRESET_SCALES.relaxed}×` },
]

const AI_PHASE_LABELS: Record<AiModelStatus['phase'], string> = {
  unsupported: '不支持',
  loading: '读取中',
  missing: '未下载',
  downloading: '下载中',
  ready: '已就绪',
  error: '出错',
}

const confirmRemoveId = ref<string | null>(null)
const confirmReset = ref(false)
const pendingVoice = ref<{ packId: string; voiceId: string } | null>(null)

const selectedSystemVoice = computed(
  () =>
    props.voices.find((voice) => voice.uri === props.settings.voiceURI) ?? null,
)
const systemVoiceSummary = computed(() => {
  const selected = selectedSystemVoice.value
  if (selected) {
    return `${selected.name}${selected.quality === 'enhanced' ? ' · 增强' : ''}`
  }
  if (props.voices.length) return `自动选择（${props.voices.length} 个中文音色可用）`
  return '使用设备自带中文语音'
})

const selectedPack = computed<AiPackStatus | null>(() => {
  const ai = props.ai
  if (!ai?.selectedVoice) return null
  return (
    ai.packs.find((pack) => pack.id === ai.selectedVoice?.packId) ?? null
  )
})
const aiReady = computed(() => selectedPack.value?.phase === 'ready')
const englishPack = computed<AiPackStatus | null>(
  () => props.ai?.englishPack ?? null,
)
const englishVoicePack = computed<AiPackStatus | null>(() => {
  const voice = props.ai?.englishVoice
  if (!voice) return englishPack.value
  return (
    props.ai?.packs.find((pack) => pack.id === voice.packId) ??
    (englishPack.value?.id === voice.packId ? englishPack.value : null)
  )
})
const englishPackReady = computed(
  () => englishVoicePack.value?.phase === 'ready',
)
// 离线英文只有在所选中文音色拥有同引擎英文声线时才真正生效（如 mili / Hojo
// 双语包，或山岚 + Kristin）。纯中文引擎（绿豆）没有英文声线，英文段落回落
// 系统语音，不能把已下载的 Kristin 当作当前生效的英文离线音色。
const englishVoiceAvailable = computed(() => Boolean(props.ai?.englishVoice))
const englishOfflineReady = computed(
  () => englishVoiceAvailable.value && englishPackReady.value,
)
const aiDownloading = computed(
  () =>
    Boolean(
      props.ai?.packs.some((pack) => pack.phase === 'downloading') ||
        englishPack.value?.phase === 'downloading',
    ),
)
const aiVoiceLabel = computed(() => props.ai?.selectedVoice?.label || '山岚')
const englishVoiceLabel = computed(
  () =>
    props.ai?.englishVoice?.label ??
    englishPack.value?.voices[0]?.label ??
    '英文音色',
)
const chinesePacks = computed<AiPackStatus[]>(() => {
  if (!props.ai?.supported) return []
  const selectedPackId = props.ai.selectedVoice?.packId
  return props.ai.packs
    .filter((pack) => pack.lang !== 'en')
    .sort(
      (left, right) =>
        Number(right.id === selectedPackId) - Number(left.id === selectedPackId),
    )
})
const selectedVoiceId = computed(() => props.ai?.selectedVoiceId ?? null)
const englishAiActive = computed(
  () => props.settings.englishAi && englishOfflineReady.value,
)
const sherpaEnglishSelected = computed(
  () =>
    englishAiActive.value &&
    Boolean(
      englishPack.value &&
        props.ai?.englishVoice?.packId === englishPack.value.id,
    ),
)
const aiUsable = computed(() => aiReady.value || englishPackReady.value)
const packBusy = computed(
  () =>
    props.isPlaying ||
    Boolean(props.ai?.packs.some((pack) => pack.phase === 'downloading')) ||
    englishPack.value?.phase === 'downloading',
)

/**
 * The three routing switches (engine, preferChineseOffline, voice choice) are
 * presented as one choice; keep the stored pair in sync with what the listener
 * picked so the underlying routing stays untouched.
 */
type SpeechMode = 'system' | 'zh-offline' | 'all-offline'

const speechMode = computed<SpeechMode>(() => {
  if (props.settings.engine === 'sherpa') return 'all-offline'
  return props.settings.preferChineseOffline ? 'zh-offline' : 'system'
})

/** Mirrors ReaderController.chineseOfflineActive(). */
const chineseOfflineReady = computed(
  () =>
    Boolean(props.ai?.supported) &&
    props.ai?.selectedVoice?.modelType === 'matcha' &&
    aiReady.value,
)

const chineseRouteLabel = computed(() => {
  if (speechMode.value === 'system') return '系统语音'
  if (speechMode.value === 'all-offline' && aiReady.value) {
    return `离线 · ${aiVoiceLabel.value}`
  }
  return chineseOfflineReady.value
    ? `离线 · ${aiVoiceLabel.value}`
    : '系统语音（离线音色未就绪）'
})

const englishRouteLabel = computed(() => {
  if (speechMode.value === 'all-offline' && englishAiActive.value) {
    return `离线 · ${englishVoiceLabel.value}`
  }
  return '系统语音'
})

const routeSummary = computed(
  () => `中文：${chineseRouteLabel.value} · 英文：${englishRouteLabel.value}`,
)

const systemModeDesc = computed(() =>
  isIos
    ? '调用 iPhone / iPad 自带音色，无需下载'
    : '调用设备自带语音，无需下载',
)

const zhOfflineDesc = computed(() =>
  chineseOfflineReady.value
    ? `中文由「${aiVoiceLabel.value}」本机合成并应用读音表，英文仍用系统语音`
    : '下载中文音色包后，中文改由本机合成；未就绪前仍用系统语音',
)

const allOfflineDesc = computed(() => {
  if (aiReady.value) {
    return englishOfflineReady.value
      ? '中英文都由本机合成，锁屏后可以继续朗读'
      : '中文由本机合成；英文仍用系统语音，锁屏时默认跳过英文'
  }
  if (englishPackReady.value) return '英文音色已就绪；中文仍需下载音色包'
  return '需要先下载一个离线音色包'
})

const allOfflineTag = computed(() => {
  if (speechMode.value === 'all-offline') return null
  if (aiUsable.value) return '已就绪'
  if (aiDownloading.value) return '下载中'
  if (props.ai && !props.ai.supported) return '不支持'
  if (props.ai?.phase === 'error') return '出错'
  if (!props.ai || !props.ai.packs.length) return '读取中'
  return '未下载'
})

const modeDirty = computed(
  () => isDirty('engine') || isDirty('preferChineseOffline'),
)

const chinesePackSummary = computed(() => {
  if (!props.ai?.supported) return '当前浏览器不支持离线 AI 音色'
  if (aiReady.value) return `当前使用 ${aiVoiceLabel.value}`
  return `已选择 ${aiVoiceLabel.value}，下载后即可使用`
})

const systemVoiceStatus = computed(() =>
  speechMode.value === 'system'
    ? `当前使用：${systemVoiceSummary.value}`
    : `离线音色不可用时回退：${systemVoiceSummary.value}`,
)

const englishAiNote = computed(() => {
  if (speechMode.value !== 'all-offline') {
    return '仅在「全部离线 AI」方式下生效；当前英文走系统语音。'
  }
  if (!englishVoiceAvailable.value) {
    return '当前中文音色为纯中文，英文段落仍用系统英文语音，锁屏时默认跳过；切换到山岚、mili 或 Hojo 等支持英文离线的中文音色后可用。'
  }
  if (!props.settings.englishAi) return '已关闭：英文段落改用系统英文语音。'
  if (englishPackReady.value) {
    return `已生效：英文由「${englishVoiceLabel.value}」本机合成，锁屏可续读。`
  }
  if (selectedPack.value?.lang === 'bi' && selectedPack.value.phase !== 'ready') {
    return '下载当前双语音色包后，中文、英文与中英混排都由同一音色本机合成；未就绪前仍用系统英文语音。'
  }
  return '英文音色包未就绪，暂由系统英文语音朗读。'
})

const bookLexiconNote = computed(() => {
  if (!props.settings.autoBookPolyphones) return '已关闭。重新打开后生效。'
  const status = props.bookLexicon
  if (!status || status.phase === 'idle') return '使用开源音色时自动生成'
  if (status.phase === 'generating') return '正在分析本书，可先直接朗读'
  if (status.phase === 'ready') {
    if (status.truncated) {
      return `已补充 ${status.entries} 条，${status.truncated} 条候选超限`
    }
    return status.entries
      ? `已补充 ${status.entries} 条读音`
      : '本书暂无需补充的词'
  }
  if (status.phase === 'error') return status.message || '生成失败'
  return ''
})

// F4: read-only book pronunciation checkup summary.
const bookCheckup = computed(() => props.bookLexicon?.diagnostics ?? null)
const bookCheckupNote = computed(() => {
  const d = bookCheckup.value
  if (!d) return ''
  return `生僻字 ${d.rareHan} · 原生读法 ${d.nativeFallback} · 落单地 ${d.standaloneDe} · 语气词 ${d.weakNeutral} · 多音冲突 ${d.polyphoneConflicts}`
})

function exportBookCheckup(): void {
  const d = bookCheckup.value
  if (!d) return
  const rows = [
    '# 本书读音体检（山岚 v0.5.0）：只读统计，供人工反馈复核',
    JSON.stringify({ schema: 'shanlan-book-checkup-v1', ...d }),
  ].join('\n')
  try {
    const url = URL.createObjectURL(new Blob([rows], { type: 'application/jsonl' }))
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = 'shanlan-book-checkup.jsonl'
    anchor.click()
    URL.revokeObjectURL(url)
    emit('notice', '本书读音体检已导出。')
  } catch {
    emit('notice', '导出失败，请重试。')
  }
}

watch(
  () => props.open,
  (open) => {
    if (!open) return
    confirmRemoveId.value = null
    confirmReset.value = false
    pendingVoice.value = null
    activeTab.value = 'speech'
  },
)

watch(
  () => props.ai?.packs.map((pack) => `${pack.id}:${pack.phase}`).join('|') ?? '',
  () => {
    const pending = pendingVoice.value
    if (!pending) return
    const pack = props.ai?.packs.find((item) => item.id === pending.packId)
    if (!pack || pack.phase === 'ready') pendingVoice.value = null
  },
)

watch(
  () => [props.voices.length, props.settings.voiceURI] as const,
  () => {
    const uri = props.settings.voiceURI
    if (!uri || !props.voices.length) return
    if (!props.voices.some((voice) => voice.uri === uri)) {
      emit('patch', { voiceURI: null })
    }
  },
  { immediate: true },
)

watch(
  () => [props.englishVoices.length, props.settings.englishVoiceURI] as const,
  () => {
    const uri = props.settings.englishVoiceURI
    if (!uri || !props.englishVoices.length) return
    if (!props.englishVoices.some((voice) => voice.uri === uri)) {
      emit('patch', { englishVoiceURI: null })
    }
  },
  { immediate: true },
)

const noiseValue = computed(
  () =>
    props.settings.labNoiseScale ??
    props.diagnostics?.stats?.noiseScale ??
    0.667,
)

const diagnosticRows = computed<Array<{ label: string; value: string }>>(() => {
  const diag = props.diagnostics
  const rows: Array<{ label: string; value: string }> = []
  if (diag) {
    const activeEngine = diag.activeEngine ?? diag.engine
    const engineText = engineLabel(activeEngine)
    rows.push(
      {
        label: '引擎',
        value:
          diag.aiFallback && activeEngine === 'system'
            ? `${engineText}（离线音色回退）`
            : engineText,
      },
      {
        label: '音色',
        value:
          activeEngine === 'sherpa'
            ? diag.activeLang === 'en'
              ? englishVoiceLabel.value
              : diag.voiceLabel
            : selectedSystemVoice.value?.name ?? '自动选择',
      },
      {
        label: '读音词典',
        value: `v${diag.bookLexiconVersion} · ${diag.curatedHash}`,
      },
      { label: '句组', value: `${diag.units} 组 / ${diag.sentences} 句` },
      {
        label: '最近合成前端',
        value: diag.frontend
          ? `${diag.frontend}${diag.frontendTokens === null ? '' : ` · ${diag.frontendTokens} tokens`}`
          : '等待合成',
      },
    )
    const stats = diag.stats
    if (stats) {
      rows.push(
        {
          label: '采样率',
          value: `${(stats.sampleRate / 1000).toFixed(2)} kHz`,
        },
        {
          label: '初始化',
          value: `${formatMs(stats.initMs)} · 预热 ${formatMs(stats.warmupMs)}`,
        },
        {
          label: '合成',
          value: `${stats.synthCount} 次 · 平均 ${formatMs(stats.averageSynthMs)}`,
        },
        { label: '实时率', value: formatRtf(stats.lastRtf) },
        {
          label: '缓存',
          value: `命中 ${stats.cacheHits} · 未命中 ${stats.cacheMisses}`,
        },
        {
          label: '队列',
          value: `等待 ${stats.pending} · 取消 ${stats.cancelled}`,
        },
        { label: 'WASM 内存（容量）', value: formatBytes(stats.heapBytes) },
        {
          label: '参数',
          value: `noise ${formatScale(diag.noiseScale)} · silence ${formatScale(
            diag.silenceScale,
          )}`,
        },
      )
    } else {
      rows.push({ label: '音色包', value: AI_PHASE_LABELS[diag.aiPhase] })
    }
    const englishStats = diag.englishStats
    if (englishStats) {
      rows.push(
        {
          label: '英文音色',
          value: `${(englishStats.sampleRate / 1000).toFixed(2)} kHz · RTF ${formatRtf(
            englishStats.lastRtf,
          )}`,
        },
        {
          label: '英文合成',
          value: `${englishStats.synthCount} 次 · 平均 ${formatMs(
            englishStats.averageSynthMs,
          )}`,
        },
      )
    }
    rows.push({ label: '播放通道', value: sinkLabel(diag.sink) })
    rows.push(
      {
        label: '音频缓存',
        value: `${formatBytes(diag.cache.audioBytes)} / ${diag.cache.entries} 条`,
      },
      {
        label: 'WAV 缓存',
        value: `${formatBytes(diag.cache.wavBytes)} · pinned ${diag.cache.pinned}`,
      },
      {
        label: 'Blob',
        value: `${diag.sink.blobCount} 个 · ${formatBytes(diag.sink.blobBytes)} · live ${diag.sink.liveCount}`,
      },
    )
    if (diag.memfs) {
      rows.push({
        label: 'Worker MEMFS',
        value: `${diag.memfs.memfsFiles} 个文件 · ${formatBytes(diag.memfs.memfsBytes)}`,
      })
    }
  }
  rows.push({ label: '构建', value: props.buildId })
  return rows
})

const diagnosticsSummary = computed(() => {
  const diag = props.diagnostics
  if (!diag) return `构建 ${props.buildId} · 开始朗读后显示实时数据`
  const activeEngine = diag.activeEngine ?? diag.engine
  const voice =
    activeEngine === 'sherpa'
      ? diag.voiceLabel
      : selectedSystemVoice.value?.name ?? '自动选择'
  const rtf = diag.stats ? ` · 实时率 ${formatRtf(diag.stats.lastRtf)}` : ''
  return `${engineLabel(activeEngine)} · ${voice}${rtf}`
})

const SINK_STATES: Record<string, string> = {
  idle: '空闲',
  keepalive: '保活',
  playing: '播放中',
  gap: '停顿',
}

function sinkLabel(sink: MediaSinkDiagnostics): string {
  const mode = sink.mode === 'media' ? '媒体元素' : 'WebAudio 备用'
  const state = SINK_STATES[sink.state] ?? sink.state
  const recoveries = sink.recoveries > 0 ? ` · 自愈 ${sink.recoveries}` : ''
  const stalls = sink.stalls > 0 ? ` · 中断 ${sink.stalls}` : ''
  const stale = sink.staleEvents > 0 ? ` · 旧事件 ${sink.staleEvents}` : ''
  const base = `${mode} · ${state}${recoveries}${stalls}${stale}`
  return sink.lastError ? `${base} · ${sink.lastError}` : base
}

const flightCopied = ref(false)
const flightShowRaw = ref(false)
const flightRaw = ref('')
const flightEvents = computed<FlightRecorderEvent[]>(() => {
  void props.diagnostics
  return flightRecorder.snapshot().slice(-12)
})
let flightCopyTimer: number | null = null

function flightReport(): string {
  return flightRecorder.formatReport({
    buildId: props.buildId,
  })
}

async function copyFlightRecorder(): Promise<void> {
  const text = flightReport()
  try {
    if (!navigator.clipboard?.writeText) throw new Error('clipboard unavailable')
    await navigator.clipboard.writeText(text)
    flightCopied.value = true
    flightShowRaw.value = false
    if (flightCopyTimer !== null) window.clearTimeout(flightCopyTimer)
    flightCopyTimer = window.setTimeout(() => {
      flightCopied.value = false
      flightCopyTimer = null
    }, 2400)
  } catch {
    flightRaw.value = text
    flightShowRaw.value = true
    emit('notice', '无法写入剪贴板，请长按下方文本手动复制。')
  }
}

function clearFlightRecorder(): void {
  flightRecorder.clear()
  flightCopied.value = false
  flightShowRaw.value = false
  flightRaw.value = ''
}

function selectFlightRaw(event: FocusEvent): void {
  const target = event.target
  if (target instanceof HTMLTextAreaElement) target.select()
}

function flightLine(event: FlightRecorderEvent): string {
  const time = new Date(event.t)
  const pad = (value: number) => String(value).padStart(2, '0')
  const clock = `${pad(time.getHours())}:${pad(time.getMinutes())}:${pad(
    time.getSeconds(),
  )}`
  const detail = event.d ? ` ${JSON.stringify(event.d)}` : ''
  return `${clock} ${event.k}${detail}`
}

const flightMode = computed(() => detectDisplayMode())

function engineLabel(engine: ReaderSettings['engine'] | null): string {
  if (!engine) return '待命'
  return engine === 'sherpa' ? '离线 AI' : '系统语音'
}

function formatMs(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return '—'
  }
  if (value >= 1000) return `${(value / 1000).toFixed(1)} s`
  return `${Math.round(value)} ms`
}

function formatRtf(value: number | null): string {
  return value === null || !Number.isFinite(value) ? '—' : value.toFixed(2)
}

function formatScale(value: number | null): string {
  return value === null ? '默认' : value.toFixed(2)
}

function isPackSelected(pack: AiPackStatus): boolean {
  return props.ai?.selectedVoice?.packId === pack.id
}

function pendingLabel(pack: AiPackStatus): string | null {
  if (pendingVoice.value?.packId !== pack.id) return null
  return (
    pack.voices.find((voice) => voice.id === pendingVoice.value?.voiceId)
      ?.label ?? null
  )
}

function pendingVoiceId(pack: AiPackStatus): string | undefined {
  return pendingVoice.value?.packId === pack.id
    ? pendingVoice.value.voiceId
    : undefined
}

function formatBytes(bytes: number): string {
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`
  if (bytes >= 1000) return `${Math.round(bytes / 1000)} KB`
  return `${bytes} B`
}

function changeVoice(event: Event): void {
  const value = (event.target as HTMLSelectElement).value
  emit('patch', { voiceURI: value || null })
}

function chooseSystemVoice(voiceURI: string | null): void {
  if (props.settings.voiceURI !== voiceURI) emit('patch', { voiceURI })
}

function previewSystemVoice(voiceURI: string | null): void {
  if (props.isPlaying) {
    emit('notice', '请先暂停朗读，再试听系统音色。')
    return
  }
  emit('previewVoice', voiceURI)
}

function refreshSystemVoices(): void {
  emit('refreshVoices')
}

function changeEnglishVoice(event: Event): void {
  const value = (event.target as HTMLSelectElement).value
  emit('patch', { englishVoiceURI: value || null })
}

function previewEnglishSystemVoice(): void {
  if (props.isPlaying) {
    emit('notice', '请先暂停朗读，再试听英文音色。')
    return
  }
  emit('previewEnglishVoice', props.settings.englishVoiceURI)
}

function changeEnglishVolume(event: Event): void {
  const value = Number((event.target as HTMLInputElement).value)
  if (Number.isFinite(value)) emit('patch', { englishVolume: value })
}

function changeEnglishRate(event: Event): void {
  const value = Number((event.target as HTMLInputElement).value)
  if (Number.isFinite(value)) emit('patch', { englishRate: value })
}

function changeNoiseScale(event: Event): void {
  const value = Number((event.target as HTMLInputElement).value)
  if (Number.isFinite(value)) emit('patch', { labNoiseScale: value })
}

function changeSilenceScale(event: Event): void {
  const value = Number((event.target as HTMLInputElement).value)
  if (Number.isFinite(value)) emit('patch', { labSilenceScale: value })
}

function changeDialogueGap(event: Event): void {
  const value = Number((event.target as HTMLInputElement).value)
  if (Number.isFinite(value)) emit('patch', { dialogueGapMs: value })
}

function voiceQualityLabel(voice: VoiceOption): string {
  if (voice.quality === 'enhanced') return '增强'
  if (voice.quality === 'standard') return '标准'
  return ''
}

function selectMode(mode: SpeechMode): void {
  if (mode === speechMode.value) return
  if (mode === 'all-offline') {
    if (!aiUsable.value) {
      if (!props.ai) emit('notice', '正在读取音色包信息，请稍候。')
      else if (!props.ai.supported)
        emit('notice', '当前浏览器不支持离线 AI 音色。')
      else if (aiDownloading.value)
        emit('notice', '音色包正在下载，完成后即可启用。')
      else emit('notice', '请先下载一个离线音色包，再启用离线 AI 朗读。')
      return
    }
    emit('patch', { engine: 'sherpa' })
    return
  }
  emit('patch', {
    engine: 'system',
    preferChineseOffline: mode === 'zh-offline',
  })
}

function revertMode(): void {
  emit('patch', {
    engine: DEFAULT_SETTINGS.engine,
    preferChineseOffline: DEFAULT_SETTINGS.preferChineseOffline,
  })
}

function selectVoice(voiceId: string, pack: AiPackStatus): void {
  if (pack.phase !== 'ready') {
    const voice = pack.voices.find((item) => item.id === voiceId)
    if (pack.phase === 'downloading') {
      emit(
        'notice',
        `「${pack.name}」正在下载，完成后即可切换到「${voice?.label ?? '该音色'}」。`,
      )
      return
    }
    if (props.isPlaying) {
      emit('notice', '请先暂停朗读，再下载音色包。')
      return
    }
    pendingVoice.value = { packId: pack.id, voiceId }
    emit(
      'notice',
      `「${voice?.label ?? '该音色'}」需要先下载音色包，请确认下方按钮。`,
    )
    return
  }

  pendingVoice.value = null
  const patch: Partial<ReaderSettings> = {}
  if (props.settings.aiVoiceId !== voiceId) patch.aiVoiceId = voiceId
  // Matcha voices also run under the system engine, so keep the listener's
  // English routing; anything else only takes effect on the offline engine.
  const voice = pack.voices.find((item) => item.id === voiceId)
  const keepsCurrentRouting =
    voice?.modelType === 'matcha' && speechMode.value !== 'all-offline'
  if (keepsCurrentRouting) {
    if (speechMode.value === 'system') {
      patch.engine = 'system'
      patch.preferChineseOffline = true
    }
  } else if (props.settings.engine !== 'sherpa') {
    patch.engine = 'sherpa'
  }
  if (Object.keys(patch).length) emit('patch', patch)
}

function englishSelectionFor(pack: AiPackStatus): string {
  const active = props.ai?.englishVoice
  if (active?.packId === pack.id) return active.id
  const stored = pack.voices.find(
    (voice) =>
      voice.id === props.settings.aiEnglishVoiceId && voice.lang === 'en',
  )
  return stored?.id ?? pack.voices.find((voice) => voice.lang === 'en')?.id ?? ''
}

function selectAiEnglishVoice(pack: AiPackStatus, voiceId: string): void {
  if (!voiceId) return
  const active = props.ai?.englishVoice
  if (active?.packId === pack.id && active.id === voiceId) return
  if (props.settings.aiEnglishVoiceId !== voiceId) {
    emit('patch', { aiEnglishVoiceId: voiceId })
  }
}

function changeAiVariant(value: AiVariantPreference): void {
  if (value === props.settings.aiVariant) return
  if (props.isPlaying) {
    emit('notice', '请先暂停朗读，再切换模型规格。')
    return
  }
  emit('patch', { aiVariant: value })
}

function requestDownload(packId: string, voiceId?: string): void {
  if (props.isPlaying) {
    emit('notice', '请先暂停朗读再下载音色包。')
    return
  }
  const downloading =
    props.ai?.packs.find((pack) => pack.phase === 'downloading') ??
    (englishPack.value?.phase === 'downloading' ? englishPack.value : null)
  if (downloading && downloading.id !== packId) {
    emit('notice', `「${downloading.name}」正在下载，请稍候。`)
    return
  }
  pendingVoice.value = null
  emit('downloadAi', packId, voiceId)
}

function requestRemove(packId: string): void {
  if (props.isPlaying) {
    emit('notice', '请先暂停朗读再删除音色包。')
    return
  }
  if (packBusy.value && !props.isPlaying) {
    emit('notice', '音色包下载进行中，暂不能删除。')
    return
  }
  if (confirmRemoveId.value !== packId) {
    confirmRemoveId.value = packId
    return
  }
  confirmRemoveId.value = null
  emit('removeAi', packId)
}

function downloadEnglishPack(voiceId?: string): void {
  const pack = englishPack.value
  if (pack) requestDownload(pack.id, voiceId)
}

function removeEnglishPack(): void {
  const pack = englishPack.value
  if (pack) requestRemove(pack.id)
}
</script>

<template>
  <Sheet :open="open" title="阅读与朗读" @close="emit('close')">
    <template #nav>
      <div class="tabs" role="tablist" aria-label="设置分组">
        <button
          v-for="tab in TABS"
          :key="tab.id"
          type="button"
          role="tab"
          class="tab"
          :aria-selected="activeTab === tab.id"
          :class="{ 'is-active': activeTab === tab.id }"
          @click="activeTab = tab.id"
        >
          {{ tab.label }}
          <i
            v-if="tabDirty(tab.id)"
            class="tab__dot"
            aria-label="有已修改的设置"
          ></i>
        </button>
      </div>
    </template>

    <div v-if="activeTab === 'speech'" class="tab-panel">
      <section class="setting">
        <div class="head">
          <h3 class="setting__title">朗读方式</h3>
          <button v-if="modeDirty" type="button" class="revert" @click="revertMode">
            还原
          </button>
        </div>
        <div class="modes" role="radiogroup" aria-label="朗读方式">
          <button
            type="button"
            class="mode"
            role="radio"
            :aria-checked="speechMode === 'system'"
            :class="{ 'is-active': speechMode === 'system' }"
            @click="selectMode('system')"
          >
            <span class="mode__copy">
              <strong>系统语音</strong>
              <small>{{ systemModeDesc }}</small>
            </span>
            <span v-if="speechMode === 'system'" class="mode__check">
              <AppIcon name="check" :size="12" />
            </span>
          </button>

          <button
            type="button"
            class="mode"
            role="radio"
            :aria-checked="speechMode === 'zh-offline'"
            :class="{ 'is-active': speechMode === 'zh-offline' }"
            @click="selectMode('zh-offline')"
          >
            <span class="mode__copy">
              <strong>中文离线 · 英文系统</strong>
              <small>{{ zhOfflineDesc }}</small>
            </span>
            <span v-if="speechMode === 'zh-offline'" class="mode__check">
              <AppIcon name="check" :size="12" />
            </span>
          </button>

          <button
            type="button"
            class="mode"
            role="radio"
            :aria-checked="speechMode === 'all-offline'"
            :class="{
              'is-active': speechMode === 'all-offline',
              'is-unavailable': !aiUsable,
            }"
            @click="selectMode('all-offline')"
          >
            <span class="mode__copy">
              <strong>全部离线 AI</strong>
              <small>{{ allOfflineDesc }}</small>
            </span>
            <span v-if="speechMode === 'all-offline'" class="mode__check">
              <AppIcon name="check" :size="12" />
            </span>
            <span v-else-if="allOfflineTag" class="mode__tag">
              {{ allOfflineTag }}
            </span>
          </button>
        </div>
        <p class="route-summary">{{ routeSummary }}</p>
        <p v-if="!aiUsable && ai?.supported" class="setting__note">
          还没有可用的离线音色包。
          <button type="button" class="link" @click="activeTab = 'voice'">
            前往音色页下载
          </button>
        </p>
      </section>

      <section class="setting">
        <SettingSwitchRow
          title="自动滚动"
          hint="朗读时让当前句子保持在视野中"
          :checked="settings.autoScroll"
          :dirty="isDirty('autoScroll')"
          @toggle="emit('patch', { autoScroll: !settings.autoScroll })"
          @revert="revert('autoScroll')"
        />
      </section>

      <section class="setting">
        <SettingSwitchRow
          title="连读模式"
          hint="同段落 2–3 句合成一组朗读，句间不再额外停顿，只在组与段之间换气"
          :checked="settings.groupSentences"
          :dirty="isDirty('groupSentences')"
          @toggle="emit('patch', { groupSentences: !settings.groupSentences })"
          @revert="revert('groupSentences')"
        />

        <div class="head head--spaced">
          <h3 class="setting__title">停顿节奏</h3>
          <button
            v-if="isDirty('pausePreset')"
            type="button"
            class="revert"
            @click="revert('pausePreset')"
          >
            还原
          </button>
        </div>
        <div class="preset-grid" role="radiogroup" aria-label="停顿节奏">
          <button
            v-for="preset in PAUSE_PRESETS"
            :key="preset.value"
            type="button"
            class="preset"
            role="radio"
            :aria-checked="settings.pausePreset === preset.value"
            :class="{ 'is-active': settings.pausePreset === preset.value }"
            @click="emit('patch', { pausePreset: preset.value })"
          >
            <span class="preset__label">{{ preset.label }}</span>
            <span class="preset__hint">{{ preset.hint }}</span>
          </button>
        </div>
        <p class="setting__note">
          停顿会随语速自动缩短；连读关闭时同样作用于句间停顿。
        </p>
      </section>

      <section v-if="ai?.supported" class="setting">
        <SettingSwitchRow
          title="本书自动补充读音"
          hint="为词库未收录的词按上下文补充读音，不改动词库和人工表"
          :note="bookLexiconNote"
          :checked="settings.autoBookPolyphones"
          :dirty="isDirty('autoBookPolyphones')"
          @toggle="
            emit('patch', {
              autoBookPolyphones: !settings.autoBookPolyphones,
            })
          "
          @revert="revert('autoBookPolyphones')"
        />
        <p v-if="bookCheckupNote" class="head__sub" style="margin: 8px 0 0">
          本书读音体检：{{ bookCheckupNote }}
          <button type="button" class="revert" style="margin-left: 8px" @click="exportBookCheckup">
            导出反馈
          </button>
        </p>
      </section>
    </div>

    <div v-else-if="activeTab === 'voice'" class="tab-panel">
      <section class="setting">
        <div class="head">
          <div>
            <h3 class="setting__title">中文离线音色</h3>
            <p class="head__sub">{{ chinesePackSummary }}</p>
          </div>
          <button
            v-if="isDirty('aiVoiceId') || isDirty('aiVariant')"
            type="button"
            class="revert"
            @click="
              emit('patch', {
                aiVoiceId: DEFAULT_SETTINGS.aiVoiceId,
                aiVariant: DEFAULT_SETTINGS.aiVariant,
              })
            "
          >
            还原
          </button>
        </div>
        <p class="pack-desc">下载后离线可用，文字全程不离开本机</p>

        <p v-if="!ai" class="setting__note">正在读取音色包信息…</p>

        <template v-else-if="!ai.supported">
          <p class="setting__note">
            当前浏览器不支持离线 AI 音色，需要 WebAssembly、Cache Storage 和
            AudioContext。你仍然可以使用系统语音。
          </p>
        </template>

        <template v-else>
          <p v-if="!ai.packs.length && ai.phase === 'error'" class="pack-error-text">
            {{ ai.error || '无法读取音色清单，请检查网络后刷新页面。' }}
          </p>
          <p v-else-if="!ai.packs.length" class="setting__note">
            正在读取音色包信息…
          </p>
          <p v-else class="pack-desc">
            包含可商用与仅限非商业音色，下载前请查看许可说明。
          </p>

          <VoicePackCard
            v-for="pack in chinesePacks"
            :key="pack.id"
            :pack="pack"
            :selected="isPackSelected(pack)"
            :selected-voice-id="selectedVoiceId"
            :selected-english-voice-id="englishSelectionFor(pack)"
            :variant-preference="settings.aiVariant"
            :pending-voice-id="pendingVoiceId(pack)"
            :pending-voice-label="pendingLabel(pack)"
            :busy="packBusy"
            :confirm-remove="confirmRemoveId === pack.id"
            @select="(voiceId) => selectVoice(voiceId, pack)"
            @select-english="(voiceId) => selectAiEnglishVoice(pack, voiceId)"
            @variant="changeAiVariant"
            @download="(voiceId) => requestDownload(pack.id, voiceId)"
            @remove="requestRemove(pack.id)"
            @cancel-remove="confirmRemoveId = null"
            @cancel-pending="pendingVoice = null"
          />

          <p v-if="isPlaying" class="setting__note">
            朗读时暂不能下载或删除音色包，可切换已缓存的音色。
          </p>
          <p v-else class="setting__note">
            音色包仅保存在本机，可随时单独删除；建议在 Wi-Fi 环境下载。
          </p>
        </template>
      </section>

      <section class="setting">
        <div class="head">
          <div>
            <h3 class="setting__title">
              {{ isIos ? 'iOS 自带音色' : '系统中文音色' }}
            </h3>
            <p class="head__sub">{{ systemVoiceStatus }}</p>
          </div>
          <div class="head__actions">
            <button
              v-if="isDirty('voiceURI')"
              type="button"
              class="revert"
              @click="revert('voiceURI')"
            >
              还原
            </button>
            <button
              type="button"
              class="voice-refresh"
              @click="refreshSystemVoices"
            >
              重新检测
            </button>
          </div>
        </div>

        <template v-if="isIos">
          <div
            v-if="voices.length"
            class="ios-voice-list"
            role="radiogroup"
            aria-label="iOS 自带音色"
          >
            <div class="ios-voice" :class="{ 'is-active': !settings.voiceURI }">
              <button
                type="button"
                class="ios-voice__main"
                role="radio"
                :aria-checked="!settings.voiceURI"
                @click="chooseSystemVoice(null)"
              >
                <span class="ios-voice__copy">
                  <span class="ios-voice__name">自动选择</span>
                  <span class="ios-voice__meta">按系统默认与音质自动挑选中文音色</span>
                </span>
                <span
                  v-if="!settings.voiceURI"
                  class="ios-voice__check"
                  aria-hidden="true"
                >
                  <AppIcon name="check" :size="10" />
                </span>
              </button>
              <button
                type="button"
                class="ios-voice__preview"
                :disabled="isPlaying"
                aria-label="试听自动选择的系统音色"
                @click="previewSystemVoice(null)"
              >
                试听
              </button>
            </div>

            <div
              v-for="voice in voices"
              :key="voice.uri"
              class="ios-voice"
              :class="{ 'is-active': settings.voiceURI === voice.uri }"
            >
              <button
                type="button"
                class="ios-voice__main"
                role="radio"
                :aria-checked="settings.voiceURI === voice.uri"
                @click="chooseSystemVoice(voice.uri)"
              >
                <span class="ios-voice__copy">
                  <span class="ios-voice__name">{{ voice.name }}</span>
                  <span class="ios-voice__meta">
                    <span
                      v-if="voice.isDefault"
                      class="ios-voice__tag ios-voice__tag--default"
                    >
                      系统默认
                    </span>
                    <span
                      v-if="voiceQualityLabel(voice)"
                      class="ios-voice__tag"
                      :class="{
                        'ios-voice__tag--enhanced': voice.quality === 'enhanced',
                      }"
                    >
                      {{ voiceQualityLabel(voice) }}
                    </span>
                    <span>{{ voice.lang }}</span>
                    <span>{{ voice.local ? '本地' : '联网' }}</span>
                  </span>
                </span>
                <span
                  v-if="settings.voiceURI === voice.uri"
                  class="ios-voice__check"
                  aria-hidden="true"
                >
                  <AppIcon name="check" :size="10" />
                </span>
              </button>
              <button
                type="button"
                class="ios-voice__preview"
                :disabled="isPlaying"
                :aria-label="`试听 ${voice.name}`"
                @click="previewSystemVoice(voice.uri)"
              >
                试听
              </button>
            </div>
          </div>

          <div v-else class="ios-voice-empty">
            <p>还没有检测到中文系统音色。</p>
            <button
              type="button"
              class="voice-refresh"
              @click="refreshSystemVoices"
            >
              重新检测
            </button>
          </div>

          <p v-if="isPlaying" class="setting__note">
            朗读中暂不能试听音色，可先暂停。
          </p>
          <p v-else class="setting__note">
            点按「试听」调用系统朗读；音色列表来自 iOS 已安装的中文语音。
          </p>

          <details class="tips">
            <summary>没有声音？查看排查提示</summary>
            <p>
              先看 iPhone 左侧的静音开关：露出橙色表示已静音，系统语音会被挡住。拨回响铃即可恢复；离线 AI
              音色不受此开关影响。
            </p>
            <p>
              安装更多音色：设置 → 辅助功能 → 朗读内容 → 声音 → 中文。下载「增强」音色后回到这里点「重新检测」。Siri
              音色通常不向网页开放。
            </p>
            <p>
              锁屏后 iOS 会暂停系统语音；需要锁屏续读时，请在朗读方式中选择「全部离线
              AI」。
            </p>
          </details>
        </template>

        <template v-else>
          <div class="select-wrap">
            <select :value="settings.voiceURI ?? ''" @change="changeVoice">
              <option value="">自动选择中文语音</option>
              <option v-for="voice in voices" :key="voice.uri" :value="voice.uri">
                {{ voice.name }} · {{ voice.lang }}{{ voice.local ? ' · 本地' : '' }}
              </option>
            </select>
            <span class="select-caret" aria-hidden="true">⌄</span>
          </div>
          <p v-if="!voices.length" class="setting__note">
            未检测到中文系统语音，将使用浏览器默认语音。可以在系统设置中安装中文语音后点「重新检测」。
          </p>
          <p v-else class="setting__note">
            音色由当前设备的系统语音提供，不同设备听起来会有所差异。
          </p>
        </template>
      </section>
    </div>

    <div v-else-if="activeTab === 'english'" class="tab-panel">
      <section class="setting">
        <SettingSwitchRow
          title="英文使用离线音色"
          hint="英文段落也由本机合成，锁屏后可继续；未下载或启动失败时自动改用系统英文语音"
          :note="englishAiNote"
          :checked="settings.englishAi"
          :dirty="isDirty('englishAi')"
          :disabled="speechMode !== 'all-offline' || !englishVoiceAvailable"
          @toggle="emit('patch', { englishAi: !settings.englishAi })"
          @revert="revert('englishAi')"
        />

        <VoicePackCard
          v-if="englishPack"
          variant="en"
          :pack="englishPack"
          :selected="sherpaEnglishSelected"
          :busy="packBusy"
          :confirm-remove="englishPack ? confirmRemoveId === englishPack.id : false"
          removable-when-selected
          @download="downloadEnglishPack"
          @remove="removeEnglishPack"
          @cancel-remove="confirmRemoveId = null"
        />

        <p
          v-if="englishPack && selectedPack?.lang === 'bi'"
          class="setting__note"
        >
          当前音色包自带英文声线，中英混读与英文段落都可用同一音色离线合成；Kristin 可在切回山岚等中文音色时使用。
        </p>
      </section>

      <section v-if="speechMode === 'all-offline'" class="setting">
        <SettingSwitchRow
          title="锁屏跳过英文"
          hint="仅锁屏且英文走系统语音时生效：跳过后解锁自动恢复，并提示跳过段数；离线英文音色不受影响"
          :checked="settings.skipEnglishWhenLocked"
          :dirty="isDirty('skipEnglishWhenLocked')"
          @toggle="
            emit('patch', {
              skipEnglishWhenLocked: !settings.skipEnglishWhenLocked,
            })
          "
          @revert="revert('skipEnglishWhenLocked')"
        />
      </section>

      <section class="setting">
        <div class="head">
          <div>
            <h3 class="setting__title">系统英文音色（备用）</h3>
            <p class="head__sub">离线英文音色未启用或启动失败时使用</p>
          </div>
          <div class="head__actions">
            <button
              v-if="isDirty('englishVoiceURI')"
              type="button"
              class="revert"
              @click="revert('englishVoiceURI')"
            >
              还原
            </button>
            <button
              type="button"
              class="voice-refresh"
              @click="refreshSystemVoices"
            >
              重新检测
            </button>
          </div>
        </div>

        <div class="english-row">
          <div class="select-wrap english-select">
            <select
              :value="settings.englishVoiceURI ?? ''"
              aria-label="英文朗读音色"
              @change="changeEnglishVoice"
            >
              <option value="">自动选择英文语音</option>
              <option
                v-for="voice in englishVoices"
                :key="voice.uri"
                :value="voice.uri"
              >
                {{ voice.name }} · {{ voice.lang }}{{ voice.local ? ' · 本地' : '' }}
              </option>
            </select>
            <span class="select-caret" aria-hidden="true">⌄</span>
          </div>
          <button
            type="button"
            class="voice-preview-btn"
            :disabled="isPlaying"
            @click="previewEnglishSystemVoice"
          >
            试听
          </button>
        </div>

        <p v-if="!englishVoices.length" class="setting__note">
          尚未检测到英文系统语音；离线英文音色未开启时，英文段落可能无声或音色异常。
        </p>
        <p v-else-if="isPlaying" class="setting__note">
          朗读中暂不能试听音色，可先暂停。
        </p>
        <p v-else-if="isIos" class="setting__note">
          安装更多英文音色：设置 → 辅助功能 → 朗读内容 → 声音 → 英语。
        </p>
      </section>

      <section class="setting">
        <div class="head">
          <h3 class="setting__title">英文音量与语速</h3>
          <button
            v-if="isDirty('englishVolume') || isDirty('englishRate')"
            type="button"
            class="revert"
            @click="
              emit('patch', {
                englishVolume: DEFAULT_SETTINGS.englishVolume,
                englishRate: DEFAULT_SETTINGS.englishRate,
              })
            "
          >
            还原
          </button>
        </div>
        <div class="lab-head">
          <span>英文音量</span>
          <span class="lab-value">
            {{ Math.round(settings.englishVolume * 100) }}%
          </span>
        </div>
        <input
          class="lab-range"
          type="range"
          min="0.6"
          max="1.2"
          step="0.05"
          :value="settings.englishVolume"
          aria-label="英文音量"
          @change="changeEnglishVolume"
        />
        <div class="lab-head">
          <span>英文语速</span>
          <span class="lab-value">{{ settings.englishRate.toFixed(1) }}×</span>
        </div>
        <input
          class="lab-range"
          type="range"
          min="0.6"
          max="1.4"
          step="0.1"
          :value="settings.englishRate"
          aria-label="英文语速"
          @change="changeEnglishRate"
        />
        <p class="setting__note">
          英文语速在总语速上叠加，离线英文音色同样应用这两项设置；系统语音音量最高 100%。
        </p>
      </section>
    </div>

    <div v-else class="tab-panel">
      <section class="setting">
        <div class="head">
          <div>
            <h3 class="setting__title">朗读诊断</h3>
            <p class="head__sub">{{ diagnosticsSummary }}</p>
          </div>
          <button
            type="button"
            class="voice-refresh"
            :aria-expanded="showDiagnostics"
            @click="showDiagnostics = !showDiagnostics"
          >
            {{ showDiagnostics ? '收起' : '展开' }}
          </button>
        </div>

        <div v-if="showDiagnostics" class="diag-panel">
          <div v-for="row in diagnosticRows" :key="row.label" class="diag-row">
            <span class="diag-row__label">{{ row.label }}</span>
            <span class="diag-row__value">{{ row.value }}</span>
          </div>
          <p v-if="!diagnostics" class="setting__note">
            开始朗读后会显示实时数据。
          </p>
        </div>

        <div v-if="showDiagnostics" class="flight">
          <div class="flight__head">
            <div>
              <strong class="flight__title">断播黑匣子</strong>
              <span class="flight__meta">
                {{ flightMode }} · {{ flightEvents.length }} 条最近事件
              </span>
            </div>
            <div class="flight__actions">
              <button
                type="button"
                class="voice-refresh"
                @click="copyFlightRecorder"
              >
                {{ flightCopied ? '已复制' : '复制黑匣子' }}
              </button>
              <button
                type="button"
                class="voice-refresh"
                @click="clearFlightRecorder"
              >
                清空
              </button>
            </div>
          </div>
          <p class="setting__note">
            日常听书会自动记录锁屏/解锁、起播耗时、合成等待、保活切换、中断/自愈原因与 WebAudio 降级现场，最多保留 240 条。
          </p>
          <details class="flight__details">
            <summary>最近事件</summary>
            <p
              v-for="(event, index) in flightEvents"
              :key="`${event.t}-${index}`"
              class="flight__line"
            >
              {{ flightLine(event) }}
            </p>
          </details>
          <textarea
            v-if="flightShowRaw"
            class="flight__raw"
            readonly
            rows="12"
            :value="flightRaw"
            @focus="selectFlightRaw"
          ></textarea>
        </div>

        <template v-if="labMode && showDiagnostics">
          <div class="lab-block">
            <div class="lab-head">
              <span>noiseScale · 音色随机度</span>
              <span class="lab-value">
                {{
                  settings.labNoiseScale === null
                    ? `默认 ${noiseValue.toFixed(2)}`
                    : settings.labNoiseScale.toFixed(2)
                }}
              </span>
            </div>
            <input
              class="lab-range"
              type="range"
              min="0.3"
              max="1.2"
              step="0.01"
              :value="noiseValue"
              aria-label="noiseScale"
              @change="changeNoiseScale"
            />
            <div class="lab-foot">
              <small>越低越稳，越高起伏越大；改动后下一句会重建引擎。</small>
              <button
                v-if="settings.labNoiseScale !== null"
                type="button"
                class="pack-link"
                @click="emit('patch', { labNoiseScale: null })"
              >
                跟随音色包
              </button>
            </div>
          </div>

          <div class="lab-block">
            <div class="lab-head">
              <span>silenceScale · 模型停顿</span>
              <span class="lab-value">
                {{ settings.labSilenceScale.toFixed(2) }}
              </span>
            </div>
            <input
              class="lab-range"
              type="range"
              min="0.5"
              max="1.5"
              step="0.05"
              :value="settings.labSilenceScale"
              aria-label="silenceScale"
              @change="changeSilenceScale"
            />
            <div class="lab-foot">
              <small>控制模型自身的停顿时长；改动后当前句会重新合成。</small>
              <button
                v-if="settings.labSilenceScale !== 1"
                type="button"
                class="pack-link"
                @click="emit('patch', { labSilenceScale: 1 })"
              >
                重置为 1
              </button>
            </div>
          </div>
          <div class="lab-block">
            <div class="lab-head">
              <span>对话停顿 · 问句后拼接</span>
              <span class="lab-value">{{ settings.dialogueGapMs }} ms</span>
            </div>
            <input
              class="lab-range"
              type="range"
              min="40"
              max="80"
              step="5"
              :value="settings.dialogueGapMs"
              aria-label="dialogueGapMs"
              @change="changeDialogueGap"
            />
            <div class="lab-foot">
              <small>“怎么了？”与后句之间的自然气口；改动后下一句重新合成。</small>
              <button
                v-if="isDirty('dialogueGapMs')"
                type="button"
                class="pack-link"
                @click="revert('dialogueGapMs')"
              >
                重置为 60ms
              </button>
            </div>
          </div>

          <div class="lab-block" v-if="settings.engine === 'sherpa'">
            <div class="lab-head">
              <span>Matcha 音素直输前端</span>
              <span class="lab-value">{{ settings.labNativeFrontend ? '原生对照' : '本地 G2P' }}</span>
            </div>
            <p class="setting__note">
              默认使用本地词典生成完整 tokens；原生模式仅用于对照。未覆盖中文会停止，数字或拉丁片段整句回退。
            </p>
            <button
              type="button"
              class="pack-link"
              @click="emit('patch', { labNativeFrontend: !settings.labNativeFrontend })"
            >
              {{ settings.labNativeFrontend ? '恢复音素直输' : '切到原生前端' }}
            </button>
          </div>
        </template>

        <LockScreenProbePanel
          v-if="showDiagnostics"
          :is-playing="isPlaying"
          :build-id="buildId"
          :run-real-load="runRealLoad"
          @notice="emit('notice', $event)"
        />
      </section>

      <section class="setting">
        <div class="head">
          <div>
            <h3 class="setting__title">读音反馈</h3>
            <p class="head__sub">
              {{
                reportCount
                  ? `已保存 ${reportCount} 条本机记录`
                  : '听到多音字读错时，标记正确读音'
              }}
            </p>
          </div>
          <div class="head__actions">
            <button
              v-if="reportCount"
              type="button"
              class="voice-refresh"
              @click="emit('openReports')"
            >
              记录
            </button>
            <button
              type="button"
              class="voice-refresh"
              @click="emit('openFeedback')"
            >
              标记
            </button>
          </div>
        </div>
        <p class="setting__note">
          反馈先保存在本机；可在记录里导出 JSONL，或打开 GitHub 提交。
        </p>
      </section>

      <section class="setting">
        <div class="head">
          <div>
            <h3 class="setting__title">听书统计</h3>
            <p class="head__sub">累计时长、连续收听与分享卡</p>
          </div>
          <button
            type="button"
            class="voice-refresh"
            @click="emit('openStats')"
          >
            查看
          </button>
        </div>
      </section>

      <section class="setting">
        <div class="head">
          <div>
            <h3 class="setting__title">新手引导</h3>
            <p class="head__sub">按步骤回顾播放器与朗读的用法</p>
          </div>
          <button
            type="button"
            class="voice-refresh"
            @click="emit('openTour')"
          >
            查看
          </button>
        </div>
      </section>

      <section class="setting">
        <div class="head">
          <div>
            <h3 class="setting__title">恢复默认</h3>
            <p class="head__sub">
              {{
                dirtyCount
                  ? `已修改 ${dirtyCount} 项朗读设置；主题、字号与语速不受影响`
                  : '当前朗读设置均为默认值；主题、字号与语速不受影响'
              }}
            </p>
          </div>
        </div>
        <div class="reset-actions">
          <button
            v-if="!confirmReset"
            type="button"
            class="reset"
            :disabled="!dirtyCount"
            @click="confirmReset = true"
          >
            恢复朗读默认设置
          </button>
          <template v-else>
            <button
              type="button"
              class="reset"
              @click="confirmReset = false"
            >
              取消
            </button>
            <button
              type="button"
              class="reset reset--confirm"
              @click="
                confirmReset = false;
                emit('resetSpeech')
              "
            >
              确认恢复
            </button>
          </template>
        </div>
      </section>
    </div>
  </Sheet>
</template>

<style scoped>
.tabs {
  display: flex;
  gap: 4px;
  padding: 3px;
  border: 1px solid var(--app-line);
  border-radius: 12px;
  background: color-mix(in srgb, var(--app-fg) 3%, transparent);
}

.tab {
  position: relative;
  flex: 1;
  min-width: 0;
  height: 32px;
  border-radius: 9px;
  font-size: 12.5px;
  letter-spacing: 0.06em;
  color: var(--app-muted);
  transition: background-color 0.16s ease, color 0.16s ease;
}

.tab.is-active {
  background: var(--app-bg);
  color: var(--app-accent);
  font-weight: 600;
  box-shadow: 0 1px 4px rgba(25, 18, 12, 0.1);
}

.tab__dot {
  position: absolute;
  top: 6px;
  right: 8px;
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--app-accent);
}

.tab-panel {
  animation: tab-panel-in 0.18s ease;
}

@keyframes tab-panel-in {
  from {
    opacity: 0;
    transform: translateY(3px);
  }
  to {
    opacity: 1;
    transform: none;
  }
}

.setting {
  padding: 16px 0;
  border-bottom: 1px solid color-mix(in srgb, var(--app-fg) 8%, transparent);
}

.setting:first-child {
  padding-top: 6px;
}

.setting:last-child {
  border-bottom: none;
}

.setting__title {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  letter-spacing: 0.04em;
  color: var(--app-fg);
}

.head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.head--spaced {
  margin-top: 18px;
}

.head__sub {
  margin: 5px 0 0;
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--app-muted);
}

.head__actions {
  display: flex;
  flex: none;
  align-items: center;
  gap: 8px;
}

.revert {
  flex: none;
  padding: 2px 8px;
  border: 1px solid color-mix(in srgb, var(--app-accent) 32%, transparent);
  border-radius: 999px;
  font-size: 10.5px;
  letter-spacing: 0.04em;
  color: var(--app-accent);
}

.link {
  padding: 0;
  font-size: inherit;
  color: var(--app-accent);
  text-decoration: underline;
  text-underline-offset: 2px;
}

.modes {
  display: grid;
  gap: 9px;
  margin-top: 12px;
}

.mode {
  display: flex;
  align-items: center;
  gap: 12px;
  min-height: 58px;
  padding: 11px 13px;
  border: 1px solid color-mix(in srgb, var(--app-fg) 11%, transparent);
  border-radius: 14px;
  background: var(--app-bg);
  text-align: left;
  color: var(--app-fg);
  transition: border-color 0.16s ease, background-color 0.16s ease;
}

.mode.is-active {
  border-color: color-mix(in srgb, var(--app-accent) 52%, transparent);
  background: color-mix(in srgb, var(--app-accent) 7%, var(--app-bg));
}

.mode.is-unavailable {
  opacity: 0.62;
}

.mode__copy {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.mode__copy strong {
  font-size: 13.5px;
  font-weight: 600;
  letter-spacing: 0.02em;
}

.mode__copy small {
  font-size: 11px;
  line-height: 1.45;
  color: var(--app-muted);
}

.mode__check {
  flex: none;
  display: grid;
  place-items: center;
  width: 19px;
  height: 19px;
  border-radius: 50%;
  background: var(--app-accent);
  color: var(--app-bg);
}

.mode__tag {
  flex: none;
  padding: 3px 8px;
  border: 1px solid var(--app-line);
  border-radius: 999px;
  font-size: 9.5px;
  letter-spacing: 0.06em;
  color: var(--app-muted);
}

.route-summary {
  margin: 12px 0 0;
  padding: 9px 12px;
  border-radius: 10px;
  background: color-mix(in srgb, var(--app-accent) 6%, transparent);
  font-size: 11.5px;
  line-height: 1.6;
  color: color-mix(in srgb, var(--app-accent) 78%, var(--app-fg));
}

.voice-refresh {
  flex: none;
  min-height: 32px;
  padding: 0 12px;
  border: 1px solid var(--app-line);
  border-radius: 999px;
  background: var(--app-bg);
  font-size: 11px;
  letter-spacing: 0.03em;
  color: var(--app-muted);
}

.voice-refresh:active {
  color: var(--app-accent);
  border-color: color-mix(in srgb, var(--app-accent) 40%, transparent);
}

.ios-voice-list {
  display: grid;
  gap: 8px;
  margin-top: 12px;
}

.ios-voice {
  display: flex;
  align-items: stretch;
  border: 1px solid color-mix(in srgb, var(--app-fg) 11%, transparent);
  border-radius: 14px;
  background: var(--app-bg);
  overflow: hidden;
  transition: border-color 0.16s ease, background-color 0.16s ease;
}

.ios-voice.is-active {
  border-color: color-mix(in srgb, var(--app-accent) 52%, transparent);
  background: color-mix(in srgb, var(--app-accent) 6%, var(--app-bg));
}

.ios-voice__main {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 4px 10px 13px;
  color: var(--app-fg);
  text-align: left;
}

.ios-voice__copy {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.ios-voice__name {
  font-size: 13px;
  font-weight: 600;
  letter-spacing: 0.02em;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.ios-voice__meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-size: 10px;
  line-height: 1.4;
  color: var(--app-muted);
}

.ios-voice__tag {
  padding: 1px 6px;
  border: 1px solid color-mix(in srgb, var(--app-fg) 12%, transparent);
  border-radius: 999px;
  font-size: 9px;
  letter-spacing: 0.04em;
}

.ios-voice__tag--default {
  color: var(--app-muted);
}

.ios-voice__tag--enhanced {
  border-color: color-mix(in srgb, var(--app-accent) 32%, transparent);
  background: color-mix(in srgb, var(--app-accent) 7%, transparent);
  color: var(--app-accent);
}

.ios-voice__check {
  flex: none;
  display: grid;
  place-items: center;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: var(--app-accent);
  color: var(--app-bg);
}

.ios-voice__preview {
  flex: none;
  width: 56px;
  border-left: 1px solid color-mix(in srgb, var(--app-fg) 9%, transparent);
  font-size: 11.5px;
  letter-spacing: 0.04em;
  color: var(--app-accent);
}

.ios-voice__preview:active:not(:disabled) {
  background: color-mix(in srgb, var(--app-accent) 8%, transparent);
}

.ios-voice__preview:disabled {
  opacity: 0.35;
}

.ios-voice-empty {
  margin-top: 12px;
  padding: 16px;
  border: 1px dashed color-mix(in srgb, var(--app-fg) 15%, transparent);
  border-radius: 14px;
  text-align: center;
}

.ios-voice-empty p {
  margin: 0 0 10px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--app-muted);
}

.tips {
  margin-top: 10px;
  padding: 10px 12px;
  border-radius: 10px;
  background: color-mix(in srgb, var(--app-accent) 5%, transparent);
  font-size: 11.5px;
  line-height: 1.7;
  color: var(--app-muted);
}

.tips summary {
  cursor: pointer;
  color: color-mix(in srgb, var(--app-accent) 78%, var(--app-fg));
}

.tips p {
  margin: 8px 0 0;
}

.pack-desc {
  margin: 10px 0 0;
  font-size: 11.5px;
  line-height: 1.7;
  color: var(--app-muted);
}

.pack-error-text {
  margin: 10px 0;
  font-size: 11.5px;
  line-height: 1.65;
  color: color-mix(in srgb, #a3412c 84%, var(--app-fg));
}

.select-wrap {
  position: relative;
  margin-top: 12px;
}

.select-wrap select {
  width: 100%;
  height: 46px;
  padding: 0 38px 0 14px;
  border: 1px solid color-mix(in srgb, var(--app-fg) 14%, transparent);
  border-radius: 12px;
  background: var(--app-bg);
  color: var(--app-fg);
  font-size: 13px;
  appearance: none;
  -webkit-appearance: none;
}

.select-caret {
  position: absolute;
  top: 50%;
  right: 15px;
  transform: translateY(-55%);
  font-size: 15px;
  color: var(--app-muted);
  pointer-events: none;
}

.english-row {
  display: flex;
  align-items: stretch;
  gap: 8px;
  margin-top: 12px;
}

.english-select {
  flex: 1;
  min-width: 0;
  margin-top: 0;
}

.voice-preview-btn {
  flex: none;
  min-width: 64px;
  padding: 0 14px;
  border: 1px solid color-mix(in srgb, var(--app-accent) 34%, transparent);
  border-radius: 12px;
  font-size: 12.5px;
  letter-spacing: 0.04em;
  color: var(--app-accent);
  background: var(--app-bg);
}

.voice-preview-btn:active:not(:disabled) {
  background: color-mix(in srgb, var(--app-accent) 8%, transparent);
}

.voice-preview-btn:disabled {
  opacity: 0.35;
}

.preset-grid {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 8px;
  margin-top: 10px;
}

.preset {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 3px;
  padding: 10px 6px;
  border: 1px solid color-mix(in srgb, var(--app-fg) 12%, transparent);
  border-radius: 12px;
  background: var(--app-bg);
  color: var(--app-fg);
  transition: border-color 0.16s ease, background-color 0.16s ease;
}

.preset.is-active {
  border-color: color-mix(in srgb, var(--app-accent) 54%, transparent);
  background: color-mix(in srgb, var(--app-accent) 7%, var(--app-bg));
  color: var(--app-accent);
}

.preset__label {
  font-size: 12.5px;
  font-weight: 600;
  letter-spacing: 0.04em;
}

.preset__hint {
  font-size: 10px;
  color: var(--app-muted);
  font-variant-numeric: tabular-nums;
}

.preset.is-active .preset__hint {
  color: inherit;
  opacity: 0.75;
}

.diag-panel {
  display: grid;
  gap: 8px;
  margin-top: 12px;
  padding: 12px 14px;
  border-radius: 12px;
  background: color-mix(in srgb, var(--app-fg) 4%, transparent);
}

.diag-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 16px;
  font-size: 11.5px;
  line-height: 1.55;
}

.diag-row__label {
  flex: none;
  color: var(--app-muted);
}

.diag-row__value {
  text-align: right;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}

.flight {
  margin-top: 12px;
  padding: 12px 14px;
  border: 1px solid var(--app-line);
  border-radius: 12px;
  background: color-mix(in srgb, var(--app-fg) 3%, transparent);
}

.flight__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.flight__title {
  display: block;
  font-size: 12px;
  letter-spacing: 0.06em;
}

.flight__meta {
  display: block;
  margin-top: 4px;
  font-size: 10.5px;
  color: var(--app-muted);
}

.flight__actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 6px;
}

.flight__details {
  margin-top: 10px;
  font-size: 10.5px;
  color: var(--app-muted);
}

.flight__details summary {
  cursor: pointer;
}

.flight__line {
  margin: 5px 0 0;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 9.5px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.flight__raw {
  width: 100%;
  margin-top: 10px;
  padding: 10px;
  border: 1px solid var(--app-line);
  border-radius: 10px;
  background: var(--app-bg);
  color: var(--app-fg);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 10px;
  line-height: 1.6;
  resize: vertical;
}

.lab-block {
  margin-top: 14px;
  padding-top: 13px;
  border-top: 1px dashed color-mix(in srgb, var(--app-fg) 12%, transparent);
}

.lab-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  font-size: 11.5px;
  color: var(--app-muted);
}

.lab-value {
  flex: none;
  color: var(--app-accent);
  font-variant-numeric: tabular-nums;
}

.lab-range {
  width: 100%;
  margin: 10px 0 4px;
  accent-color: var(--app-accent);
}

.lab-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.lab-foot small {
  font-size: 10.5px;
  line-height: 1.55;
  color: var(--app-muted);
}

.lab-foot .pack-link {
  flex: none;
  padding: 7px 2px;
  font-size: 11.5px;
  color: var(--app-muted);
}

.setting__note {
  margin: 9px 0 0;
  font-size: 11.5px;
  line-height: 1.7;
  color: var(--app-muted);
}

.reset-actions {
  display: flex;
  gap: 10px;
  margin-top: 12px;
}

.reset {
  min-height: 36px;
  padding: 0 16px;
  border: 1px solid var(--app-line);
  border-radius: 999px;
  font-size: 12px;
  color: var(--app-muted);
}

.reset:disabled {
  opacity: 0.4;
}

.reset--confirm {
  border-color: color-mix(in srgb, var(--app-accent) 40%, transparent);
  color: var(--app-accent);
}
</style>
