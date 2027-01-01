import type {
  ChapterInfo,
  ReaderSettings,
  StoredBook,
  StoredProgress,
  TtsEngine,
  VoiceOption,
} from '@/types'
import { PAUSE_PRESET_SCALES } from '@/types'
import { createReaderSession } from '@/core/reader/createSession'
import type {
  BookTextData,
  ChapterRender,
  ReaderSession,
} from '@/core/reader/ReaderSession'
import type {
  HighlightOptions,
  Highlighter,
} from '@/core/reader/Highlighter'
import { WebSpeechDriver } from '@/core/tts/WebSpeechDriver'
import { AiModelManager, type AiModelStatus } from '@/core/tts/AiModel'
import { BookLexiconService, type BookLexiconStatus } from '@/core/tts/BookLexiconService'
import { SherpaDriver, type SherpaStats, type SherpaSynthesisOptions } from '@/core/tts/SherpaDriver'
import type { MediaSinkDiagnostics } from '@/core/tts/MediaAudioSink'
import {
  segmentIndexAt,
  type AudioBatch,
  type BatchClip,
  type BatchSegment,
} from '@/core/tts/AudioBatch'
import {
  buildSpeechUnits,
  groupCharsForRtf,
  type SpeechUnit,
} from '@/core/text/speechGroups'
import { MediaSessionController } from '@/core/system/MediaSession'
import { ScreenWakeLock } from '@/core/system/ScreenWakeLock'
import type { RealLoadResult } from '@/core/system/LockScreenProbe'
import {
  describeFailure,
  flightRecorder,
  isDocumentHidden,
} from '@/core/system/FlightRecorder'
import { saveProgress } from '@/core/db/LibraryDB'
import { canPrewarmAi, readPrewarmEnvironment } from '@/core/tts/prewarm'
import {
  splitLanguageSegments,
  type LanguageSegment,
} from '@/core/text/LanguageSegments'
import { ensureSpeechEnd, sentenceGapMs } from '@/core/text/speechPause'
import { bindStageTaps } from '@/core/reader/stageTap'
import { normalizeEnglishSpeech } from '@/core/text/englishText'
import { shouldSkipEnglishChunk } from '@/core/text/englishSkip'
import { isIOSDevice } from '@/core/tts/systemVoice'
import { buildFeedbackParagraphs } from '@/core/feedback/paragraphs'
import type {
  FeedbackSnapshot,
  FeedbackVoice,
} from '@/core/feedback/types'
import { estimateRemainingMs } from './listenTime'

type ChunkEngine = 'ai' | 'system'

interface SpeechChunk extends LanguageSegment {
  engine: ChunkEngine
  nextChunks: LanguageSegment[]
}

/** A continuous clip covering several sentences, with their media positions. */
interface ActiveBatch {
  generation: number
  /** Unit positions in playback order; parallel to `segments`. */
  positions: number[]
  segments: BatchSegment[]
  index: number
}

const PREFETCH_CHUNKS = 3
const PREWARM_DELAY_MS = 3000
const SLOW_RTF_THRESHOLD = 0.8
const SLOW_RTF_STREAK = 3
/**
 * Sentences merged into one media resource. A long batch used to produce a
 * 7-clip / 90s WAV whose encoding blocked the main thread for ~144ms at the
 * exact batch boundary; keep the media resource small enough to encode fast.
 */
const BATCH_MAX_UNITS = 4
const BATCH_MAX_DURATION_SEC = 40
const BATCH_PREFETCH_UNITS = 8
/** Start rounding up the next batch only after this batch really advances. */
const BATCH_PREFETCH_START_SEC = 0.3
/** Hidden pages stop lookahead synthesis once this much audio is buffered. */
const HIDDEN_PREFETCH_WATERMARK_SEC = 40
/** Async cooldown before acting on an element-paused interrupt. */
const INTERRUPT_RESUME_DELAYS_MS = [150, 400]
/** Foreground check: a playing clip must advance within this window. */
const HEALTH_CHECK_MS = 400
const MAX_INTERRUPT_RESTARTS = 3

const HAN_LETTER = /\p{Script=Han}/gu
const LATIN_LETTER = /\p{Script=Latin}/gu

function countMatches(text: string, pattern: RegExp): number {
  return text.match(pattern)?.length ?? 0
}

export interface ReaderState {
  isPlaying: boolean
  isLoading: boolean
  /** First sentence of the unit being read. */
  sentenceIndex: number
  /** Last sentence of the unit being read; equals sentenceIndex when ungrouped. */
  sentenceEndIndex: number
  sentenceCount: number
  /** Estimated audio left in the current chapter, in milliseconds. */
  remainingMs: number | null
  chapterIndex: number
  chapterLabel: string
  chapterCount: number
  canSpeak: boolean
  activeEngine: TtsEngine | null
  /** Language of the chunk currently being spoken. */
  activeLang: 'zh' | 'en' | null
}

export interface ReaderControllerOptions {
  book: StoredBook
  container: HTMLElement
  settings: ReaderSettings
  progress?: StoredProgress
  onState: (state: ReaderState) => void
  onToast: (message: string) => void
  onVoicesChanged?: (voices: VoiceOption[]) => void
  onEnglishVoicesChanged?: (voices: VoiceOption[]) => void
  onAiStatus?: (status: AiModelStatus) => void
  onBookLexiconStatus?: (status: BookLexiconStatus) => void
  onExternalLink?: (url: string) => void
  onContentTap?: () => void
  /** Automatic start was refused; keep the first sentence ready without a toast. */
  onAutoPlayBlocked?: () => void
}

export interface ReaderDiagnostics {
  engine: TtsEngine
  activeEngine: TtsEngine | null
  activeLang: 'zh' | 'en' | null
  voiceLabel: string
  packId: string | null
  aiPhase: AiModelStatus['phase']
  units: number
  sentences: number
  stats: SherpaStats | null
  englishStats: SherpaStats | null
  sink: MediaSinkDiagnostics
  cache: {
    audioBytes: number
    wavBytes: number
    entries: number
    pinned: number
    audioLimitBytes: number
    wavLimitBytes: number
  }
  memfs: {
    releasedModelBytes: number
    heapBytes: number
    memfsFiles: number
    memfsBytes: number
  } | null
  noiseScale: number | null
  silenceScale: number
  frontend: string | null
  frontendTokens: number | null
  /** True when the current chapter had to fall back to the system voice. */
  aiFallback: boolean
  bookLexiconVersion: number
  curatedHash: string
}

interface LoadChapterOptions {
  target?: number | 'end'
  anchor?: string | null
  autoplay: boolean
  attempt?: number
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

export class ReaderController {
  private readonly options: ReaderControllerOptions
  private readonly speech = new WebSpeechDriver()
  private readonly ai: AiModelManager
  private readonly bookLexicon: BookLexiconService
  private readonly aiSpeech = new SherpaDriver()
  /** A2: one toast per degraded word/character, cleared when the book changes. */
  private readonly degradeNotices = new Set<string>()
  private readonly mediaSession: MediaSessionController
  private readonly wakeLock: ScreenWakeLock
  private session: ReaderSession | null = null
  private highlighter: Highlighter | null = null
  private chapters: ChapterInfo[] = []
  private settings: ReaderSettings
  private isPlaying = false
  private autoStart = false
  private isLoading = false
  private chapterLoading = false
  private initialized = false
  private destroyed = false
  private displayInFlight = false
  private pocketActive = false
  private units: SpeechUnit[] = []
  private sentenceIndex = 0
  private sentenceEndIndex = 0
  private sentenceCount = 0
  private chapterIndex = -1
  private chapterLabel = ''
  private playbackGeneration = 0
  private chapterToken = 0
  private saveTimer: number | null = null
  private sentenceGapTimer: number | null = null
  private chunkGapTimer: number | null = null
  private sentenceGapActive = false
  private activePlan: SpeechChunk[] | null = null
  private activePlanIndex = 0
  // Survives resetActivePlan while a replacement voice initializes, so a
  // second voice change resumes the same chunk instead of the unit opening.
  private restartPlanIndex = 0
  private activePlanGeneration = 0
  private activeChunk: SpeechChunk | null = null
  private readonly iosDevice = isIOSDevice()
  private englishSkipped = 0
  private englishSkipNoticed = false
  private progressWriteChain: Promise<void> = Promise.resolve()
  private progressErrorShown = false
  private wakeLockNoticeShown = false
  private englishVoiceNoticeShown = false
  private unsubscribeVoices: (() => void) | null = null
  private unsubscribeEnglishVoices: (() => void) | null = null
  private unsubscribeAi: (() => void) | null = null
  private unsubscribeBookLexicon: (() => void) | null = null
  private aiStatus: AiModelStatus
  private aiInitPromise: Promise<void> | null = null
  private aiFallback = false
  private aiLoadedPackId: string | null = null
  private aiLoadedVoiceId: string | null = null
  private aiLoadedOverlay = ''
  private aiLoadedEnglishPackId: string | null = null
  private aiLoadedEnglishVoiceId: string | null = null
  private aiRuntimeGeneration = 0
  private englishAiGeneration = 0
  private englishAiInitPromise: Promise<void> | null = null
  private englishAiFallback = false
  private activeEngine: TtsEngine | null = null
  private activeLang: 'zh' | 'en' | null = null
  // Diagnostics only: the last engine that actually spoke, kept after pause so
  // the feedback report can say whether playback used matcha or the system voice.
  private lastActiveEngine: TtsEngine | null = null
  private lastActiveLang: 'zh' | 'en' | null = null
  private measuredZhMsPerChar: number | null = null
  private measuredEnMsPerChar: number | null = null
  private lastSampledAudioMs: number | null = null
  private lastSampledEnAudioMs: number | null = null
  private prewarmTimer: number | null = null
  private prewarmStarted = false
  private batch: ActiveBatch | null = null
  private deferredPrefetch: {
    from: number
    lang: 'zh' | 'en'
    generation: number
  } | null = null
  private leadStartPending = false
  private transientUnits: SpeechUnit[] = []
  private leadStartAt: number | null = null
  private leadChars = 0
  private interruptRestarts = 0
  private interruptResumeTimer: number | null = null
  private interruptResumeAttempt = 0
  /** The next playback comes from a restart and must not renew the budget. */
  private restarting = false
  private healthTimer: number | null = null
  private slowRtfStreak = 0
  private slowAiNoticeShown = false
  private lastRtfSynthMs: number | null = null
  private stageTapAbort: AbortController | null = null

  private readonly handleVisibility = () => {
    flightRecorder.record(
      document.visibilityState === 'hidden' ? 'page:hidden' : 'page:visible',
      {
        playing: this.isPlaying,
        loading: this.isLoading,
        engine: this.activeEngine,
        lang: this.activeLang,
        chapter: this.chapterIndex,
        sentence: this.sentenceIndex,
        ...this.sinkState(),
      },
    )
    if (document.visibilityState === 'hidden') {
      void this.saveNow()
      this.skipActiveEnglish()
      return
    }
    this.showEnglishSkipNotice()
    this.aiSpeech.restoreMedia()
    this.verifyPlayback()
  }

  private readonly handlePageShow = () => {
    this.verifyPlayback()
  }

  private readonly handlePageHide = () => {
    void this.saveNow()
  }

  constructor(options: ReaderControllerOptions) {
    this.options = options
    // A2: degrade at sentence level — one bad row or rare character no longer
    // releases the offline runtime. Surface a one-time toast per value.
    this.aiSpeech.onDegrade = (kind, value) => {
      const key = `${kind}:${value}`
      if (this.degradeNotices.has(key)) return
      this.degradeNotices.add(key)
      if (kind === 'invalid-lexicon-row') {
        this.options.onToast(`“${value}”的读音暂不可用，已跳过该词，本句其余内容照常朗读。`)
      } else {
        this.options.onToast(`“${value}”暂时不认识，已跳过，本句其余内容照常朗读。`)
      }
    }
    this.settings = { ...options.settings }
    this.ai = new AiModelManager(
      this.settings.aiVoiceId,
      this.settings.aiEnglishVoiceId,
    )
    this.aiStatus = this.ai.getStatus()
    this.bookLexicon = new BookLexiconService(this.ai, options.book.id)
    this.bookLexicon.setEnabled(this.settings.autoBookPolyphones)
    this.unsubscribeBookLexicon = this.bookLexicon.subscribe((status) => {
      this.options.onBookLexiconStatus?.(status)
    })
    this.mediaSession = new MediaSessionController(
      options.book.title,
      options.book.author,
    )
    this.wakeLock = new ScreenWakeLock(() => {
      if (this.isPlaying) {
        this.options.onToast('系统未允许屏幕常亮，请调高自动锁屏时间。')
      }
    })
    this.mediaSession.bind({
      play: () => this.play(),
      pause: (source) => this.pause(source ?? 'media-session'),
      next: () => this.nextSentence(),
      previous: () => this.previousSentence(),
    })
    document.addEventListener('visibilitychange', this.handleVisibility)
    window.addEventListener('pageshow', this.handlePageShow)
    window.addEventListener('pagehide', this.handlePageHide)
    this.attachStageTaps()
  }

  get canSpeak(): boolean {
    return this.speech.supported || this.aiStatus.supported
  }

  getAiStatus(): AiModelStatus {
    return this.ai.getStatus()
  }

  getBookLexiconStatus(): BookLexiconStatus {
    return this.bookLexicon.getStatus()
  }

  /**
   * Applies a saved listening correction. Debounced by the caller: both "save
   * locally" and "submit issue" emit the same `saved` event.
   *
   * E1: the overlay is hot-swapped into the worker's JS frontend, so the next
   * sentence uses the new reading without releasing the offline runtime or
   * re-speaking the current sentence. Only on failure do we fall back to the
   * old full re-init. Returns false when nothing changed.
   */
  applyLivePronunciations(overlay: string, hash: string): boolean {
    if (this.destroyed) return false
    const changed = this.bookLexicon.setLiveOverlay(overlay, hash)
    if (!changed) return false
    if (this.aiSpeech.initialized) {
      this.clearTransientUnits()
      // Fall back to the full re-init when the driver has no hot-swap (older
      // runtime) — keeps the correction effective in every environment.
      if (typeof this.aiSpeech.updateOverlay !== 'function') {
        this.releaseAiRuntime()
        if (this.isPlaying) this.speakCurrent()
        return true
      }
      const lang = this.aiVoiceLang()
      void this.aiSpeech.updateOverlay(lang, overlay).then((result) => {
        if (this.destroyed) return
        if (!result.ok) {
          // Fall back to the original behaviour if the hot swap failed.
          this.releaseAiRuntime()
          if (this.isPlaying) this.speakCurrent()
          return
        }
        if (result.nativeStale) {
          // The native FST instance keeps the old lexicon until its next
          // rebuild; the application G2P path (直输) is already correct.
          this.options.onToast('读音已更新，下一句生效；个别使用原生读法的句子将在下次重新载入后更新。')
        }
      })
    }
    return true
  }

  private aiVoiceLang(): 'en' | 'zh' {
    const voice = this.ai?.getVoice(this.settings.aiVoiceId)
    return voice?.lang === 'en' ? 'en' : 'zh'
  }

  getFeedbackSnapshot(): FeedbackSnapshot | null {
    const highlighter = this.highlighter
    if (!highlighter || this.sentenceCount === 0) return null
    const chapter = this.chapters[this.chapterIndex] ?? null
    const lexicon = this.bookLexicon.getReportInfo()
    const targetEngine: TtsEngine =
      this.activeEngine ??
      (this.settings.engine === 'sherpa' || this.chineseOfflineActive()
        ? 'sherpa'
        : 'system')

    let voice: FeedbackVoice
    if (targetEngine === 'sherpa') {
      const selected = this.ai.getVoice(this.settings.aiVoiceId)
      const pack =
        this.aiStatus.packs.find((item) => item.id === selected?.packId) ?? null
      voice = {
        engine: 'sherpa',
        activeEngine: this.activeEngine ?? this.lastActiveEngine,
        activeLang: this.activeLang ?? this.lastActiveLang,
        voiceId: selected?.id ?? this.settings.aiVoiceId,
        voiceLabel: selected?.label ?? '离线 AI 音色',
        packId: selected?.packId ?? null,
        packVersion: pack?.version ?? this.aiStatus.version,
        modelType: selected?.modelType ?? null,
        overlaySupported: selected?.modelType === 'matcha',
        autoBookPolyphones: lexicon.enabled,
        bookLexiconVersion: lexicon.version,
        curatedHash: lexicon.curatedHash,
      }
    } else {
      const systemVoice =
        this.speech
          .getVoices()
          .find((item) => item.uri === this.settings.voiceURI) ?? null
      voice = {
        engine: 'system',
        activeEngine: this.activeEngine ?? this.lastActiveEngine,
        activeLang: this.activeLang ?? this.lastActiveLang,
        voiceId: this.settings.voiceURI ?? 'auto',
        voiceLabel: systemVoice?.name ?? '系统语音',
        packId: null,
        packVersion: '',
        modelType: null,
        overlaySupported: false,
        autoBookPolyphones: lexicon.enabled,
        bookLexiconVersion: lexicon.version,
        curatedHash: lexicon.curatedHash,
      }
    }

    return {
      chapterIndex: this.chapterIndex,
      chapterLabel: this.chapterLabel,
      chapterHref: chapter?.href ?? '',
      sentenceIndex: this.sentenceIndex,
      sentenceEndIndex: this.sentenceEndIndex,
      paragraphs: buildFeedbackParagraphs(
        highlighter.sentences,
        this.sentenceIndex,
        chapter?.href ?? '',
      ),
      voice,
    }
  }

  async init(): Promise<ChapterInfo[]> {
    this.session = await createReaderSession(
      this.options.book,
      this.options.container,
      {
        onContentReady: this.handleContentReady,
        onSentenceTap: (index) => this.seekToSentence(index),
        onContentTap: () => this.options.onContentTap?.(),
        onPageSwipe: (direction) => this.turnPage(direction),
        onLinkNavigate: (chapterIndex, anchor) => {
          void this.jumpToChapter(chapterIndex, anchor)
        },
        onExternalLink: (url) => this.openExternal(url),
        onError: (message) => this.options.onToast(message),
        onReflow: this.handleReflow,
      },
    )
    this.session.setStyle(this.settings)

    this.unsubscribeAi = this.ai.subscribe((status) => {
      this.aiStatus = status
      const englishVoice = status.englishVoice
      const englishPack = englishVoice
        ? (status.packs.find((item) => item.id === englishVoice.packId) ??
          (status.englishPack?.id === englishVoice.packId
            ? status.englishPack
            : null))
        : null
      if (englishPack?.phase === 'ready') this.englishAiFallback = false
      this.options.onAiStatus?.(status)
      this.emitState()
      this.maybeStartBookLexicon()
      this.schedulePrewarm()
    })

    const [opened] = await Promise.all([
      this.session.open(this.options.book.file),
      (async () => {
        await this.ai
          .setVariantPreference(this.settings.aiVariant)
          .catch(() => undefined)
        await this.ai.refresh().catch(() => undefined)
      })(),
    ])
    this.chapters = opened.chapters

    const saved = this.options.progress
    const initialChapter = clamp(
      saved?.bookId === this.options.book.id ? (saved?.chapterIndex ?? 0) : 0,
      0,
      Math.max(this.chapters.length - 1, 0),
    )
    const initialSentence =
      saved?.bookId === this.options.book.id ? Math.max(0, saved.sentenceIndex) : 0

    this.chapterLoading = true
    this.isLoading = true
    this.emitState()

    let render: ChapterRender
    try {
      render = await this.session.displayChapter(initialChapter)
    } catch (error) {
      this.chapterLoading = false
      this.isLoading = false
      this.emitState()
      throw error
    }

    this.chapterLoading = false
    this.adoptRender(render, {
      target: initialSentence,
      scroll: initialSentence > 0,
      forceScroll: initialSentence > 0,
      behavior: 'auto',
    })
    this.initialized = true
    this.isLoading = false
    this.emitState()
    void this.saveNow()
    this.maybeStartBookLexicon()
    this.schedulePrewarm()

    if (this.options.onVoicesChanged) {
      this.unsubscribeVoices = this.speech.subscribeVoices(this.options.onVoicesChanged)
    }
    if (this.options.onEnglishVoicesChanged) {
      this.unsubscribeEnglishVoices = this.speech.subscribeEnglishVoices(
        this.options.onEnglishVoicesChanged,
      )
    }

    return this.chapters
  }

  getVoices(): VoiceOption[] {
    return this.speech.getVoices()
  }

  getEnglishVoices(): VoiceOption[] {
    return this.speech.getEnglishVoices()
  }

  refreshSystemVoices(): VoiceOption[] {
    return this.speech.refreshVoices()
  }

  refreshEnglishVoices(): VoiceOption[] {
    return this.speech.refreshEnglishVoices()
  }

  previewSystemVoice(voiceURI: string | null): void {
    if (this.destroyed || this.isPlaying) return
    if (!this.speech.supported) {
      this.options.onToast('当前浏览器不支持系统语音试听。')
      return
    }
    const started = this.speech.preview(
      voiceURI,
      '你好，欢迎收听，这是当前系统音色的试听。',
      this.settings.rate,
    )
    if (!started) this.options.onToast('系统音色试听失败，请稍后重试。')
  }

  previewEnglishVoice(voiceURI: string | null): void {
    if (this.destroyed || this.isPlaying) return
    if (!this.speech.supported) {
      this.options.onToast('当前浏览器不支持系统语音试听。')
      return
    }
    const started = this.speech.preview(
      voiceURI,
      'Hello, this is a preview of the English voice.',
      this.settings.rate * this.settings.englishRate,
      'en',
      this.settings.englishVolume,
    )
    if (!started) this.options.onToast('英文音色试听失败，请稍后重试。')
  }

  getDiagnostics(): ReaderDiagnostics {
    const voice = this.ai.getVoice(this.settings.aiVoiceId)
    const stats = this.aiSpeech.stats
    const lexicon = this.bookLexicon.getReportInfo()
    return {
      engine: this.settings.engine,
      activeEngine: this.activeEngine ?? this.lastActiveEngine,
      activeLang: this.activeLang ?? this.lastActiveLang,
      voiceLabel: voice?.label ?? '山岚',
      packId: this.aiLoadedPackId,
      aiPhase: this.aiStatus.phase,
      units: this.units.length,
      sentences: this.sentenceCount,
      stats,
      englishStats: this.aiSpeech.englishStats,
      sink: this.aiSpeech.sinkDiagnostics,
      cache: this.cacheState(),
      memfs: this.memfsState(),
      noiseScale: stats?.noiseScale ?? this.settings.labNoiseScale,
      silenceScale: this.settings.labSilenceScale,
      frontend: stats?.lastFrontend ?? null,
      frontendTokens: stats?.lastTokenCount ?? null,
      aiFallback: this.aiFallback,
      bookLexiconVersion: lexicon.version,
      curatedHash: lexicon.curatedHash,
    }
  }

  cancelVoicePreview(): void {
    if (!this.isPlaying) this.speech.cancel()
  }

  private sinkState(): {
    sinkMode: MediaSinkDiagnostics['mode'] | null
    sinkState: MediaSinkDiagnostics['state'] | null
    lastError: string | null
  } {
    const diagnostics = (
      this.aiSpeech as unknown as {
        sinkDiagnostics?: MediaSinkDiagnostics
      }
    ).sinkDiagnostics
    return {
      sinkMode: diagnostics?.mode ?? null,
      sinkState: diagnostics?.state ?? null,
      lastError: diagnostics?.lastError ?? null,
    }
  }

  private cacheState(): ReaderDiagnostics['cache'] {
    const diagnostics = (
      this.aiSpeech as unknown as {
        cacheDiagnostics?: ReaderDiagnostics['cache']
      }
    ).cacheDiagnostics
    return (
      diagnostics ?? {
        audioBytes: 0,
        wavBytes: 0,
        entries: 0,
        pinned: 0,
        audioLimitBytes: 0,
        wavLimitBytes: 0,
      }
    )
  }

  private memfsState(): ReaderDiagnostics['memfs'] {
    return (
      this.aiSpeech as unknown as {
        memfsDiagnostics?: ReaderDiagnostics['memfs']
      }
    ).memfsDiagnostics ?? null
  }

  refreshWorkerStats(): void {
    const driver = this.aiSpeech as unknown as {
      refreshWorkerStats?: () => void
    }
    driver.refreshWorkerStats?.()
  }

  async runLockScreenRealLoadProbe(): Promise<RealLoadResult> {
    const startedWall = Date.now()
    const unavailable = (reason: string): RealLoadResult => ({
      available: false,
      ok: false,
      reason,
      synthMs: null,
      startLatencyMs: null,
      gapSwitchMs: null,
      steps: [{ name: 'unavailable', at: Date.now(), detail: reason }],
      startedWall,
      endedWall: Date.now(),
    })
    if (this.destroyed) return unavailable('阅读器已关闭。')
    if (this.isPlaying) return unavailable('正在朗读，无法进行真实负载自检。')
    if (!this.aiStatus.supported) {
      return unavailable('当前浏览器不支持离线音色。')
    }
    const voice = this.ai.getVoice(this.settings.aiVoiceId)
    if (voice?.modelType !== 'matcha') {
      return unavailable('当前音色不是山岚，无法测试真实合成。')
    }
    if (!this.aiSpeech.initialized) {
      return unavailable('离线音色尚未初始化，请先朗读几秒再测试。')
    }

    const unit = this.currentUnit()
    const next = this.nextUnit()
    const stamp = Date.now().toString(36).slice(-4)
    const first = (unit?.speechText ?? '山岚语音锁屏真实负载自检。')
      .replace(/\s+/g, '')
      .slice(0, 28)
    const second = (next?.speechText ?? '这是第二段真实合成语音。')
      .replace(/\s+/g, '')
      .slice(0, 28)
    return this.aiSpeech.probeMediaSwitching(
      [`${first}，自检第${stamp}轮。`, `${second}，切换第${stamp}轮。`],
      90,
      18_000,
    )
  }

  setSettings(next: ReaderSettings): void {
    const previous = this.settings
    const styleChanged =
      next.theme !== previous.theme || next.fontSize !== previous.fontSize
    const engineChanged = next.engine !== previous.engine
    const rateChanged = next.rate !== previous.rate
    const voiceChanged = next.voiceURI !== previous.voiceURI
    const englishVoiceChanged = next.englishVoiceURI !== previous.englishVoiceURI
    const englishToneChanged =
      next.englishVolume !== previous.englishVolume ||
      next.englishRate !== previous.englishRate
    const aiVoiceChanged = next.aiVoiceId !== previous.aiVoiceId
    const aiEnglishVoiceChanged =
      next.aiEnglishVoiceId !== previous.aiEnglishVoiceId
    const aiVariantChanged = next.aiVariant !== previous.aiVariant
    const groupingChanged = next.groupSentences !== previous.groupSentences
    const labNoiseChanged = next.labNoiseScale !== previous.labNoiseScale
    const labSilenceChanged = next.labSilenceScale !== previous.labSilenceScale
    const englishAiChanged = next.englishAi !== previous.englishAi
    const chineseRouteChanged =
      next.preferChineseOffline !== previous.preferChineseOffline

    this.settings = { ...next }
    if (!this.isPlaying && (rateChanged || englishToneChanged)) this.emitState()
    if (styleChanged) this.session?.setStyle(this.settings)
    if (aiVoiceChanged) {
      this.handleAiVoiceChange(previous.aiVoiceId, next.aiVoiceId)
    }
    if (aiEnglishVoiceChanged) {
      this.ai.selectEnglishVoice(next.aiEnglishVoiceId)
      this.englishAiFallback = false
      this.releaseEnglishAi()
    }
    if (aiVariantChanged) {
      if (this.isPlaying) this.pause()
      void this.ai.setVariantPreference(next.aiVariant)
      this.releaseAiRuntime()
    }
    if (englishAiChanged) {
      this.englishAiFallback = false
      if (!next.englishAi) {
        this.releaseEnglishAi()
      }
    }
    if (next.autoBookPolyphones !== previous.autoBookPolyphones) {
      this.bookLexicon.setEnabled(next.autoBookPolyphones)
    }
    this.maybeStartBookLexicon()

    if (labNoiseChanged) this.releaseAiRuntime()

    if (groupingChanged) {
      this.rebuildUnits()
      this.clearSentenceGap()
      this.clearChunkGap()
      if (!this.pocketActive) {
        this.highlightCurrent({ scroll: true, behavior: 'smooth' })
      }
      this.emitState()
      void this.saveNow()
    }

    if (engineChanged) {
      this.aiFallback = false
      if (next.engine === 'system') {
        this.aiSpeech.cancel('engine-system')
        this.releaseAiRuntime()
        this.activeEngine = this.isPlaying ? 'system' : null
        if (this.activeEngine) this.lastActiveEngine = this.activeEngine
      } else {
        this.aiSpeech.unlock('settings-engine')
        if (!this.isPlaying) this.speech.cancel()
      }
      if (this.isPlaying) this.speakCurrent()
      return
    }

    if (!this.isPlaying) {
      if (voiceChanged || englishVoiceChanged) this.speech.cancel()
      return
    }

    if (next.engine === 'sherpa') {
      if (
        rateChanged ||
        aiVoiceChanged ||
        aiEnglishVoiceChanged ||
        groupingChanged ||
        labNoiseChanged ||
        labSilenceChanged ||
        englishVoiceChanged ||
        englishToneChanged ||
        englishAiChanged
      ) {
        this.speakCurrent(aiEnglishVoiceChanged ? this.restartPlanIndex : 0)
      }
      return
    }

    if (
      rateChanged ||
      voiceChanged ||
      englishVoiceChanged ||
      englishToneChanged ||
      groupingChanged ||
      chineseRouteChanged
    ) {
      this.speakCurrent()
    }
  }

  private handleAiVoiceChange(previousId: string, nextId: string): void {
    const nextVoice = this.ai.getVoice(nextId)
    if (!nextVoice) return

    const previousVoice = this.ai.getVoice(previousId)
    this.ai.selectVoice(nextId)
    this.aiFallback = false

    const adapterChanged =
      (previousVoice?.voiceFile ?? null) !== (nextVoice.voiceFile ?? null)
    if (
      this.aiSpeech.initialized &&
      previousVoice?.engine === nextVoice.engine &&
      previousVoice.packId === nextVoice.packId &&
      !adapterChanged
    ) {
      this.aiSpeech.setSpeaker(nextVoice.speakerId)
      this.aiLoadedVoiceId = nextVoice.id
    } else if (previousVoice?.engine !== nextVoice.engine || adapterChanged) {
      // A different engine or a different FiLM adapter (mili per-voice packs)
      // needs a fresh worker load; keeping the old adapter would speak the
      // previous voice while the UI claims the new one.
      this.releaseAiRuntime()
    }

    if (this.isPlaying && this.settings.engine === 'sherpa') {
      this.aiSpeech.cancel()
    }
  }

  prepareAiEngine(source = 'prepare-ai-engine'): void {
    if (!this.destroyed) this.aiSpeech.unlock(source)
  }

  async downloadAiModel(packId: string): Promise<void> {
    if (this.destroyed) throw new Error('阅读器已关闭。')
    await this.ai.download(packId)
  }

  async removeAiModel(packId: string): Promise<void> {
    const englishPack =
      this.aiStatus.englishPack?.id === packId
        ? this.aiStatus.englishPack
        : null
    const pack =
      englishPack ?? this.aiStatus.packs.find((item) => item.id === packId)
    if (!pack) throw new Error('找不到要删除的音色包。')
    if (pack.phase === 'downloading') {
      throw new Error('音色包正在下载，请稍后再删除。')
    }

    if (englishPack) {
      if (
        this.isPlaying &&
        this.activeEngine === 'sherpa' &&
        this.activeChunk?.lang === 'en'
      ) {
        this.pause()
      }
      this.releaseEnglishAi()
      this.englishAiFallback = false
      await this.ai.remove(packId)
      return
    }

    const removesSelected = pack.voices.some(
      (voice) => voice.id === this.settings.aiVoiceId,
    )
    const removesLoaded = this.aiLoadedPackId === pack.id
    const removesEnglishVoice = this.aiStatus.englishVoice?.packId === pack.id
    const removingActiveEnglish =
      removesEnglishVoice && this.activeChunk?.lang === 'en'
    if (
      this.isPlaying &&
      this.activeEngine === 'sherpa' &&
      (removesSelected || removesLoaded || removingActiveEnglish)
    ) {
      this.pause()
    }

    this.aiFallback = false
    if (removesLoaded) this.releaseAiRuntime()
    else if (this.aiLoadedEnglishPackId === pack.id) {
      this.releaseEnglishAi()
    }
    await this.ai.remove(packId)
  }

  setPocketActive(active: boolean): void {
    if (this.pocketActive === active) return
    this.pocketActive = active

    if (!active && this.sentenceCount > 0) {
      this.highlightCurrent({
        scroll: true,
        behavior: 'smooth',
        forceScroll: true,
      })
    }
  }

  play(options?: { autoStart?: boolean }): void {
    if (this.destroyed || !this.initialized || this.isPlaying) return
    this.autoStart = options?.autoStart === true

    if (!this.canSpeak) {
      this.options.onToast('当前浏览器不支持语音朗读，请更换浏览器。')
      return
    }

    const wantsAi =
      this.settings.engine === 'sherpa' || !this.speech.supported
    const chineseOffline = this.chineseOfflineActive()
    // Keep the overlay-refresh guarantee when Chinese alone uses the offline
    // engine; the rest of wantsAi (readiness toast, aiFallback) stays on the
    // original engine setting so no download prompt appears on first launch.
    if (wantsAi || chineseOffline) this.refreshAiOverlayIfNeeded()
    // iOS only trusts speech synthesis started from this gesture. The first
    // system utterance — pure system mode or an English chunk in AI mode — is
    // spoken after an async delay, so unlock inside the tap regardless of engine.
    this.speech.unlock()
    // Chinese offline audio also needs the media/AudioContext unlocked inside
    // this gesture, even though `wantsAi` is false for the system engine.
    if (chineseOffline && !wantsAi) this.aiSpeech.unlock('play-chinese-offline')
    if (wantsAi) {
      if (!this.aiStatus.supported) {
        if (!this.speech.supported) {
          this.options.onToast('当前浏览器不支持语音朗读，请更换浏览器。')
          return
        }
        this.aiFallback = true
        this.options.onToast('当前浏览器不支持离线 AI 音色，已使用系统语音。')
      } else if (!this.aiPackReadyForChapter()) {
        if (!this.speech.supported) {
          this.options.onToast('请先在阅读设置中下载离线音色包。')
          return
        }
        this.aiFallback = true
        this.options.onToast('离线音色包尚未就绪，本次使用系统语音。')
      } else {
        this.aiFallback = false
        this.aiSpeech.unlock('play')
      }
    } else {
      this.aiFallback = false
    }

    if (this.iosDevice && (!wantsAi || this.aiFallback)) {
      this.notifyIosSilentSwitch()
    }

    if (this.chapterLoading) {
      this.isPlaying = true
      this.isLoading = true
      this.enableWakeLock()
      this.emitState()
      return
    }

    if (this.sentenceCount === 0) {
      if (this.chapterIndex < this.chapters.length - 1) {
        void this.loadChapter(this.chapterIndex + 1, { target: 0, autoplay: true })
      } else {
        this.options.onToast('这一章没有可朗读的文字。')
      }
      return
    }

    this.isPlaying = true
    this.isLoading = true
    this.enableWakeLock()
    this.clearTransientUnits()
    this.leadStartPending = true
    this.emitState()
    this.speakCurrent()
  }

  // iOS 的静音拨片会静音 speechSynthesis（AI 音色的媒体播放不受影响），网页
  // 读不到拨片状态，只能在首次用系统语音时提醒一次。
  private notifyIosSilentSwitch(): void {
    try {
      if (localStorage.getItem('shusheng:ios-silent-hint')) return
      localStorage.setItem('shusheng:ios-silent-hint', '1')
    } catch {
      // 存储不可用时退化为每次会话提示。
    }
    this.options.onToast(
      '系统语音会被静音键挡住：若没有声音，请关闭 iPhone 左侧静音开关（露出橙色为静音）。',
    )
  }

  pause(source = 'user'): void {
    if (this.destroyed) return
    this.isPlaying = false
    this.autoStart = false
    this.playbackGeneration += 1
    this.deferredPrefetch = null
    this.clearSentenceGap()
    this.clearChunkGap()
    this.resetActivePlan()
    this.batch = null
    this.clearTransientUnits()
    this.leadStartPending = false
    this.interruptRestarts = 0
    this.restarting = false
    this.clearHealthTimer()
    this.clearInterruptResume()
    this.speech.cancel()
    this.aiSpeech.cancel(`pause:${source}`)
    this.lastActiveEngine = this.activeEngine ?? this.lastActiveEngine
    this.lastActiveLang = this.activeLang ?? this.lastActiveLang
    this.activeEngine = null
    this.activeLang = null
    this.isLoading = this.chapterLoading
    this.disableWakeLock()
    this.emitState()
    void this.saveNow()
  }

  toggle(): void {
    if (this.isPlaying) this.pause()
    else this.play()
  }

  nextSentence(): void {
    if (this.destroyed || !this.initialized || this.chapterLoading) return

    const next = this.nextUnit()
    if (next) {
      this.seekToSentence(next.start)
      return
    }

    if (this.chapterIndex < this.chapters.length - 1) {
      void this.loadChapter(this.chapterIndex + 1, {
        target: 0,
        autoplay: this.isPlaying,
      })
      return
    }

    if (this.isPlaying) {
      this.finishBook('已经读完最后一章。')
    } else {
      this.options.onToast('已经是最后一章了。')
    }
  }

  previousSentence(): void {
    if (this.destroyed || !this.initialized || this.chapterLoading) return

    // E3: keep the current clip's rendered wave pinned so coming back to it
    // reuses the same audio instead of synthesising a different random variant.
    if (this.activeChunk && this.chineseOfflineActive()) {
      this.aiSpeech.pinLookback([this.aiRequest(this.activeChunk)])
    }

    const previous = this.previousUnit()
    if (previous) {
      this.seekToSentence(previous.start)
      return
    }

    if (this.chapterIndex > 0) {
      void this.loadChapter(this.chapterIndex - 1, {
        target: 'end',
        autoplay: this.isPlaying,
      })
      return
    }

    this.options.onToast('已经是第一句了。')
  }

  seekToSentence(index: number): void {
    if (this.destroyed || !this.initialized || !this.highlighter || this.sentenceCount === 0) {
      return
    }

    const target = clamp(index, 0, this.sentenceCount - 1)
    if (this.isPlaying && this.seekInsideBatch(target)) return
    this.clearTransientUnits()
    this.setPositionFromSentence(target)
    this.clearSentenceGap()
    this.clearChunkGap()
    this.resetActivePlan()

    if (this.isPlaying) {
      this.leadStartPending = true
      this.speakCurrent()
      return
    }

    this.playbackGeneration += 1
    if (!this.pocketActive) {
      this.highlightCurrent({
        scroll: true,
        behavior: 'smooth',
        forceScroll: true,
      })
    }
    this.emitState()
    void this.saveNow()
  }

  turnPage(direction: 'next' | 'previous'): void {
    if (this.destroyed || !this.initialized || this.chapterLoading || this.isPlaying) {
      return
    }

    const step = direction === 'next' ? 1 : -1
    if (this.highlighter?.pageBy(step)) return

    if (direction === 'next') {
      if (this.chapterIndex < this.chapters.length - 1) {
        void this.loadChapter(this.chapterIndex + 1, {
          target: 0,
          autoplay: false,
        })
      }
      return
    }

    if (this.chapterIndex > 0) {
      void this.loadChapter(this.chapterIndex - 1, {
        target: 'end',
        autoplay: false,
      })
    }
  }

  jumpToChapter(index: number, anchor: string | null = null): void {
    if (
      this.destroyed ||
      !this.initialized ||
      index < 0 ||
      index >= this.chapters.length
    ) {
      return
    }

    if (index === this.chapterIndex) {
      if (anchor) this.session?.scrollToAnchor(anchor)
      return
    }

    void this.loadChapter(index, {
      target: 0,
      anchor,
      autoplay: this.isPlaying,
    })
  }

  saveNow(): Promise<void> {
    if (this.saveTimer !== null) {
      window.clearTimeout(this.saveTimer)
      this.saveTimer = null
    }
    this.persistProgress()
    return this.progressWriteChain.catch(() => undefined)
  }

  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.isPlaying = false
    this.playbackGeneration += 1
    this.clearSentenceGap()
    this.clearChunkGap()
    this.clearHealthTimer()
    this.clearInterruptResume()
    this.batch = null
    this.deferredPrefetch = null
    this.clearTransientUnits()
    this.leadStartPending = false
    if (this.prewarmTimer !== null) {
      window.clearTimeout(this.prewarmTimer)
      this.prewarmTimer = null
    }
    if (this.saveTimer !== null) {
      window.clearTimeout(this.saveTimer)
      this.saveTimer = null
    }
    this.persistProgress()

    this.unsubscribeVoices?.()
    this.unsubscribeVoices = null
    this.unsubscribeEnglishVoices?.()
    this.unsubscribeEnglishVoices = null
    this.unsubscribeAi?.()
    this.unsubscribeAi = null
    this.unsubscribeBookLexicon?.()
    this.unsubscribeBookLexicon = null
    this.bookLexicon.dispose()
    this.speech.destroy()
    this.aiSpeech.release()
    this.mediaSession.clear()
    this.wakeLock.destroy()
    this.session?.destroy()
    this.session = null
    this.highlighter = null

    this.stageTapAbort?.abort()
    this.stageTapAbort = null

    document.removeEventListener('visibilitychange', this.handleVisibility)
    window.removeEventListener('pageshow', this.handlePageShow)
    window.removeEventListener('pagehide', this.handlePageHide)
  }

  private attachStageTaps(): void {
    const controller = new AbortController()
    this.stageTapAbort = controller
    bindStageTaps(
      this.options.container,
      (clientX, clientY) => {
        if (this.destroyed || !this.initialized || this.chapterLoading) return
        this.session?.tapAt(clientX, clientY)
      },
      controller.signal,
    )
  }

  private async loadChapter(index: number, options: LoadChapterOptions): Promise<boolean> {
    if (
      this.destroyed ||
      !this.session ||
      index < 0 ||
      index >= this.chapters.length
    ) {
      return false
    }

    const token = ++this.chapterToken
    this.playbackGeneration += 1
    this.clearSentenceGap()
    this.clearChunkGap()
    this.clearTransientUnits()
    this.resetActivePlan()
    this.speech.cancel()
    this.aiSpeech.cancel('chapter-load')
    this.deferredPrefetch = null
    // Chapter parsing can take a moment; keep the iOS audio session alive so
    // the next clip is allowed to start once the text is ready. Checked by
    // mode rather than the previous chunk so a chapter ending on a different
    // engine still holds the session.
    if (options.autoplay && this.offlineAudioActive) {
      this.aiSpeech.keepAlive()
    }
    this.displayInFlight = true
    this.chapterLoading = true
    this.isLoading = true
    this.isPlaying = options.autoplay
    this.emitState()

    if (options.autoplay) this.enableWakeLock()

    try {
      const render = await this.session.displayChapter(index, {
        anchor: options.anchor ?? null,
      })
      if (token !== this.chapterToken || this.destroyed) return false

      this.displayInFlight = false
      this.chapterLoading = false

      const requested =
        options.target === 'end'
          ? render.highlighter.sentences.length - 1
          : (options.target ?? 0)
      const hasAnchor = Boolean(options.anchor)

      this.adoptRender(render, {
        target: requested,
        scroll: !hasAnchor && requested > 0,
        forceScroll: !hasAnchor && requested > 0,
        behavior: 'smooth',
      })
      void this.saveNow()
      if (!options.autoplay) {
        // A jump while paused may land on a chapter that needs the other
        // language runtime; the initial prewarm only covered the old chapter.
        this.prewarmStarted = false
        this.schedulePrewarm()
      }

      if (this.isPlaying) {
        if (this.sentenceCount === 0) {
          const attempt = options.attempt ?? 0
          if (index < this.chapters.length - 1 && attempt < this.chapters.length) {
            this.chapterLoading = true
            return this.loadChapter(index + 1, {
              target: 0,
              autoplay: true,
              attempt: attempt + 1,
            })
          }
          this.finishBook('后面的章节没有可朗读的文字。')
          return false
        }

        this.clearTransientUnits()
        this.leadStartPending = true
        this.speakCurrent()
      } else {
        this.isLoading = false
        this.chapterLoading = false
        this.emitState()
      }

      return true
    } catch (error) {
      if (token !== this.chapterToken || this.destroyed) return false

      this.displayInFlight = false
      this.chapterLoading = false
      if (error instanceof Error && error.name === 'AbortError') return false
      if (this.autoStart) {
        this.aiSpeech.cancel()
        this.chapterLoading = false
        this.blockAutoPlay()
        return false
      }

      this.aiSpeech.cancel()
      this.isPlaying = false
      this.isLoading = false
      this.disableWakeLock()
      this.options.onToast(
        error instanceof Error ? error.message : '章节加载失败，请重试。',
      )
      this.emitState()
      return false
    }
  }

  private adoptRender(
    render: ChapterRender,
    options: {
      target: number
      scroll: boolean
      forceScroll: boolean
      behavior: ScrollBehavior
    },
  ): void {
    this.highlighter = render.highlighter
    this.chapterIndex = render.chapter.index
    this.chapterLabel = render.chapter.label
    this.sentenceCount = render.highlighter.sentences.length
    this.rebuildUnits()
    if (this.sentenceCount > 0) {
      this.setPositionFromSentence(
        clamp(options.target, 0, this.sentenceCount - 1),
      )
    } else {
      this.sentenceIndex = 0
      this.sentenceEndIndex = 0
    }

    if (this.sentenceCount > 0 && !this.pocketActive) {
      this.highlightCurrent({
        scroll: options.scroll,
        forceScroll: options.forceScroll,
        behavior: options.behavior,
      })
    }
  }

  private rebuildUnits(): void {
    this.clearTransientUnits()
    this.units = buildSpeechUnits(this.highlighter?.sentences ?? [], {
      enabled: this.settings.groupSentences,
      // A slower device gets shorter utterances on the next chapter, using the
      // RTF measured during this one. No listener-visible change on desktop.
      maxChars: groupCharsForRtf(this.aiSpeech.stats?.lastRtf),
    })
    if (this.units.length === 0) {
      this.sentenceIndex = 0
      this.sentenceEndIndex = 0
      return
    }
    this.setPositionFromSentence(this.sentenceIndex)
  }

  private setPositionFromSentence(index: number): void {
    if (this.units.length === 0 || this.sentenceCount === 0) {
      this.sentenceIndex = 0
      this.sentenceEndIndex = 0
      return
    }

    const target = clamp(index, 0, this.sentenceCount - 1)
    let low = 0
    let high = this.units.length - 1
    let found = this.units[high]!

    while (low <= high) {
      const middle = (low + high) >> 1
      const unit = this.units[middle]!
      if (target < unit.start) high = middle - 1
      else if (target > unit.end) low = middle + 1
      else {
        found = unit
        break
      }
    }

    this.sentenceIndex = found.start
    this.sentenceEndIndex = found.end
  }

  private unitPosition(): number {
    const exact = this.units.findIndex((unit) => unit.start === this.sentenceIndex)
    if (exact >= 0) return exact
    return this.units.findIndex(
      (unit) => this.sentenceIndex >= unit.start && this.sentenceIndex <= unit.end,
    )
  }

  private currentUnit(): SpeechUnit | null {
    const position = this.unitPosition()
    return position >= 0 ? (this.units[position] ?? null) : null
  }

  private playbackUnit(): SpeechUnit | null {
    return this.transientUnits[0] ?? this.currentUnit()
  }

  private clearTransientUnits(): void {
    if (
      (!this.transientUnits || this.transientUnits.length === 0) &&
      this.leadStartAt === null
    ) {
      return
    }
    this.transientUnits = []
    this.leadStartAt = null
    this.leadChars = 0
  }

  private maybeStartLeadUnit(): void {
    if (!this.leadStartPending) return
    this.leadStartPending = false
    if (
      this.transientUnits.length > 0 ||
      !this.highlighter ||
      !this.aiSpeech.initialized
    ) {
      return
    }

    const unit = this.currentUnit()
    if (!unit || unit.end <= unit.start) return
    if (unit.start !== this.sentenceIndex) return
    if (/[\u2060-\u2063]/u.test(unit.speechText)) return
    if (unit.dialogue && unit.end === unit.start + 1) return

    const parentEntry = this.batchEntry(unit)
    if (!parentEntry) return
    if (this.aiSpeech.hasClip(this.aiRequest(parentEntry.chunk))) {
      flightRecorder.record('lead:skip', {
        reason: 'parent-cached',
        chars: this.countUnitChars(unit.speechText),
        hidden: isDocumentHidden(),
      })
      return
    }

    const sentences = this.highlighter.sentences
    const first = sentences[unit.start]
    if (!first) return
    const leadBase = buildSpeechUnits([first], { enabled: true })[0]
    if (!leadBase) return
    const lead: SpeechUnit = {
      ...leadBase,
      start: unit.start,
      end: unit.start,
    }
    const leadEntry = this.batchEntry(lead)
    if (!leadEntry) return
    if (this.aiSpeech.hasClip(this.aiRequest(leadEntry.chunk))) {
      flightRecorder.record('lead:skip', {
        reason: 'lead-cached',
        chars: this.countUnitChars(lead.speechText),
        hidden: isDocumentHidden(),
      })
      return
    }

    const leadChars = this.countUnitChars(lead.speechText)
    const parentChars = this.countUnitChars(unit.speechText)
    if (leadChars >= parentChars) return

    const tailSentences = sentences.slice(unit.start + 1, unit.end + 1)
    const tailUnits = buildSpeechUnits(tailSentences, {
      enabled: true,
      maxChars: groupCharsForRtf(this.aiSpeech.stats?.lastRtf),
    }).map((tail) => ({
      ...tail,
      start: tail.start + unit.start + 1,
      end: tail.end + unit.start + 1,
    }))

    this.cancelStalePreloads(this.aiRequest(leadEntry.chunk), true)
    this.transientUnits = [lead, ...tailUnits]
    this.leadStartAt = Date.now()
    this.leadChars = leadChars
    flightRecorder.record('lead:created', {
      parentSentences: unit.end - unit.start + 1,
      parentChars,
      firstChars: leadChars,
      cacheHit: false,
      tailUnits: tailUnits.length,
      hidden: isDocumentHidden(),
    })
  }

  private countUnitChars(text: string): number {
    return text.replace(/\s+/g, '').length
  }

  private cancelStalePreloads(
    options?: SherpaSynthesisOptions,
    includeActive = false,
  ): void {
    const driver = this.aiSpeech as unknown as {
      cancelStalePreloads?: (
        value?: SherpaSynthesisOptions,
        all?: boolean,
      ) => void
    }
    driver.cancelStalePreloads?.(options, includeActive)
  }

  private nextUnit(): SpeechUnit | null {
    const position = this.unitPosition()
    return position >= 0 ? (this.units[position + 1] ?? null) : null
  }

  private previousUnit(): SpeechUnit | null {
    const position = this.unitPosition()
    return position > 0 ? (this.units[position - 1] ?? null) : null
  }

  private highlightCurrent(options: HighlightOptions = {}): void {
    const unit = this.playbackUnit()
    if (!unit) return
    this.highlighter?.setActiveRange(unit.start, unit.end, options)
  }

  /**
   * The curated overlay, the per-book lexicon and the pronunciation guard only
   * reach Chinese Matcha chunks (AiModel.loadPack / SherpaDriver). With the
   * system engine selected those assets are wasted. Once the listener has
   * already downloaded the 山岚 pack, route Chinese runs through it so they
   * take effect — without forcing a download on first launch.
   *
   * English runs, unready/unsupported packs, AI fallback and the explicit
   * sherpa engine keep their original behaviour. Failing any check is a no-op,
   * so the switch is fully reversible.
   */
  private chineseOfflineActive(): boolean {
    if (!this.settings.preferChineseOffline) return false
    if (this.settings.engine !== 'system') return false
    if (!this.speech.supported || !this.aiStatus.supported) return false
    if (this.aiFallback) return false
    const voice = this.ai.getVoice(this.settings.aiVoiceId)
    if (voice?.modelType !== 'matcha') return false
    const pack = this.aiStatus.packs.find((item) => item.id === voice.packId)
    return Boolean(pack && pack.phase === 'ready' && pack.voices.length > 0)
  }

  private speakCurrent(startIndex = 0): void {
    if (!this.isPlaying || this.destroyed) return

    if (startIndex === 0) this.maybeStartLeadUnit()
    if (!this.playbackUnit()) {
      void this.advanceAfterSentenceEnd()
      return
    }

    // A locked screen only keeps the media element alive, so a chain of
    // per-sentence clips and callbacks is the fragile part; one continuous
    // clip is not.
    if (
      startIndex === 0 &&
      this.transientUnits.length === 0 &&
      this.batchCandidate()
    ) {
      void this.startBatch()
      return
    }

    this.speakUnits(startIndex)
  }

  private speakUnits(startIndex = 0): void {
    if (!this.isPlaying || this.destroyed) return

    const unit = this.playbackUnit()
    if (!unit) {
      void this.advanceAfterSentenceEnd()
      return
    }
    this.sentenceIndex = unit.start
    this.sentenceEndIndex = unit.end

    const chineseOffline = this.chineseOfflineActive()
    const useAi = this.useAiEngine()
    const segments = splitLanguageSegments(unit.speechText)
    const plan = this.buildSpeechPlan(
      segments.length ? segments : [{ text: unit.speechText, lang: 'zh' }],
      useAi,
      chineseOffline,
    )
    const hasAiChunks = plan.some((chunk) => chunk.engine === 'ai')
    this.activeEngine = hasAiChunks ? 'sherpa' : 'system'
    this.lastActiveEngine = this.activeEngine
    const index = Math.min(startIndex, Math.max(0, plan.length - 1))
    this.restartPlanIndex = index
    this.activeLang = plan[index]?.lang ?? null
    if (this.activeLang) this.lastActiveLang = this.activeLang

    const generation = ++this.playbackGeneration
    this.clearSentenceGap()
    this.clearChunkGap()
    this.resetActivePlan()
    this.batch = null
    this.deferredPrefetch = null
    if (!this.restarting) this.interruptRestarts = 0
    this.restarting = false
    this.isLoading = true

    if (!this.pocketActive) {
      this.highlightCurrent({
        scroll: this.settings.autoScroll,
        behavior: 'smooth',
      })
    }

    if (useAi) {
      this.speech.cancelActive()
      this.aiSpeech.prepareSpeech()
    } else {
      this.aiSpeech.cancel()
    }

    this.scheduleProgressSave()
    this.emitState()

    if (hasAiChunks) {
      void this.speakWithAi(plan, generation, index)
    } else {
      this.runSpeechPlan(plan, index, generation)
    }
  }

  private useAiEngine(): boolean {
    return (
      (this.settings.engine === 'sherpa' ||
        !this.speech.supported ||
        this.chineseOfflineActive()) &&
      !this.aiFallback
    )
  }

  /**
   * The single chunk a unit contributes to a continuous clip, or null when the
   * unit needs the per-sentence chain (mixed languages, system voice, or an
   * English run the lock screen skips).
   */
  private batchEntry(
    unit: SpeechUnit,
  ): { chunk: SpeechChunk; gapAfterMs: number } | null {
    if (!this.useAiEngine()) return null
    const segments = splitLanguageSegments(unit.speechText)
    const plan = this.prepareSpeechChunks(
      segments.length ? segments : [{ text: unit.speechText, lang: 'zh' }],
      true,
      this.chineseOfflineActive(),
    )
    if (plan.length !== 1) return null
    const chunk = plan[0]!
    if (chunk.engine !== 'ai' || this.shouldSkipChunk(chunk)) return null

    return {
      chunk,
      gapAfterMs: sentenceGapMs(unit.text, {
        paragraphEnd: unit.paragraphEnd,
        rate: this.settings.rate,
        grouped: this.settings.groupSentences,
        scale: PAUSE_PRESET_SCALES[this.settings.pausePreset],
      }),
    }
  }

  private batchCandidate(): boolean {
    if (!this.offlineAudioActive || this.aiFallback) return false
    if (!this.aiStatus.supported) return false
    const unit = this.currentUnit()
    return unit !== null && this.batchEntry(unit) !== null
  }

  private async startBatch(): Promise<void> {
    const start = this.unitPosition()
    if (start < 0) {
      this.speakUnits()
      return
    }

    const generation = ++this.playbackGeneration
    this.deferredPrefetch = null
    this.clearSentenceGap()
    this.clearChunkGap()
    this.resetActivePlan()
    this.batch = null
    this.clearInterruptResume()
    this.isLoading = true
    if (!this.pocketActive) {
      this.highlightCurrent({
        scroll: this.settings.autoScroll,
        behavior: 'smooth',
      })
    }
    this.speech.cancelActive()
    this.aiSpeech.prepareSpeech()
    this.scheduleProgressSave()
    this.emitState()

    const current = () =>
      generation === this.playbackGeneration && this.isPlaying && !this.destroyed

    try {
      const entries: Array<{
        position: number
        request: SherpaSynthesisOptions
        gapAfterMs: number
      }> = []
      let lang: 'zh' | 'en' | null = null
      for (
        let position = start;
        position < this.units.length && entries.length < BATCH_MAX_UNITS;
        position += 1
      ) {
        const entry = this.batchEntry(this.units[position]!)
        if (!entry) break
        if (lang && entry.chunk.lang !== lang) break
        lang = entry.chunk.lang
        entries.push({
          position,
          request: this.aiRequest(entry.chunk),
          gapAfterMs: entry.gapAfterMs,
        })
      }
      if (!entries.length || !lang) throw new Error('当前句子不适合连续播放。')

      this.aiSpeech.pinCacheKeys(entries.map((entry) => entry.request))
      this.cancelStalePreloads(entries[0]!.request, true)
      const waitStart = Date.now()
      const firstBuffer = this.aiSpeech.peekClip(entries[0]!.request)
      const firstCached = firstBuffer !== null
      const readySync = firstCached && this.aiRuntimeReadySync(lang)
      flightRecorder.record('batch:wait-start', {
        entries: entries.length,
        firstCached,
        syncHandoff: readySync,
        hidden: isDocumentHidden(),
        ...this.sinkState(),
        silentGapRisk:
          !readySync && this.sinkState().sinkState === 'idle',
      })

      const playbackRate =
        lang === 'zh'
          ? this.settings.rate
          : this.settings.rate * this.settings.englishRate

      if (readySync && firstBuffer) {
        // The next batch is fully synthesized and the voice runtime is ready:
        // build it and swap the media src synchronously inside the previous
        // clip's ended callback. Inserting keep-alive here used to swap src a
        // second time ~40ms later and left WebKit stuck on HAVE_METADATA.
        const clips: BatchClip[] = []
        const positions: number[] = []
        let mediaDurationSec = 0
        for (let index = 0; index < entries.length; index += 1) {
          const entry = entries[index]!
          const buffer =
            index === 0 ? firstBuffer : this.aiSpeech.peekClip(entry.request)
          if (!buffer) break
          const clipSec =
            buffer.duration +
            (entry.gapAfterMs / 1000) *
              (Number.isFinite(playbackRate) ? playbackRate : 1)
          if (
            clips.length > 0 &&
            mediaDurationSec + clipSec > BATCH_MAX_DURATION_SEC
          ) {
            break
          }
          clips.push({ buffer, gapAfterMs: entry.gapAfterMs })
          positions.push(entry.position)
          mediaDurationSec += clipSec
        }
        if (!clips.length) throw new Error('离线音色没有返回音频。')
        flightRecorder.record('batch:ready', {
          elapsedMs: Date.now() - waitStart,
          hidden: isDocumentHidden(),
          sync: true,
          ...this.sinkState(),
        })
        flightRecorder.record('batch:clips', {
          clips: clips.length,
          mediaDurationSec: Math.round(mediaDurationSec * 10) / 10,
          elapsedMs: Date.now() - waitStart,
          firstCached,
          sync: true,
          hidden: isDocumentHidden(),
          ...this.sinkState(),
        })
        const built = this.aiSpeech.buildBatch(
          clips,
          lang,
          entries[0]!.request.rate,
        )
        if (!current()) return
        flightRecorder.record('batch:handoff-direct', {
          clips: clips.length,
          hidden: isDocumentHidden(),
          ...this.sinkState(),
        })
        this.playBatch(built, positions, lang, generation)
        return
      }

      // Only a real wait (missing clip or uninitialized voice) needs the
      // silent keep-alive loop to hold the iOS audio session.
      this.aiSpeech.keepAlive()
      flightRecorder.record('batch:keepalive', {
        reason: firstCached ? 'voice-not-ready' : 'first-clip-cache-miss',
        hidden: isDocumentHidden(),
        ...this.sinkState(),
      })

      if (!this.aiRuntimeReadySync(lang)) {
        if (lang === 'zh') await this.ensureAiReady()
        else await this.ensureEnglishAiReady()
        if (!current()) {
          flightRecorder.record('batch:wait-abandoned', {
            elapsedMs: Date.now() - waitStart,
          })
          return
        }
      }
      flightRecorder.record('batch:ready', {
        elapsedMs: Date.now() - waitStart,
        hidden: isDocumentHidden(),
        ...this.sinkState(),
      })

      const clips: BatchClip[] = []
      const positions: number[] = []
      let mediaDurationSec = 0
      for (const entry of entries) {
        if (!current()) return
        // Only extend with clips that already exist: synthesizing more would
        // delay the sentence the listener is waiting for.
        if (clips.length > 0 && !this.aiSpeech.hasClip(entry.request)) break
        if (!this.aiSpeech.hasClip(entry.request)) this.aiSpeech.keepAlive()
        const buffer = await this.aiSpeech.requestClip(entry.request)
        if (!current()) return
        const clipSec =
          buffer.duration +
          (entry.gapAfterMs / 1000) * (Number.isFinite(playbackRate) ? playbackRate : 1)
        if (clips.length > 0 && mediaDurationSec + clipSec > BATCH_MAX_DURATION_SEC) {
          break
        }
        clips.push({ buffer, gapAfterMs: entry.gapAfterMs })
        positions.push(entry.position)
        mediaDurationSec += clipSec
      }
      if (!clips.length) throw new Error('离线音色没有返回音频。')
      flightRecorder.record('batch:clips', {
        clips: clips.length,
        mediaDurationSec: Math.round(mediaDurationSec * 10) / 10,
        elapsedMs: Date.now() - waitStart,
        firstCached,
        hidden: isDocumentHidden(),
        ...this.sinkState(),
      })

      // The previous batch has ended and the sink is idle here. Starting the
      // keep-alive loop before WAV packing keeps iOS's audio session alive
      // across the 100ms+ main-thread encode and the following src swap.
      this.aiSpeech.keepAlive()
      flightRecorder.record('batch:handoff-keepalive', {
        clips: clips.length,
        hidden: isDocumentHidden(),
        ...this.sinkState(),
      })

      const built = this.aiSpeech.buildBatch(
        clips,
        lang,
        entries[0]!.request.rate,
      )
      if (!current()) return
      this.playBatch(built, positions, lang, generation)
    } catch (error) {
      if (!current()) return
      if (this.autoStart) {
        this.blockAutoPlay()
        return
      }
      const failure = describeFailure(error)
      flightRecorder.record('batch:failed', {
        error: failure.name,
        message: failure.message,
        hidden: isDocumentHidden(),
      })
      // The per-sentence chain already knows how to report and fall back.
      this.speakUnits()
    }
  }

  /** True when the runtime for this language is loaded and needs no await. */
  private aiRuntimeReadySync(lang: 'zh' | 'en'): boolean {
    if (lang === 'zh') {
      return (
        this.aiSpeech.initialized &&
        this.aiLoadedVoiceId === this.settings.aiVoiceId
      )
    }
    return (
      this.aiSpeech.englishInitialized &&
      this.settings.englishAi &&
      this.aiLoadedEnglishVoiceId === this.ai.getEnglishVoice()?.id
    )
  }

  private playBatch(
    built: AudioBatch & { playbackRate: number },
    positions: number[],
    lang: 'zh' | 'en',
    generation: number,
  ): void {
    this.batch = { generation, positions, segments: built.segments, index: -1 }
    this.activeEngine = 'sherpa'
    this.lastActiveEngine = 'sherpa'
    this.activeLang = lang
    this.lastActiveLang = lang
    if (!this.restarting) this.interruptRestarts = 0
    this.restarting = false
    // The next batch is prefetched only after this one really advances:
    // starting a multi-second synthesis inside the src-swap window competes
    // with WebKit's background decode and start-up.
    this.deferredPrefetch = {
      from: positions[positions.length - 1]! + 1,
      lang,
      generation,
    }

    this.aiSpeech.playBatch(
      built.buffer,
      {
        onStart: () => {
          if (generation !== this.playbackGeneration || !this.isPlaying) return
          this.autoStart = false
          this.noteAiSpeed(lang)
          this.isLoading = false
          this.emitState()
        },
        onProgress: (seconds) => {
          this.syncBatchPosition(seconds, generation)
          if (seconds >= BATCH_PREFETCH_START_SEC) {
            this.flushDeferredPrefetch(generation)
          }
        },
        onEnd: () => this.finishBatch(positions, generation),
        onError: (message) => {
          if (generation !== this.playbackGeneration) return
          this.batch = null
          this.deferredPrefetch = null
          if (this.autoStart) {
            this.blockAutoPlay()
            return
          }
          this.fallbackFromAi(message)
        },
        onBlocked: () => {
          if (generation !== this.playbackGeneration) return
          this.deferredPrefetch = null
          if (this.autoStart) this.blockAutoPlay()
          else this.fallbackFromAi('离线音色启动失败')
        },
        onInterrupt: () => this.handlePlaybackInterrupt(generation),
      },
      built.playbackRate,
      this.autoStart,
    )

    this.emitState()
  }

  private flushDeferredPrefetch(generation: number): void {
    const pending = this.deferredPrefetch
    if (!pending || pending.generation !== generation) return
    if (this.playbackGeneration !== generation || !this.isPlaying) return
    this.deferredPrefetch = null
    this.prefetchBatchAfter(pending.from, pending.lang)
  }

  private syncBatchPosition(seconds: number, generation: number): void {
    const batch = this.batch
    if (!batch || batch.generation !== generation) return
    if (generation !== this.playbackGeneration) return

    const index = segmentIndexAt(batch.segments, seconds)
    if (index < 0 || index === batch.index) return
    batch.index = index
    // Reaching a new sentence proves the media channel still works, so the
    // restart budget is restored and a pending resume is no longer needed.
    this.interruptRestarts = 0
    this.clearInterruptResume()

    const unit = this.units[batch.positions[index]!]
    if (!unit) return
    this.sentenceIndex = unit.start
    this.sentenceEndIndex = unit.end
    if (!this.pocketActive) {
      this.highlightCurrent({
        scroll: this.settings.autoScroll,
        behavior: 'smooth',
      })
    }
    this.scheduleProgressSave()
    this.emitState()
  }

  private finishBatch(positions: number[], generation: number): void {
    if (generation !== this.playbackGeneration || !this.isPlaying) return
    const last = positions[positions.length - 1]
    const unit = last === undefined ? null : (this.units[last] ?? null)
    this.batch = null
    this.deferredPrefetch = null
    if (unit) {
      this.sentenceIndex = unit.start
      this.sentenceEndIndex = unit.end
    }
    this.interruptRestarts = 0
    this.clearInterruptResume()
    this.advanceToNextSentence()
  }

  private prefetchBatchAfter(from: number, lang: 'zh' | 'en'): void {
    const chunks: SherpaSynthesisOptions[] = []
    for (
      let position = from;
      position < this.units.length && chunks.length < BATCH_PREFETCH_UNITS;
      position += 1
    ) {
      const entry = this.batchEntry(this.units[position]!)
      if (!entry || entry.chunk.lang !== lang) break
      chunks.push(this.aiRequest(entry.chunk))
    }
    if (!chunks.length) return
    const hidden = isDocumentHidden()
    let cachedUnits = 0
    let cachedSeconds = 0
    for (const chunk of chunks) {
      const buffer = this.aiSpeech.peekClip(chunk)
      if (!buffer) continue
      cachedUnits += 1
      cachedSeconds += Number.isFinite(buffer.duration) ? buffer.duration : 0
    }
    if (hidden && cachedSeconds >= HIDDEN_PREFETCH_WATERMARK_SEC) {
      // Enough audio is already buffered for the locked-screen handoff; do not
      // keep the synthesis worker saturated in the background.
      flightRecorder.record('batch:prefetch-skip', {
        reason: 'hidden-watermark',
        cachedUnits,
        cachedSeconds: Math.round(cachedSeconds * 10) / 10,
        hidden: true,
      })
      return
    }
    const planned = hidden ? chunks.slice(0, BATCH_MAX_UNITS) : chunks
    this.aiSpeech.preload(planned)
  }

  private handlePlaybackInterrupt(generation: number): void {
    if (this.destroyed || !this.isPlaying) return
    if (generation !== this.playbackGeneration) return
    if (this.autoStart) {
      this.blockAutoPlay()
      return
    }
    // iOS can emit several pause events while a new src is still loading.
    // A synchronous resume per event burns MAX_INTERRUPTS inside milliseconds;
    // coalesce them and resume asynchronously with a short backoff instead.
    if (this.interruptResumeTimer !== null) {
      flightRecorder.record('reader:interrupt-coalesced', {
        hidden: isDocumentHidden(),
        ...this.sinkState(),
        restarts: this.interruptRestarts,
      })
      return
    }
    const attempt = this.interruptResumeAttempt
    const delayMs = INTERRUPT_RESUME_DELAYS_MS[
      Math.min(attempt, INTERRUPT_RESUME_DELAYS_MS.length - 1)
    ]!
    this.interruptResumeAttempt = attempt + 1
    flightRecorder.record('reader:interrupt', {
      scheduledMs: delayMs,
      attempt,
      hidden: isDocumentHidden(),
      ...this.sinkState(),
      restarts: this.interruptRestarts,
    })
    this.interruptResumeTimer = window.setTimeout(() => {
      this.interruptResumeTimer = null
      if (this.destroyed || !this.isPlaying) return
      if (generation !== this.playbackGeneration) return
      const resumed = this.aiSpeech.resume()
      if (resumed) {
        this.interruptResumeAttempt = 0
        return
      }
      this.restartAfterInterrupt(generation)
    }, delayMs)
  }

  private restartAfterInterrupt(generation: number): void {
    if (this.destroyed || !this.isPlaying) return
    if (generation !== this.playbackGeneration) return
    if (this.interruptRestarts >= MAX_INTERRUPT_RESTARTS) return
    this.interruptRestarts += 1
    flightRecorder.record('reader:restart', {
      restart: this.interruptRestarts,
      hidden: isDocumentHidden(),
      ...this.sinkState(),
    })
    this.restarting = true
    this.batch = null
    this.deferredPrefetch = null
    this.speakCurrent()
  }

  /**
   * The screen came back: iOS may have suspended the element without ending the
   * clip, and background timers cannot be trusted to have noticed.
   */
  private verifyPlayback(): void {
    if (this.destroyed || !this.isPlaying || !this.offlineAudioActive) return
    if (this.healthTimer !== null) window.clearTimeout(this.healthTimer)

    const generation = this.playbackGeneration
    const before = this.aiSpeech.position
    this.healthTimer = window.setTimeout(() => {
      this.healthTimer = null
      if (this.destroyed || !this.isPlaying) return
      if (generation !== this.playbackGeneration) return

      const after = this.aiSpeech.position
      if (
        after.state !== 'playing' &&
        after.state !== 'starting' &&
        after.state !== 'gap'
      ) {
        return
      }
      if (this.batch) this.syncBatchPosition(after.currentTime, generation)
      if (!after.paused && after.currentTime > before.currentTime) {
        this.interruptRestarts = 0
        return
      }
      if (this.aiSpeech.resume()) return
      this.restartAfterInterrupt(generation)
    }, HEALTH_CHECK_MS)
  }

  private buildSpeechPlan(
    segments: LanguageSegment[],
    useAi: boolean,
    chineseOnlyAi = false,
  ): SpeechChunk[] {
    const plan = this.prepareSpeechChunks(segments, useAi, chineseOnlyAi)

    const tail = this.upcomingAiChunks(useAi, PREFETCH_CHUNKS, chineseOnlyAi)
    for (let i = 0; i < plan.length; i += 1) {
      const chunk = plan[i]!
      if (chunk.engine !== 'ai') continue
      const upcoming = plan.slice(i + 1).filter((item) => item.engine === 'ai')
      chunk.nextChunks = [...upcoming, ...tail]
        .slice(0, PREFETCH_CHUNKS)
        .map(({ text, lang }) => ({ text, lang }))
    }

    return plan
  }

  private prepareSpeechChunks(
    segments: LanguageSegment[],
    useAi: boolean,
    chineseOnlyAi = false,
  ): SpeechChunk[] {
    // chineseOnlyAi means the offline engine was chosen solely by the Chinese
    // pronunciation switch: English runs must stay on the system voice.
    const englishAi =
      this.settings.englishAi &&
      !this.englishAiFallback &&
      this.englishPackReady() &&
      !chineseOnlyAi

    // mili-tts v0.3.x reads ZH, EN and ZH-EN code-switching in one pass, so
    // keep a sentence together instead of splitting it into 70 ms-separated
    // language chunks (which would also stamp sentence-final contours on every
    // embedded English word). Pure-English sentences keep the English slot so
    // englishRate/englishVolume still apply; mixed/Chinese ones use the
    // Chinese slot. When English offline is disabled (or this is the
    // Chinese-only pronunciation route) the normal split-based routing runs.
    const miliNativeMixed =
      useAi &&
      englishAi &&
      segments.length > 0 &&
      this.ai.getVoice(this.settings.aiVoiceId)?.engine === 'mili'
    if (miliNativeMixed) {
      const joined = segments.map((segment) => segment.text).join('')
      const lang: 'zh' | 'en' = segments.some((segment) => segment.lang === 'zh')
        ? 'zh'
        : 'en'
      const mixedText = lang === 'en' ? normalizeEnglishSpeech(joined) : joined
      if (!mixedText) return []
      return [
        {
          text: ensureSpeechEnd(mixedText, true, lang),
          lang,
          engine: 'ai',
          nextChunks: [],
        },
      ]
    }

    const plan: SpeechChunk[] = []

    for (const segment of segments) {
      const engine: ChunkEngine =
        useAi &&
        (segment.lang === 'zh' || englishAi || !this.speech.supported)
          ? 'ai'
          : 'system'
      let text = segment.text
      if (engine === 'ai') {
        if (segment.lang === 'zh') {
          // Matcha voices any space it receives as a separate "a"-like
          // syllable, so a Chinese run must not carry the gaps left by source
          // markup.
          text = text.replace(/\s+/g, '')
        } else {
          // Tone-marked pinyin is dropped by the normalizer; a pinyin-only
          // run leaves nothing to synthesize.
          text = normalizeEnglishSpeech(text)
          if (!text) continue
        }
      }
      plan.push({ ...segment, text, engine, nextChunks: [] })
    }

    for (let i = 0; i < plan.length; i += 1) {
      const chunk = plan[i]!
      if (chunk.engine !== 'ai') continue
      chunk.text = ensureSpeechEnd(chunk.text, i === plan.length - 1, chunk.lang)
    }
    return plan
  }

  private upcomingAiChunks(
    useAi: boolean,
    limit: number,
    chineseOnlyAi = false,
  ): LanguageSegment[] {
    const chunks: LanguageSegment[] = []
    if (limit <= 0) return chunks

    const position = this.units.findIndex(
      (unit) => unit.start === this.sentenceIndex,
    )
    const from = position >= 0 ? position + 1 : this.units.length

    for (
      let i = from;
      i < this.units.length && chunks.length < limit && i < from + 4;
      i += 1
    ) {
      const unit = this.units[i]!
      const segments = splitLanguageSegments(unit.speechText)
      const plan = this.prepareSpeechChunks(
        segments.length ? segments : [{ text: unit.speechText, lang: 'zh' }],
        useAi,
        chineseOnlyAi,
      )
      for (const chunk of plan) {
        if (chunk.engine !== 'ai') continue
        chunks.push({ text: chunk.text, lang: chunk.lang })
        if (chunks.length >= limit) break
      }
    }

    return chunks
  }

  private async speakWithAi(
    plan: SpeechChunk[],
    generation: number,
    startIndex: number,
  ): Promise<void> {
    const remaining = plan.slice(startIndex)
    const activeEngine = this.ai.getVoice(this.settings.aiVoiceId)?.engine
    // Hojo and mili share one loaded model between their Chinese and English
    // slots, so an upcoming language switch should initialize that slot before
    // playback starts instead of stalling at the boundary.
    const sharedModel = activeEngine === 'hojo' || activeEngine === 'mili'
    const needsChinese = remaining.some(
      (chunk) =>
        (chunk.engine === 'ai' && chunk.lang === 'zh') ||
        (sharedModel && chunk.nextChunks.some((next) => next.lang === 'zh')),
    )
    const needsEnglish = remaining.some(
      (chunk) => chunk.engine === 'ai' && chunk.lang === 'en',
    )
    const upcomingEnglish = remaining.some((chunk) =>
      chunk.nextChunks.some((next) => next.lang === 'en'),
    )

    try {
      if (needsChinese) await this.ensureAiReady()
      if (
        generation !== this.playbackGeneration ||
        !this.isPlaying ||
        this.destroyed
      ) {
        return
      }

      if (needsEnglish || (sharedModel && upcomingEnglish)) {
        try {
          await this.ensureEnglishAiReady()
        } catch (error) {
          if (
            generation !== this.playbackGeneration ||
            !this.isPlaying ||
            this.destroyed
          ) {
            return
          }
          if (this.speech.supported) {
            // The rest of the book can still play; only English needs the
            // system voice fallback.
            this.englishAiFallback = true
            this.options.onToast('英文离线音色不可用，已改用系统英文音色。')
            this.speakCurrent()
            return
          }
          throw error
        }
        if (
          generation !== this.playbackGeneration ||
          !this.isPlaying ||
          this.destroyed
        ) {
          return
        }
      }

      this.runSpeechPlan(plan, startIndex, generation)
    } catch (error) {
      if (
        generation !== this.playbackGeneration ||
        !this.isPlaying ||
        this.destroyed
      ) {
        return
      }
      this.fallbackFromAi(
        error instanceof Error && error.message
          ? error.message
          : '离线音色启动失败。',
      )
    }
  }

  private aiRequest(chunk: LanguageSegment): SherpaSynthesisOptions {
    return {
      text: chunk.text,
      lang: chunk.lang,
      rate: chunk.lang === 'en'
        ? this.settings.rate * this.settings.englishRate
        : this.settings.rate,
      volume: chunk.lang === 'en' ? this.settings.englishVolume : 1,
      silenceScale: this.settings.labSilenceScale,
      dialogueGapMs: this.settings.dialogueGapMs,
      // D1: pause preset scales the Worker join gaps; 1 at 'standard' keeps
      // the previous behaviour byte-for-byte.
      pauseScale: PAUSE_PRESET_SCALES[this.settings.pausePreset],
      frontendVersion:
        chunk.lang === 'en'
          ? undefined
          : this.settings.labNativeFrontend
            ? 'native'
            : 'matcha-g2p-v1',
    }
  }

  private runSpeechPlan(
    plan: SpeechChunk[],
    index: number,
    generation: number,
  ): void {
    if (generation !== this.playbackGeneration || !this.isPlaying || this.destroyed) {
      return
    }
    if (index >= plan.length) {
      this.handleSentenceEnd()
      return
    }

    const chunk = plan[index]!
    if (this.shouldSkipChunk(chunk)) {
      this.englishSkipped += 1
      this.runSpeechPlan(plan, index + 1, generation)
      return
    }

    // Switching between the offline model and the system voice (or between
    // Chinese and English) otherwise butts the two audio clips together.
    let previous: SpeechChunk | null = null
    for (let i = index - 1; i >= 0; i -= 1) {
      const candidate = plan[i]!
      if (this.shouldSkipChunk(candidate)) continue
      previous = candidate
      break
    }
    const needsTransition =
      previous !== null &&
      (previous.engine !== chunk.engine || previous.lang !== chunk.lang)

    const start = () => {
      if (
        generation !== this.playbackGeneration ||
        !this.isPlaying ||
        this.destroyed
      ) {
        return
      }
      // Visibility can change during the 70ms transition wait.
      if (this.shouldSkipChunk(chunk)) {
        this.englishSkipped += 1
        this.runSpeechPlan(plan, index + 1, generation)
        return
      }

      this.activePlan = plan
      this.activePlanIndex = index
      this.restartPlanIndex = index
      this.activePlanGeneration = generation
      this.activeChunk = chunk
      this.activeLang = chunk.lang
      this.lastActiveLang = chunk.lang

      const advance = () => this.runSpeechPlan(plan, index + 1, generation)
      const onStart = () => {
        if (generation !== this.playbackGeneration || !this.isPlaying) return
        this.autoStart = false
        if (chunk.engine === 'ai') this.noteAiSpeed(chunk.lang)
        this.isLoading = false
        this.emitState()
      }

      if (chunk.engine === 'ai') {
        this.aiSpeech.speak(
          {
            ...this.aiRequest(chunk),
            nextChunks: chunk.nextChunks.map((next) => this.aiRequest(next)),
            awaitStart: this.autoStart,
          },
          {
            onStart,
            onProgress: () => {
              if (generation !== this.playbackGeneration || !this.isPlaying) return
              if (this.leadStartAt === null) return
              flightRecorder.record('lead:first-audio', {
                latencyMs: Date.now() - this.leadStartAt,
                chars: this.leadChars,
                hidden: isDocumentHidden(),
              })
              this.leadStartAt = null
            },
            onEnd: () => {
              if (generation !== this.playbackGeneration || !this.isPlaying) return
              this.interruptRestarts = 0
              advance()
            },
            onError: (message) => {
              if (generation !== this.playbackGeneration) return
              if (this.autoStart) this.blockAutoPlay()
              else this.fallbackFromAi(message)
            },
            onBlocked: () => {
              if (generation !== this.playbackGeneration) return
              if (this.autoStart) this.blockAutoPlay()
              else this.fallbackFromAi('离线音色启动失败')
            },
            onInterrupt: () => this.handlePlaybackInterrupt(generation),
          },
        )
        return
      }

      if (
        chunk.lang === 'en' &&
        !this.englishVoiceNoticeShown &&
        this.speech.voiceCount > 0 &&
        !this.speech.hasEnglishVoice()
      ) {
        this.englishVoiceNoticeShown = true
        this.options.onToast(
          '未检测到可用的英文系统音色，英文部分可能无声或音色异常；请在系统设置中安装英文语音。',
        )
      }

      this.speech.speak(
        {
          text: chunk.text,
          rate:
            chunk.lang === 'en'
              ? this.settings.rate * this.settings.englishRate
              : this.settings.rate,
          voiceURI:
            chunk.lang === 'en'
              ? this.settings.englishVoiceURI
              : this.settings.voiceURI,
          lang: chunk.lang,
          volume:
            chunk.lang === 'en' ? this.settings.englishVolume : 1,
        },
        {
          onStart,
          onEnd: () => {
            if (generation !== this.playbackGeneration || !this.isPlaying) return
            this.interruptRestarts = 0
            advance()
          },
          onError: (message) => {
            if (generation !== this.playbackGeneration) return
            if (this.autoStart) this.blockAutoPlay()
            else this.stopForError(message)
          },
        },
      )
    }

    if (!needsTransition) {
      start()
      return
    }

    this.clearChunkGap()
    this.chunkGapTimer = window.setTimeout(() => {
      this.chunkGapTimer = null
      start()
    }, 70)
  }

  private stopForError(message: string): void {
    if (this.autoStart) {
      this.blockAutoPlay()
      return
    }
    this.clearSentenceGap()
    this.clearChunkGap()
    this.resetActivePlan()
    this.isPlaying = false
    this.isLoading = false
    this.disableWakeLock()
    void this.saveNow()
    this.options.onToast(message)
    this.emitState()
  }

  private maybeStartBookLexicon(): void {
    if (this.destroyed || !this.initialized) return
    this.bookLexicon.setEnabled(this.settings.autoBookPolyphones)
    if (!this.settings.autoBookPolyphones) return
    // Generate the overlay even while the system engine is selected: the
    // reader usually opens well before the first tap on AI playback, and this
    // keeps the first sentence from waiting on pronunciation analysis.
    const voice = this.ai.getVoice(this.settings.aiVoiceId)
    if (!voice || voice.modelType !== 'matcha') return
    const pack = this.aiStatus.packs.find((item) => item.id === voice.packId)
    if (!pack || pack.phase !== 'ready') return
    this.bookLexicon.start(this.settings.aiVoiceId, (signal) =>
      this.collectBookText(signal),
    )
  }

  /**
   * After the chapter is on screen, quietly initialise the offline voice so the
   * first tap on play does not pay the multi-second model load. Best effort:
   * failures stay silent and playback reports real errors later.
   */
  private schedulePrewarm(): void {
    if (
      this.destroyed ||
      !this.initialized ||
      this.prewarmStarted ||
      this.prewarmTimer !== null
    ) {
      return
    }
    if (!this.aiStatus.supported) return

    const voice = this.ai.getVoice(this.settings.aiVoiceId)
    const pack = voice
      ? this.aiStatus.packs.find((item) => item.id === voice.packId)
      : null
    const chineseReady = pack?.phase === 'ready'
    const englishReady = this.englishPackReady()
    if (!chineseReady && !englishReady) return
    if (!canPrewarmAi(readPrewarmEnvironment())) return

    this.prewarmStarted = true
    this.prewarmTimer = window.setTimeout(() => {
      this.prewarmTimer = null
      void this.prewarmAi()
    }, this.settings.engine === 'sherpa' && voice?.engine === 'hojo' ? 0 : PREWARM_DELAY_MS)
  }

  private async prewarmAi(): Promise<void> {
    if (this.destroyed || this.isPlaying) return

    const settings = this.settings
    const voice = this.ai.getVoice(settings.aiVoiceId)
    const unit = this.currentUnit()
    const chunks: LanguageSegment[] = []
    if (settings.engine === 'sherpa' && voice?.engine === 'hojo' && unit) {
      const segments = splitLanguageSegments(unit.speechText)
      const first = this.buildSpeechPlan(
        segments.length ? segments : [{ text: unit.speechText, lang: 'zh' }],
        true,
      ).find((chunk) => chunk.engine === 'ai')
      if (first) chunks.push(first, ...first.nextChunks)
    }
    const needChinese =
      !this.aiSpeech.initialized &&
      this.aiStatus.phase === 'ready' &&
      (!this.chapterMostlyEnglish() || chunks.some((chunk) => chunk.lang === 'zh'))
    const needEnglish =
      settings.englishAi &&
      !this.aiSpeech.englishInitialized &&
      this.englishPackReady() &&
      (this.chapterHasEnglish() || chunks.some((chunk) => chunk.lang === 'en'))

    if (!needChinese && !needEnglish && chunks.length === 0) return
    const generation = this.playbackGeneration
    const runtimeGeneration = this.aiRuntimeGeneration
    const englishGeneration = this.englishAiGeneration
    const current = () =>
      !this.destroyed && !this.isPlaying &&
      generation === this.playbackGeneration && settings === this.settings &&
      runtimeGeneration === this.aiRuntimeGeneration &&
      englishGeneration === this.englishAiGeneration

    try {
      if (voice?.modelType === 'matcha') await this.bookLexicon.waitForOverlay(8000)
      if (!current()) return
      if (needChinese) await this.ensureAiReady()
      if (!current()) return
      if (needEnglish) await this.ensureEnglishAiReady()
      if (!current()) return
      if (chunks.length) this.aiSpeech.preload(chunks.map((chunk) => this.aiRequest(chunk)))
    } catch {
      // Prewarming is best effort; a later play() retries with real feedback.
    }
  }

  private noteAiSpeed(lang: 'zh' | 'en'): void {
    if (this.slowAiNoticeShown) return
    const stats =
      lang === 'en' ? this.aiSpeech.englishStats : this.aiSpeech.stats
    if (
      !stats ||
      stats.lastSynthMs === null ||
      stats.lastRtf === null ||
      stats.lastSynthMs === this.lastRtfSynthMs
    ) {
      return
    }
    this.lastRtfSynthMs = stats.lastSynthMs

    if (stats.lastRtf > SLOW_RTF_THRESHOLD) this.slowRtfStreak += 1
    else this.slowRtfStreak = 0
    if (this.slowRtfStreak < SLOW_RTF_STREAK) return

    this.slowAiNoticeShown = true
    const hint = this.speech.supported
      ? '可切换到系统语音，或关闭「连读模式」缩短等待。'
      : '可关闭「连读模式」缩短等待。'
    this.options.onToast(`离线音色合成速度偏慢，播放可能出现停顿；${hint}`)
  }

  private collectBookText(signal: AbortSignal): Promise<BookTextData> {
    const session = this.session
    if (!session) return Promise.resolve({ chunks: [], rubyOverlays: [] })
    return session.collectBookData(signal)
  }

  private async ensureAiReady(): Promise<void> {
    if (!this.aiStatus.supported) {
      throw new Error('当前浏览器不支持离线 AI 音色。')
    }
    const targetVoice = this.settings.aiVoiceId
    const generation = this.aiRuntimeGeneration
    const current = () =>
      !this.destroyed && generation === this.aiRuntimeGeneration &&
      targetVoice === this.settings.aiVoiceId
    if (this.aiSpeech.initialized && this.aiLoadedVoiceId === targetVoice) return

    if (this.aiInitPromise) {
      try {
        await this.aiInitPromise
      } catch {
        // Retry below with the currently selected voice.
      }
      if (!current()) return
      if (this.aiSpeech.initialized && this.aiLoadedVoiceId === targetVoice) return
    }

    const task = (async () => {
      const overlay = this.settings.autoBookPolyphones &&
        this.ai.getVoice(targetVoice)?.modelType === 'matcha'
        ? await this.bookLexicon.waitForOverlay(5000)
        : ''
      if (!current()) return
      const pack = await this.ai.loadPack(targetVoice, overlay || undefined)
      if (!current()) return
      if (this.settings.labNoiseScale !== null) {
        pack.model = {
          ...pack.model,
          config: {
            ...pack.model.config,
            noiseScale: this.settings.labNoiseScale,
          },
        }
      }
      await this.aiSpeech.init(pack)
      if (!current()) return
      this.aiLoadedPackId = pack.packId
      this.aiLoadedVoiceId = pack.voiceId
      this.aiLoadedOverlay = overlay
    })()
    this.aiInitPromise = task
    try {
      await task
    } finally {
      if (this.aiInitPromise === task) this.aiInitPromise = null
    }
  }

  private async ensureEnglishAiReady(): Promise<void> {
    if (!this.aiStatus.supported) {
      throw new Error('当前浏览器不支持离线 AI 音色。')
    }
    if (!this.settings.englishAi) {
      throw new Error('英文离线音色未启用。')
    }
    const voice = this.ai.getEnglishVoice()
    if (!voice) {
      throw new Error('尚未下载英文离线音色包。')
    }
    const generation = this.englishAiGeneration
    const current = () =>
      !this.destroyed && generation === this.englishAiGeneration &&
      voice.id === this.ai.getEnglishVoice()?.id
    if (
      this.aiSpeech.englishInitialized &&
      this.aiLoadedEnglishVoiceId === voice.id
    ) return

    if (this.englishAiInitPromise) {
      try {
        await this.englishAiInitPromise
      } catch {
        // Retry below with the currently selected voice.
      }
      if (!current()) return
      if (
        this.aiSpeech.englishInitialized &&
        this.aiLoadedEnglishVoiceId === voice.id
      ) return
    }

    const task = (async () => {
      const pack = await this.ai.loadPack(voice.id)
      if (!current()) return
      if (this.settings.labNoiseScale !== null) {
        pack.model = {
          ...pack.model,
          config: {
            ...pack.model.config,
            noiseScale: this.settings.labNoiseScale,
          },
        }
      }
      await this.aiSpeech.initEnglish(pack)
      if (!current()) return
      this.aiLoadedEnglishPackId = pack.packId
      this.aiLoadedEnglishVoiceId = pack.voiceId
    })()
    this.englishAiInitPromise = task
    try {
      await task
    } finally {
      if (this.englishAiInitPromise === task) this.englishAiInitPromise = null
    }
  }

  private englishPackReady(): boolean {
    const voice = this.ai.getEnglishVoice()
    if (!voice) return false
    const pack =
      this.aiStatus.packs.find((item) => item.id === voice.packId) ??
      (this.aiStatus.englishPack?.id === voice.packId
        ? this.aiStatus.englishPack
        : null)
    return Boolean(pack && pack.phase === 'ready' && pack.voices.length > 0)
  }

  /**
   * A pure-English chapter only needs the English runtime; loading the Chinese
   * model as well would waste time and memory.
   */
  private aiPackReadyForChapter(): boolean {
    if (this.aiStatus.phase === 'ready') return true
    return (
      this.settings.englishAi &&
      this.englishPackReady() &&
      this.chapterMostlyEnglish()
    )
  }

  private countChapterLetters(): { han: number; latin: number } {
    let han = 0
    let latin = 0
    for (const unit of this.units.slice(0, 200)) {
      han += countMatches(unit.speechText, HAN_LETTER)
      latin += countMatches(unit.speechText, LATIN_LETTER)
    }
    return { han, latin }
  }

  private chapterMostlyEnglish(): boolean {
    const { han, latin } = this.countChapterLetters()
    return latin >= 200 && latin > han * 2
  }

  private chapterHasEnglish(): boolean {
    return this.countChapterLetters().latin >= 200
  }

  /**
   * The first overlay run can outlast the wait in ensureAiReady. Rather than
   * reload the engine mid-sentence, pick the overlay up on the next play:
   * releasing here is silent because play() has not started audio yet.
   */
  private refreshAiOverlayIfNeeded(): void {
    if (this.ai.getVoice(this.settings.aiVoiceId)?.modelType !== 'matcha') return
    if (!this.aiSpeech.initialized) return
    const overlay = this.bookLexicon.getOverlay()
    if (!overlay || overlay === this.aiLoadedOverlay) return
    this.releaseAiRuntime()
  }

  private releaseEnglishAi(): void {
    this.englishAiGeneration += 1
    this.englishAiInitPromise = null
    this.aiSpeech.releaseEnglish()
    this.aiLoadedEnglishPackId = null
    this.aiLoadedEnglishVoiceId = null
  }

  private releaseAiRuntime(): void {
    this.aiRuntimeGeneration += 1
    this.englishAiGeneration += 1
    this.aiInitPromise = null
    this.englishAiInitPromise = null
    this.aiSpeech.release()
    this.aiLoadedPackId = null
    this.aiLoadedVoiceId = null
    this.aiLoadedOverlay = ''
    this.aiLoadedEnglishPackId = null
    this.aiLoadedEnglishVoiceId = null
    this.englishAiFallback = false
  }

  private blockAutoPlay(): void {
    if (this.destroyed) return
    this.autoStart = false
    this.isPlaying = false
    this.playbackGeneration += 1
    this.deferredPrefetch = null
    this.clearSentenceGap()
    this.clearChunkGap()
    this.resetActivePlan()
    this.batch = null
    this.clearTransientUnits()
    this.leadStartPending = false
    this.interruptRestarts = 0
    this.restarting = false
    this.clearHealthTimer()
    this.clearInterruptResume()
    this.speech.cancel()
    this.aiSpeech.cancel('autostart-blocked')
    this.lastActiveEngine = this.activeEngine ?? this.lastActiveEngine
    this.lastActiveLang = this.activeLang ?? this.lastActiveLang
    this.activeEngine = null
    this.activeLang = null
    this.isLoading = false
    this.disableWakeLock()
    flightRecorder.record('reader:autostart-blocked', {
      sentence: this.sentenceIndex,
      ...this.sinkState(),
    })
    this.options.onAutoPlayBlocked?.()
    this.emitState()
  }

  private fallbackFromAi(reason: string): void {
    if (this.destroyed) return
    if (this.autoStart) {
      this.blockAutoPlay()
      return
    }
    flightRecorder.record('reader:ai-fallback', {
      reason,
      hidden: isDocumentHidden(),
      ...this.sinkState(),
      engine: this.activeEngine,
      lang: this.activeLang,
    })
    this.aiFallback = true
    this.releaseAiRuntime()
    const notice = /[。！？!?]$/.test(reason) ? reason : `${reason}。`

    if (!this.speech.supported) {
      this.isPlaying = false
      this.isLoading = false
      this.lastActiveEngine = this.activeEngine ?? this.lastActiveEngine
      this.lastActiveLang = this.activeLang ?? this.lastActiveLang
      this.activeEngine = null
      this.activeLang = null
      this.disableWakeLock()
      void this.saveNow()
      this.options.onToast(`${notice}当前浏览器也不支持系统语音。`)
      this.emitState()
      return
    }

    this.options.onToast(`${notice}已切换为系统语音。`)
    this.speakCurrent()
  }

  private handleSentenceEnd(): void {
    if (!this.isPlaying || this.destroyed) return
    if (this.sentenceGapTimer !== null || this.sentenceGapActive) return

    this.resetActivePlan()
    const unit = this.playbackUnit()
    const gap = unit
      ? sentenceGapMs(unit.text, {
          paragraphEnd: unit.paragraphEnd,
          rate: this.settings.rate,
          grouped: this.settings.groupSentences,
          scale: PAUSE_PRESET_SCALES[this.settings.pausePreset],
        })
      : 0
    if (gap <= 0) {
      this.advanceToNextSentence()
      return
    }

    const generation = this.playbackGeneration
    const useSink =
      this.offlineAudioActive &&
      this.aiSpeech.playGap(gap, () => {
        if (!this.isPlaying || generation !== this.playbackGeneration) return
        this.sentenceGapActive = false
        this.advanceToNextSentence()
      })
    if (useSink) {
      this.sentenceGapActive = true
      return
    }

    this.sentenceGapTimer = window.setTimeout(() => {
      this.sentenceGapTimer = null
      this.advanceToNextSentence()
    }, gap)
  }

  private advanceToNextSentence(): void {
    if (!this.isPlaying || this.destroyed) return
    if (this.transientUnits.length > 0) {
      this.transientUnits.shift()
      const transient = this.transientUnits[0]
      if (transient) {
        this.sentenceIndex = transient.start
        this.sentenceEndIndex = transient.end
        this.speakCurrent()
        return
      }
    }
    const next = this.nextUnit()
    if (next) {
      this.sentenceIndex = next.start
      this.sentenceEndIndex = next.end
      this.speakCurrent()
      return
    }
    void this.advanceAfterSentenceEnd()
  }

  private clearSentenceGap(): void {
    if (this.sentenceGapTimer !== null) {
      window.clearTimeout(this.sentenceGapTimer)
      this.sentenceGapTimer = null
    }
    if (this.sentenceGapActive) {
      this.sentenceGapActive = false
      this.aiSpeech.stopGap()
    }
  }

  private clearChunkGap(): void {
    if (this.chunkGapTimer !== null) {
      window.clearTimeout(this.chunkGapTimer)
      this.chunkGapTimer = null
    }
  }

  private clearHealthTimer(): void {
    if (this.healthTimer !== null) {
      window.clearTimeout(this.healthTimer)
      this.healthTimer = null
    }
  }

  private clearInterruptResume(): void {
    if (this.interruptResumeTimer !== null) {
      window.clearTimeout(this.interruptResumeTimer)
      this.interruptResumeTimer = null
    }
    this.interruptResumeAttempt = 0
  }

  /**
   * Lock-screen next/previous inside a continuous clip: moving the media
   * position needs no src swap, which is the part iOS refuses in the
   * background.
   */
  private seekInsideBatch(sentence: number): boolean {
    const batch = this.batch
    if (!batch || batch.generation !== this.playbackGeneration) return false
    const index = batch.positions.findIndex(
      (position) => this.units[position]?.start === sentence,
    )
    if (index < 0) return false
    const startSec = batch.segments[index]?.startSec
    if (startSec === undefined) return false
    if (!this.aiSpeech.seek(startSec)) return false
    this.syncBatchPosition(startSec, batch.generation)
    return true
  }

  /** The engine the listener explicitly selected; drives the lock-screen skip. */
  private get aiModeActive(): boolean {
    return (
      (this.settings.engine === 'sherpa' || !this.speech.supported) &&
      !this.aiFallback
    )
  }

  /**
   * True whenever offline audio is on the playback chain. Sentence gaps and the
   * media session must use the audio sink (not a throttle-able timer) when
   * Chinese runs are synthesised offline, even under the system engine.
   */
  private get offlineAudioActive(): boolean {
    return this.aiModeActive || this.chineseOfflineActive()
  }

  private resetActivePlan(): void {
    this.activePlan = null
    this.activePlanIndex = 0
    this.activePlanGeneration = 0
    this.activeChunk = null
  }

  private shouldSkipChunk(chunk: SpeechChunk): boolean {
    return shouldSkipEnglishChunk(chunk, {
      enabled: this.settings.skipEnglishWhenLocked,
      aiMode: this.aiModeActive,
      hidden: document.visibilityState === 'hidden',
      ios: this.iosDevice,
    })
  }

  /**
   * Locks the screen while an English chunk is playing through the system
   * voice: iOS suspends it, so move on to the next chunk instead of waiting
   * for a watchdog.
   */
  private skipActiveEnglish(): void {
    if (!this.isPlaying || this.destroyed) return
    const plan = this.activePlan
    const chunk = this.activeChunk
    if (!plan || !chunk) return
    if (!this.shouldSkipChunk(chunk)) return
    if (!this.speech.speaking) return
    const generation = this.activePlanGeneration
    if (generation !== this.playbackGeneration) return

    this.speech.cancel()
    this.englishSkipped += 1
    this.runSpeechPlan(plan, this.activePlanIndex + 1, generation)
  }

  private showEnglishSkipNotice(): void {
    if (this.englishSkipped === 0 || this.englishSkipNoticed) return
    this.englishSkipNoticed = true
    this.options.onToast(
      `锁屏期间跳过了 ${this.englishSkipped} 段英文；可在阅读设置中关闭「锁屏跳过英文」。`,
    )
  }

  private async advanceAfterSentenceEnd(): Promise<void> {
    if (this.chapterIndex < this.chapters.length - 1) {
      await this.loadChapter(this.chapterIndex + 1, { target: 0, autoplay: true })
      return
    }
    this.finishBook('已经读完最后一章。')
  }

  private finishBook(message?: string): void {
    this.clearSentenceGap()
    this.clearChunkGap()
    this.clearTransientUnits()
    this.leadStartPending = false
    this.resetActivePlan()
    this.isPlaying = false
    this.isLoading = false
    this.chapterLoading = false
    this.lastActiveEngine = this.activeEngine ?? this.lastActiveEngine
    this.lastActiveLang = this.activeLang ?? this.lastActiveLang
    this.activeEngine = null
    this.activeLang = null
    this.playbackGeneration += 1
    this.deferredPrefetch = null
    this.speech.cancel()
    this.aiSpeech.cancel('finish-book')
    this.disableWakeLock()
    void this.saveNow()
    if (message) this.options.onToast(message)
    this.emitState()
  }

  private readonly handleContentReady = (result: ChapterRender): void => {
    if (!this.initialized || this.displayInFlight || this.destroyed) return
    if (result.chapter.index !== this.chapterIndex) return

    this.highlighter = result.highlighter
    this.sentenceCount = result.highlighter.sentences.length
    this.rebuildUnits()
    if (this.sentenceCount > 0) {
      this.setPositionFromSentence(
        clamp(this.sentenceIndex, 0, this.sentenceCount - 1),
      )
    }

    if (!this.pocketActive && this.sentenceCount > 0) {
      this.highlightCurrent({ scroll: false })
    }
    this.emitState()
  }

  private readonly handleReflow = (): void => {
    if (this.destroyed || !this.initialized || this.pocketActive) return
    if (this.sentenceCount === 0) return
    this.highlightCurrent({
      scroll: this.settings.autoScroll,
      behavior: 'smooth',
    })
  }

  private openExternal(url: string): void {
    if (this.options.onExternalLink) {
      this.options.onExternalLink(url)
      return
    }
    window.open(url, '_blank', 'noopener,noreferrer')
  }

  private enableWakeLock(): void {
    if (!this.wakeLock.supported && !this.wakeLockNoticeShown) {
      this.wakeLockNoticeShown = true
      this.options.onToast('当前浏览器不支持屏幕常亮，建议调高自动锁屏时间。')
    }
    void this.wakeLock.setEnabled(true)
  }

  private disableWakeLock(): void {
    void this.wakeLock.setEnabled(false)
  }

  private scheduleProgressSave(): void {
    if (this.saveTimer !== null) return
    this.saveTimer = window.setTimeout(() => {
      this.saveTimer = null
      this.persistProgress()
    }, 1200)
  }

  private persistProgress(): void {
    if (!this.initialized || this.chapterIndex < 0) return

    const totalChapters = Math.max(this.chapters.length, 1)
    const sentencePart =
      this.sentenceCount > 0
        ? Math.min(1, (this.sentenceEndIndex + 1) / this.sentenceCount)
        : 0
    const progress: StoredProgress = {
      bookId: this.options.book.id,
      chapterIndex: this.chapterIndex,
      chapterLabel: this.chapterLabel,
      sentenceIndex: this.sentenceIndex,
      sentenceCount: this.sentenceCount,
      percent: Math.min(1, (this.chapterIndex + sentencePart) / totalChapters),
      updatedAt: Date.now(),
    }

    this.progressWriteChain = this.progressWriteChain
      .catch(() => undefined)
      .then(() => saveProgress(progress))
      .catch(() => {
        if (this.progressErrorShown) return
        this.progressErrorShown = true
        this.options.onToast('阅读进度保存失败，请检查浏览器的存储空间。')
      })
  }

  private emitState(): void {
    if (this.destroyed) return
    this.sampleSpeechRate()
    this.options.onState({
      isPlaying: this.isPlaying,
      isLoading: this.isLoading,
      sentenceIndex: this.sentenceIndex,
      sentenceEndIndex: this.sentenceEndIndex,
      sentenceCount: this.sentenceCount,
      remainingMs: this.estimateRemaining(),
      chapterIndex: this.chapterIndex,
      chapterLabel: this.chapterLabel,
      chapterCount: this.chapters.length,
      canSpeak: this.canSpeak,
      activeEngine: this.activeEngine,
      activeLang: this.activeLang,
    })
    this.mediaSession.update(this.chapterLabel, this.isPlaying)
  }

  private sampleSpeechRate(): void {
    this.sampleSpeechRateSlot(this.aiSpeech.stats, 'zh')
    this.sampleSpeechRateSlot(this.aiSpeech.englishStats, 'en')
  }

  private sampleSpeechRateSlot(
    stats: SherpaStats | null,
    lang: 'zh' | 'en',
  ): void {
    if (!stats?.lastAudioMs) return
    const last =
      lang === 'zh' ? this.lastSampledAudioMs : this.lastSampledEnAudioMs
    if (stats.lastAudioMs === last) return
    if (lang === 'zh') this.lastSampledAudioMs = stats.lastAudioMs
    else this.lastSampledEnAudioMs = stats.lastAudioMs

    const sample = stats.lastAudioMsPerChar
    if (!sample || !Number.isFinite(sample)) return
    if (lang === 'zh') {
      this.measuredZhMsPerChar =
        this.measuredZhMsPerChar === null
          ? sample
          : this.measuredZhMsPerChar * 0.7 + sample * 0.3
    } else {
      this.measuredEnMsPerChar =
        this.measuredEnMsPerChar === null
          ? sample
          : this.measuredEnMsPerChar * 0.7 + sample * 0.3
    }
  }

  private estimateRemaining(): number | null {
    if (!this.units.length) return null
    const position = this.unitPosition()
    if (position < 0) return null
    return estimateRemainingMs(this.units, position, {
      rate: this.settings.rate,
      englishRate: this.settings.englishRate,
      zhMsPerChar: this.measuredZhMsPerChar,
      enMsPerChar: this.measuredEnMsPerChar,
      grouped: this.settings.groupSentences,
      pauseScale: PAUSE_PRESET_SCALES[this.settings.pausePreset],
    })
  }
}
