import type { AiEngine, AiPackLang, AiRuntimeConfig } from './AiModel'
import {
  MediaAudioSink,
  HIDDEN_START_PROBE_MS,
  START_PROBE_MS,
  type MediaSinkDiagnostics,
  type MediaSinkPosition,
} from './MediaAudioSink'
import {
  buildAudioBatch,
  type AudioBatch,
  type BatchClip,
} from './AudioBatch'
import {
  overlayProtectedWords,
  preparePronunciationText,
} from './pronunciationGuard'
import {
  describeFailure,
  flightRecorder,
  isDocumentHidden,
} from '@/core/system/FlightRecorder'
import { WORKER_GAP_MS } from '@/core/text/pauseBudget'
import type { RealLoadResult, RealLoadStep } from '@/core/system/LockScreenProbe'

export type MatchaFrontendVersion = 'matcha-g2p-v1' | 'native'

export interface SherpaSynthesisOptions {
  text: string
  rate: number
  lang?: AiPackLang
  volume?: number
  silenceScale?: number
  /** Chinese Matcha defaults to G2P; native is an explicit comparison mode. */
  frontendVersion?: MatchaFrontendVersion
  /** Complete token sequence for controlled acoustic experiments. */
  tokens?: readonly string[]
  /** Dialogue/strong-terminal pause inserted between independent Matcha requests. */
  dialogueGapMs?: number
  /** D1: pause preset scale applied to Worker join gaps (1 = unchanged). */
  pauseScale?: number
}

export interface SherpaSpeakOptions extends SherpaSynthesisOptions {
  nextChunks?: SherpaSynthesisOptions[]
  /** Automatic start must wait for a real onStart and quiet-block on refusal. */
  awaitStart?: boolean
}

export interface SherpaSpeakHandlers {
  onStart?: () => void
  onEnd?: () => void
  onError?: (message: string) => void
  /** Media position of the active clip, in seconds. */
  onProgress?: (seconds: number) => void
  /** iOS suspended or paused the element without ending the clip. */
  onInterrupt?: () => void
  /** Automatic playback was refused before any real start. */
  onBlocked?: () => void
}

export interface SherpaReadyInfo {
  sampleRate: number
  numSpeakers: number
  initMs: number
  warmupMs: number
  heapBytes: number
}

export interface SherpaStats extends SherpaReadyInfo {
  lang: AiPackLang
  noiseScale: number | null
  synthCount: number
  lastSynthMs: number | null
  averageSynthMs: number | null
  lastAudioMs: number | null
  /** Audio milliseconds per spoken character at 1× speed. */
  lastAudioMsPerChar: number | null
  lastRtf: number | null
  lastFrontend: string | null
  lastTokenCount: number | null
  cacheHits: number
  cacheMisses: number
  pending: number
  cancelled: number
}

interface WorkerReadyMessage extends SherpaReadyInfo {
  type: 'ready'
  lang?: AiPackLang
  initId?: number
  speakerId: number
}

interface WorkerDegradation {
  kind: 'invalid-lexicon-row' | 'uncovered-char' | string
  value: string
}

interface WorkerResultMessage {
  type: 'result'
  lang?: AiPackLang
  epoch: number
  jobId: string
  samples: ArrayBuffer
  sampleRate: number
  synthMs: number
  frontend?: string
  tokenCount?: number
  /** D2: number of independently synthesised utterance parts. */
  parts?: number
  /** A2: sentence-level degradations (skipped bad row / unknown character). */
  degraded?: WorkerDegradation[]
}

interface WorkerErrorMessage {
  type: 'error'
  lang?: AiPackLang
  initId?: number
  epoch?: number
  jobId?: string
  code: string
  message: string
  stack?: string | null
}

interface WorkerDisposedMessage {
  type: 'disposed'
  lang?: AiPackLang
}

interface WorkerProgressMessage {
  type: 'progress'
  jobId: string
  count: number
}

interface WorkerProbeMessage {
  type: 'probe-result'
  lang?: AiPackLang
  releasedModelBytes: number
  heapBytes: number
  memfsFiles: number
  memfsBytes: number
}

interface WorkerOverlayUpdatedMessage {
  type: 'overlay-updated'
  lang?: AiPackLang
  epoch?: number
  ok: boolean
  nativeStale?: boolean
}

type WorkerMessage =
  | WorkerReadyMessage
  | WorkerResultMessage
  | WorkerErrorMessage
  | WorkerDisposedMessage
  | WorkerProgressMessage
  | WorkerProbeMessage
  | WorkerOverlayUpdatedMessage

interface PendingSynth {
  key: string
  lang: AiPackLang
  engine: AiEngine
  chars: number
  rate: number
  /** Wall clock when the job was posted to the worker. */
  startedAt: number
  promise: Promise<AudioBuffer>
  resolve: (buffer: AudioBuffer) => void
  reject: (error: Error) => void
  timer: number
  idle: boolean
}

interface SynthesisRequest {
  key: string
  text: string
  lang: AiPackLang
  engine: AiEngine
  speed: number
  speakerId: number
  silenceScale: number
  volume: number
  frontendVersion?: MatchaFrontendVersion
  tokens?: readonly string[]
  dialogueGapMs: number
  pauseScale: number
}

interface PrefetchPlan {
  generation: number
  chunks: SherpaSynthesisOptions[]
  watched: Set<string>
  idle?: boolean
}

interface ProbeClipOutcome {
  startLatencyMs: number | null
  endWall: number | null
  failed: boolean
  reason: string | null
}

interface SynthStats {
  synthCount: number
  totalSynthMs: number
  lastSynthMs: number | null
  lastAudioMs: number | null
  lastAudioMsPerChar: number | null
  lastRtf: number | null
  lastFrontend: string | null
  lastTokenCount: number | null
  cacheHits: number
  cacheMisses: number
  cancelledCount: number
}

interface RuntimeSlot {
  engine: AiEngine | null
  readyInfo: SherpaReadyInfo | null
  initPromise: Promise<SherpaReadyInfo> | null
  initId: number | null
  initReject: ((error: Error) => void) | null
  initFinish: ((info: SherpaReadyInfo) => void) | null
  signature: string
  /** E1: the overlay fingerprint embedded in `signature`, for hot-swap sync. */
  signatureOverlayFingerprint: string
  speakerId: number
  noiseScale: number | null
  /** Static protected words plus the multi-character rows of the runtime overlay. */
  protectedWords: readonly string[] | null
  cache: Map<string, AudioBuffer>
  cacheAudioBytes: number
  cacheWavBytes: number
  stats: SynthStats
}

// E3: byte limits are the primary LRU constraint; the count cap is a loose
// backstop so a few short clips plus a pinned lookback are not dropped early.
const CACHE_LIMIT = 16
const AUDIO_CACHE_BYTE_LIMIT = 16 * 1024 * 1024
const WAV_CACHE_BYTE_LIMIT = 8 * 1024 * 1024
const MAX_PENDING = 3
/** Hidden pages run at most one lookahead synthesis so decoding is not starved. */
const HIDDEN_PREFETCH_PENDING = 1
// D1: dialogue join gap constants live in pauseBudget.ts (single source).
const DEFAULT_DIALOGUE_GAP_MS = WORKER_GAP_MS.dialogueDefault
const MIN_DIALOGUE_GAP_MS = WORKER_GAP_MS.dialogueMin
const MAX_DIALOGUE_GAP_MS = WORKER_GAP_MS.dialogueMax
const INIT_TIMEOUT_MS = 120_000
const HOJO_INIT_TIMEOUT_MS = 180_000
const SYNTH_TIMEOUT_MS = 25_000
const HOJO_SYNTH_TIMEOUT_MS = 120_000
const LANGS: readonly AiPackLang[] = ['zh', 'en']

function emptyStats(): SynthStats {
  return {
    synthCount: 0,
    totalSynthMs: 0,
    lastSynthMs: null,
    lastAudioMs: null,
    lastAudioMsPerChar: null,
    lastRtf: null,
    lastFrontend: null,
    lastTokenCount: null,
    cacheHits: 0,
    cacheMisses: 0,
    cancelledCount: 0,
  }
}

function createSlot(): RuntimeSlot {
  return {
    engine: null,
    readyInfo: null,
    initPromise: null,
    initId: null,
    initReject: null,
    initFinish: null,
    signature: '',
    signatureOverlayFingerprint: '',
    speakerId: 0,
    noiseScale: null,
    protectedWords: null,
    cache: new Map(),
    cacheAudioBytes: 0,
    cacheWavBytes: 0,
    stats: emptyStats(),
  }
}

function normalizeLang(lang: AiPackLang | undefined): AiPackLang {
  return lang === 'en' ? 'en' : 'zh'
}

function normalizeTokens(tokens: readonly string[] | undefined): string[] | undefined {
  if (tokens === undefined) return undefined
  if (!Array.isArray(tokens) || tokens.length === 0 || tokens.length > 8192) {
    throw new Error('音素序列为空或长度无效。')
  }
  if (tokens.some((token) => typeof token !== 'string' || !token || token.length > 128)) {
    throw new Error('音素序列包含无效token。')
  }
  return [...tokens]
}

function synthesisKey(
  engine: AiEngine,
  lang: AiPackLang,
  text: string,
  rate: number,
  speakerId: number,
  silenceScale: number,
  volume: number,
  frontendVersion?: MatchaFrontendVersion,
  tokens?: readonly string[],
  dialogueGapMs = 60,
  pauseScale = 1,
): string {
  const frontend = tokens
    ? `tokens:${JSON.stringify(tokens)}`
    : frontendVersion ??
      (engine === 'sherpa' && lang === 'zh'
        ? 'matcha-g2p-v1'
        : engine === 'mili'
          ? 'mili-v4'
          : engine === 'lvdou'
            ? 'lvdou-g2p'
            : 'native')
  return `${engine}|${lang}|${speakerId}|${rate.toFixed(2)}|${silenceScale.toFixed(
    2,
  )}|${volume.toFixed(2)}|${frontend}|${dialogueGapMs}|${pauseScale.toFixed(2)}|${text}`
}

/** Hojo generates at 1×; the media element applies the reading rate. */
function synthesisRate(engine: AiEngine, rate: number): number {
  return engine === 'hojo' ? 1 : rate
}

function countSpeakableChars(text: string): number {
  return text.match(/[\p{L}\p{N}]/gu)?.length ?? 0
}

export function estimateAudioBytes(buffer: AudioBuffer): number {
  return Math.max(0, buffer.length) * 4
}

export function estimateWavBytes(buffer: AudioBuffer): number {
  return Math.max(0, buffer.length) * 2 + 44
}

function overlayFingerprint(overlay?: string): string {
  const text = overlay ?? ''
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

function noiseScaleOf(pack: AiRuntimeConfig): number | null {
  const value = pack.model.config.noiseScale
  return typeof value === 'number' ? value : null
}

function workerUrl(engine: AiEngine): string {
  const base = new URL(import.meta.env.BASE_URL, document.baseURI)
  if (engine === 'mili') return new URL('workers/mili-tts.worker.js', base).href
  if (engine === 'lvdou') return new URL('workers/lvdou-tts.worker.js', base).href
  return new URL(
    engine === 'hojo' ? 'workers/hojo-tts.worker.js' : 'workers/sherpa-tts.worker.js',
    base,
  ).href
}

export class SherpaDriver {
  /** A2: optional hook for sentence-level degradations (toast in the reader). */
  onDegrade: ((kind: string, value: string) => void) | null = null
  /** E1: resolver for the in-flight set-overlay request, keyed by lang. */
  private overlayResolvers = new Map<AiPackLang, (msg: WorkerOverlayUpdatedMessage) => void>()
  private worker: Worker | null = null
  private workerKind: AiEngine | null = null
  private context: AudioContext | null = null
  private master: GainNode | null = null
  private source: AudioBufferSourceNode | null = null
  private generation = 0
  private activeLang: AiPackLang | null = null
  private prefetchPlan: PrefetchPlan | null = null
  private initSequence = 0
  private jobSequence = 0
  private readonly pending = new Map<string, PendingSynth>()
  private readonly sink = new MediaAudioSink()
  private readonly activeCacheKeys = new Set<string>()
  /** E3: keys kept across prefetch updates so 回看上一句 reuses the same wave. */
  private readonly lookbackPinnedKeys = new Set<string>()
  private workerProbe: {
    releasedModelBytes: number
    heapBytes: number
    memfsFiles: number
    memfsBytes: number
  } | null = null
  private readonly slots: Record<AiPackLang, RuntimeSlot> = {
    zh: createSlot(),
    en: createSlot(),
  }

  get initialized(): boolean {
    return Boolean(this.worker && this.slots.zh.readyInfo)
  }

  get englishInitialized(): boolean {
    return Boolean(this.worker && this.slots.en.readyInfo)
  }

  get metrics(): SherpaReadyInfo | null {
    const info = this.slots.zh.readyInfo
    return info ? { ...info } : null
  }

  get englishMetrics(): SherpaReadyInfo | null {
    const info = this.slots.en.readyInfo
    return info ? { ...info } : null
  }

  get sinkDiagnostics(): MediaSinkDiagnostics {
    return this.sink.diagnostics
  }

  get cacheDiagnostics(): {
    audioBytes: number
    wavBytes: number
    entries: number
    pinned: number
    audioLimitBytes: number
    wavLimitBytes: number
  } {
    let audioBytes = 0
    let wavBytes = 0
    let entries = 0
    let pinned = 0
    const pinnedKeys = new Set(this.activeCacheKeys)
    for (const job of this.pending.values()) pinnedKeys.add(job.key)
    for (const lang of LANGS) {
      const slot = this.slots[lang]
      audioBytes += slot.cacheAudioBytes
      wavBytes += slot.cacheWavBytes
      entries += slot.cache.size
      for (const key of pinnedKeys) {
        if (slot.cache.has(key)) pinned += 1
      }
    }
    return {
      audioBytes,
      wavBytes,
      entries,
      pinned,
      audioLimitBytes: AUDIO_CACHE_BYTE_LIMIT,
      wavLimitBytes: WAV_CACHE_BYTE_LIMIT,
    }
  }

  get position(): MediaSinkPosition {
    return this.sink.position
  }

  get memfsDiagnostics(): {
    releasedModelBytes: number
    heapBytes: number
    memfsFiles: number
    memfsBytes: number
  } | null {
    return this.workerProbe ? { ...this.workerProbe } : null
  }

  refreshWorkerStats(): void {
    if (!this.worker) return
    const lang = this.activeLang ?? 'zh'
    this.postMessage({ type: 'probe', lang })
  }

  /**
   * E1: hot-swap the pronunciation overlay without releasing the runtime.
   * Resolves true when the JS frontend picked up the new readings; the caller
   * should still toast a bounded native-path stale window when `nativeStale`.
   * Falls back to false (caller may force a full re-init) on any failure.
   */
  updateOverlay(lang: AiPackLang, lexiconOverlay: string, timeoutMs = 2000): Promise<{
    ok: boolean
    nativeStale: boolean
  }> {
    const slot = this.slots[lang]
    if (
      !this.worker ||
      !slot.readyInfo ||
      (slot.engine !== 'sherpa' && slot.engine !== 'mili')
    ) {
      return Promise.resolve({ ok: false, nativeStale: false })
    }
    return new Promise((resolve) => {
      let settled = false
      const finish = (result: { ok: boolean; nativeStale: boolean }) => {
        if (settled) return
        settled = true
        this.overlayResolvers.delete(lang)
        resolve(result)
      }
      const timer = window.setTimeout(() => finish({ ok: false, nativeStale: false }), timeoutMs)
      this.overlayResolvers.set(lang, (msg) => {
        window.clearTimeout(timer)
        if (msg.ok) {
          // E1: keep the init signature in sync with the hot-swapped overlay,
          // otherwise ensureInit() sees a mismatch and rebuilds the whole
          // runtime on the next sentence — which is exactly what we avoid.
          const nextFingerprint = overlayFingerprint(lexiconOverlay)
          if (slot.signature && slot.signatureOverlayFingerprint) {
            slot.signature = slot.signature.slice(
              0, -slot.signatureOverlayFingerprint.length,
            ) + nextFingerprint
          }
          slot.signatureOverlayFingerprint = nextFingerprint
          // Old cached audio used the previous readings — drop it. This only
          // clears the AudioBuffer Map; MediaAudioSink's already-handed blob
          // URL for the live clip is unaffected (no URL.revokeObject here).
          slot.cache.clear()
          slot.cacheAudioBytes = 0
          slot.cacheWavBytes = 0
          slot.protectedWords = overlayProtectedWords(lexiconOverlay)
        }
        finish({ ok: Boolean(msg.ok), nativeStale: Boolean(msg.nativeStale) })
      })
      try {
        this.postMessage({
          type: 'set-overlay',
          lang,
          epoch: this.generation,
          lexiconOverlay,
        })
      } catch {
        window.clearTimeout(timer)
        finish({ ok: false, nativeStale: false })
      }
    })
  }

  get stats(): SherpaStats | null {
    return this.statsFor('zh')
  }

  get englishStats(): SherpaStats | null {
    return this.statsFor('en')
  }

  /**
   * Must be called synchronously from a user gesture on iOS. `source` is
   * diagnostic only and identifies the gesture entry point in the black box.
   */
  unlock(source?: string): void {
    this.sink.unlock(source)
    const context = this.ensureContext()
    if (context?.state === 'suspended') {
      void context.resume().catch(() => undefined)
    }
  }

  /** Creates the audio context without touching the media unlock path. */
  private ensureContext(): AudioContext | null {
    if (this.context) return this.context
    const Ctor =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext })
        .webkitAudioContext
    if (!Ctor) return null
    try {
      this.context = new Ctor()
      this.master = this.context.createGain()
      this.master.connect(this.context.destination)
    } catch {
      this.context = null
      this.master = null
    }
    return this.context
  }

  async init(pack: AiRuntimeConfig): Promise<SherpaReadyInfo> {
    return this.initSlot('zh', pack)
  }

  async initEnglish(pack: AiRuntimeConfig): Promise<SherpaReadyInfo> {
    return this.initSlot('en', pack)
  }

  setSpeaker(speakerId: number): void {
    this.slots.zh.speakerId = Math.max(0, Math.trunc(speakerId))
  }

  speak(options: SherpaSpeakOptions, handlers: SherpaSpeakHandlers): void {
    this.runSpeak(options, handlers)
  }

  preload(chunks: SherpaSynthesisOptions[]): void {
    const plan: PrefetchPlan = {
      generation: this.generation, chunks, watched: new Set(), idle: true,
    }
    this.prefetchPlan = plan
    this.prefetchAll(plan)
  }

  /** True when the clip for these options is already synthesized. */
  hasClip(options: SherpaSynthesisOptions): boolean {
    return this.peekClip(options) !== null
  }

  /**
   * Returns an already synthesized clip synchronously so a ready batch can
   * swap the media src inside the previous clip's ended callback.
   */
  peekClip(options: SherpaSynthesisOptions): AudioBuffer | null {
    try {
      const request = this.synthesisRequest(options)
      return this.slots[request.lang].cache.get(request.key) ?? null
    } catch {
      return null
    }
  }

  /** Synthesizes (or reuses) one clip without playing it. */
  requestClip(options: SherpaSynthesisOptions): Promise<AudioBuffer> {
    try {
      return this.requestBuffer(this.synthesisRequest(options))
    } catch (error) {
      return Promise.reject(
        error instanceof Error ? error : new Error('朗读参数无效。'),
      )
    }
  }

  /**
   * Plays one clip that already contains several sentences. Keeping the whole
   * run in a single media resource is what survives a locked screen: no src
   * swap and no JavaScript callback has to happen between sentences.
   */
  playBatch(
    buffer: AudioBuffer,
    handlers: SherpaSpeakHandlers,
    playbackRate: number,
    awaitStart = false,
  ): void {
    this.generation += 1
    const generation = this.generation
    this.activeLang = null
    this.stopSource()
    this.sink.prepareSpeech()
    this.playThroughSink(buffer, generation, handlers, playbackRate, awaitStart)
  }

  /**
   * Merges clips into one media resource. The pauses are stretched by the
   * element's playback rate so they keep the length the listener set.
   */
  buildBatch(
    clips: BatchClip[],
    lang: AiPackLang,
    rate: number,
  ): AudioBatch & { playbackRate: number } {
    const context = this.context
    if (!context) throw new Error('音频上下文不可用。')
    const playbackRate = this.slots[lang].engine === 'hojo' ? rate : 1
    const batch = buildAudioBatch(
      clips,
      (length, sampleRate) => context.createBuffer(1, length, sampleRate),
      playbackRate,
    )
    return { ...batch, playbackRate }
  }

  /**
   * Lock-screen diagnostic: synthesize two fresh clips and play them through
   * the real media chain as speech → gap → speech. It measures the cold
   * synthesis wait, the first-progress latency of each clip, and whether the
   * switching survived while the page was hidden.
   */
  async probeMediaSwitching(
    texts: readonly string[],
    gapMs = 90,
    timeoutMs = 18_000,
  ): Promise<RealLoadResult> {
    const startedWall = Date.now()
    const deadline = startedWall + timeoutMs
    const steps: RealLoadStep[] = []
    const step = (name: string, detail?: string): void => {
      steps.push({ name, at: Date.now(), detail })
      flightRecorder.record('real:probe', {
        step: name,
        detail,
        hidden: isDocumentHidden(),
      })
    }
    const finish = (partial: {
      available: boolean
      ok: boolean
      reason: string
      synthMs: number | null
      startLatencyMs: number | null
      gapSwitchMs: number | null
    }): RealLoadResult => ({
      ...partial,
      steps,
      startedWall,
      endedWall: Date.now(),
    })
    const unavailable = (reason: string): RealLoadResult =>
      finish({
        available: false,
        ok: false,
        reason,
        synthMs: null,
        startLatencyMs: null,
        gapSwitchMs: null,
      })

    if (!this.worker || !this.slots.zh.readyInfo) {
      return unavailable('离线音色尚未初始化。')
    }
    if (!this.context) return unavailable('音频上下文不可用。')
    const first = texts[0]
    const second = texts[1]
    if (!first || !second) return unavailable('缺少真实负载测试文本。')

    this.cancelIdlePending()
    const recoveriesBefore = this.sink.diagnostics.recoveries
    step(
      'arm',
      `mode=${this.sink.diagnostics.mode} state=${this.sink.diagnostics.state}`,
    )

    let synthMs: number | null = null
    let firstBuffer: AudioBuffer
    let secondBuffer: AudioBuffer
    try {
      step('synth-a:begin')
      const synthAStart = Date.now()
      firstBuffer = await this.requestClip({ text: first, lang: 'zh', rate: 1 })
      const synthA = Date.now() - synthAStart
      step('synth-a:done', `${synthA}ms`)
      if (Date.now() > deadline) return unavailable('真实合成超过检测时限。')

      step('synth-b:begin')
      const synthBStart = Date.now()
      secondBuffer = await this.requestClip({
        text: second,
        lang: 'zh',
        rate: 1,
      })
      const synthB = Date.now() - synthBStart
      step('synth-b:done', `${synthB}ms`)
      synthMs = synthA + synthB
    } catch (error) {
      const failure = describeFailure(error)
      step('synth:error', `${failure.name}: ${failure.message}`)
      return unavailable(`真实合成失败：${failure.message}`)
    }
    if (Date.now() > deadline) return unavailable('真实合成超过检测时限。')

    const speechA = await this.playProbeClip(
      firstBuffer,
      'speech-a',
      step,
      deadline,
    )
    let gapOk = false
    let gapSwitchMs: number | null = null
    if (speechA.endWall !== null) {
      const gapStart = Date.now()
      gapOk = await new Promise<boolean>((resolve) => {
        const timer = window.setTimeout(() => {
          step('gap:timeout')
          this.sink.stop()
          resolve(false)
        }, Math.max(0, deadline - Date.now()))
        const started = this.sink.playGap(gapMs, () => {
          window.clearTimeout(timer)
          step('gap:end', `${Date.now() - gapStart}ms`)
          resolve(true)
        })
        if (!started) {
          window.clearTimeout(timer)
          step(
            'gap:unavailable',
            this.sink.diagnostics.lastError ?? '媒体通道不可用。',
          )
          resolve(false)
        }
      })
      if (gapOk) gapSwitchMs = Date.now() - gapStart
    } else {
      step('gap:skipped', 'speech-a 未结束')
    }

    const speechB = await this.playProbeClip(
      secondBuffer,
      'speech-b',
      step,
      deadline,
    )
    this.sink.stop()

    const after = this.sink.diagnostics
    const recoveries = after.recoveries - recoveriesBefore
    const startLatencyMs =
      speechA.startLatencyMs === null && speechB.startLatencyMs === null
        ? null
        : Math.max(
            speechA.startLatencyMs ?? 0,
            speechB.startLatencyMs ?? 0,
          )
    const fallback = after.mode !== 'media'
    const startedBoth =
      speechA.startLatencyMs !== null && speechB.startLatencyMs !== null
    const ok = Boolean(
      startedBoth &&
        gapOk &&
        speechB.endWall !== null &&
        !speechA.failed &&
        !speechB.failed &&
        !fallback,
    )
    const probeThreshold = isDocumentHidden()
      ? HIDDEN_START_PROBE_MS
      : START_PROBE_MS
    const slow = startLatencyMs !== null && startLatencyMs > probeThreshold
    const recoveryNote =
      recoveries > 0 ? `，触发自愈 ${recoveries} 次` : ''
    const reason = ok
      ? `${
          slow
            ? `起播 ${Math.round(startLatencyMs!)}ms 超过 ${probeThreshold}ms 阈值`
            : '真实合成与 speech→gap→speech 连续切换通过'
        }${recoveryNote}`
      : fallback
        ? `已降级到 WebAudio 备用通道：${
            after.lastError ?? '未知原因'
          }${recoveryNote}`
        : `真实链路未完成：${
            speechA.reason ?? speechB.reason ?? '起播或切段失败'
          }${recoveryNote}`

    return finish({
      available: true,
      ok,
      reason,
      synthMs,
      startLatencyMs,
      gapSwitchMs,
    })
  }

  private playProbeClip(
    buffer: AudioBuffer,
    label: string,
    step: (name: string, detail?: string) => void,
    deadline: number,
  ): Promise<ProbeClipOutcome> {
    return new Promise((resolve) => {
      const requestedAt = Date.now()
      let startLatencyMs: number | null = null
      let endWall: number | null = null
      let failed = false
      let reason: string | null = null
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        window.clearTimeout(timer)
        resolve({ startLatencyMs, endWall, failed, reason })
      }
      const timer = window.setTimeout(() => {
        step(`${label}:timeout`)
        failed = true
        reason = '起播或播放超时'
        this.sink.stop()
        finish()
      }, Math.max(0, deadline - Date.now()))

      const started = this.sink.playBuffer(
        buffer,
        {
          onStart: () =>
            step(`${label}:request`, `hidden=${isDocumentHidden()}`),
          onProgress: () => {
            if (startLatencyMs !== null) return
            startLatencyMs = Date.now() - requestedAt
            step(`${label}:progress`, `${startLatencyMs}ms`)
          },
          onEnd: () => {
            endWall = Date.now()
            step(`${label}:end`, `${endWall - requestedAt}ms`)
            finish()
          },
          onError: (message) => {
            failed = true
            reason = message
            step(`${label}:error`, message)
            finish()
          },
          onInterrupt: () => {
            step(`${label}:interrupt`)
            if (!this.sink.resume()) {
              failed = true
              reason = '系统暂停后无法续播'
              this.sink.stop()
              finish()
            }
          },
        },
        { rate: 1 },
      )
      if (!started) {
        failed = true
        reason = this.sink.diagnostics.lastError ?? '媒体通道不可用'
        step(`${label}:unavailable`, reason)
        finish()
      }
    })
  }

  /** Revives a clip the system suspended; false means restart the sentence. */
  resume(): boolean {
    return this.sink.resume()
  }

  /** Gives the media element another chance after a visible unlock. */
  restoreMedia(): void {
    this.sink.restoreMedia()
  }

  /** Jumps inside the active clip, used for next/previous inside a batch. */
  seek(seconds: number): boolean {
    return this.sink.seek(seconds)
  }

  /** Holds the background audio session while the next chapter renders. */
  keepAlive(): void {
    this.sink.startKeepAlive()
  }

  stopGap(): void {
    this.sink.stopGap()
  }

  playGap(ms: number, onEnd: () => void): boolean {
    return this.sink.playGap(ms, onEnd)
  }

  /** Stop old playback before awaiting a voice, without losing useful prefetch. */
  prepareSpeech(): void {
    this.generation += 1
    this.activeLang = null
    this.prefetchPlan = null
    this.activeCacheKeys.clear()
    this.stopSource()
    this.sink.prepareSpeech()
  }

  /** Pin the clips the caller is about to play so byte LRU cannot drop them. */
  pinCacheKeys(options: readonly SherpaSynthesisOptions[]): void {
    this.activeCacheKeys.clear()
    for (const option of options) {
      try {
        this.activeCacheKeys.add(this.synthesisRequest(option).key)
      } catch {
        // Invalid options surface when playback actually requests the clip.
      }
    }
  }

  /**
   * E3: keep a just-played clip pinned so 回看上一句 reuses the same rendered
   * wave instead of synthesising a different random variant. Bounded to a few
   * keys; older pins are dropped FIFO.
   */
  pinLookback(options: readonly SherpaSynthesisOptions[]): void {
    for (const option of options) {
      try {
        const key = this.synthesisRequest(option).key
        this.lookbackPinnedKeys.delete(key)
        this.lookbackPinnedKeys.add(key)
        while (this.lookbackPinnedKeys.size > 4) {
          const oldest = this.lookbackPinnedKeys.values().next().value
          if (oldest === undefined) break
          this.lookbackPinnedKeys.delete(oldest)
        }
      } catch {
        // Invalid options are ignored; playback will surface them.
      }
    }
  }

  /**
   * Drop idle lookahead that would otherwise sit ahead of a new first clip in
   * the worker queue. The optional request key survives so a useful prefetch
   * for the exact sentence being started is not thrown away.
   */
  cancelStalePreloads(
    keep?: SherpaSynthesisOptions,
    includeActive = false,
  ): void {
    let keepKey: string | null = null
    if (keep) {
      try {
        keepKey = this.synthesisRequest(keep).key
      } catch {
        keepKey = null
      }
    }
    let cancelled = 0
    for (const [jobId, pending] of this.pending) {
      if (!includeActive && !pending.idle) continue
      if (keepKey !== null && pending.key === keepKey) continue
      this.pending.delete(jobId)
      window.clearTimeout(pending.timer)
      pending.reject(new Error('旧的预加载任务已取消。'))
      this.postCancelJob(jobId)
      cancelled += 1
    }
    if (this.prefetchPlan?.idle) this.prefetchPlan = null
    if (cancelled > 0) {
      flightRecorder.record('queue:stale-preload-cancelled', {
        count: cancelled,
        hidden: isDocumentHidden(),
      })
    }
  }

  cancel(reason = 'cancel'): void {
    this.prepareSpeech()
    this.sink.stop(reason)
    this.cancelPending()
  }

  releaseEnglish(): void {
    const slot = this.slots.en
    if (this.activeLang === 'en') this.prepareSpeech()
    this.rejectPendingLang('en', new Error('英文音色已释放。'))
    this.postMessage({ type: 'dispose-lang', lang: 'en' })
    const fail = slot.initReject
    slot.initId = null
    slot.initPromise = null
    slot.initReject = null
    slot.initFinish = null
    fail?.(new Error('英文音色已释放。'))
    slot.readyInfo = null
    slot.signature = ''
    slot.noiseScale = null
    slot.engine = null
    this.clearSlotCache('en')
    slot.stats = emptyStats()
  }

  release(): void {
    this.resetRuntime('离线音色已释放。')
    this.sink.release()
    if (this.master) {
      this.master.disconnect()
      this.master = null
    }
    if (this.context) {
      void this.context.close().catch(() => undefined)
      this.context = null
    }
  }

  private statsFor(lang: AiPackLang): SherpaStats | null {
    const slot = this.slots[lang]
    if (!slot.readyInfo) return null
    const stats = slot.stats
    return {
      ...slot.readyInfo,
      lang,
      noiseScale: slot.noiseScale,
      synthCount: stats.synthCount,
      lastSynthMs: stats.lastSynthMs,
      averageSynthMs:
        stats.synthCount > 0
          ? Math.round(stats.totalSynthMs / stats.synthCount)
          : null,
      lastAudioMs: stats.lastAudioMs,
      lastAudioMsPerChar: stats.lastAudioMsPerChar,
      lastRtf: stats.lastRtf,
      lastFrontend: stats.lastFrontend,
      lastTokenCount: stats.lastTokenCount,
      cacheHits: stats.cacheHits,
      cacheMisses: stats.cacheMisses,
      pending: this.pending.size,
      cancelled: stats.cancelledCount,
    }
  }

  private async initSlot(
    lang: AiPackLang,
    pack: AiRuntimeConfig,
  ): Promise<SherpaReadyInfo> {
    const slot = this.slots[lang]
    const engine = pack.engine
    // The lexicon is patched inside the worker at init time. Reusing a slot
    // after the overlay changed would keep the OLD patched lexicon, so every
    // curated/per-book pronunciation fix has to force a fresh init.
    const signature = `${engine}|${lang}|${pack.packId}|${pack.variantId}|${
      pack.packVersion
    }|${pack.voiceId}|${noiseScaleOf(pack) ?? ''}|${overlayFingerprint(pack.lexiconOverlay)}`

    if (this.worker && slot.signature === signature) {
      slot.speakerId = pack.speakerId
      if (slot.readyInfo) return slot.readyInfo
      if (slot.initPromise) return slot.initPromise
    }

    if (slot.readyInfo || slot.initPromise) {
      // Supersede, rather than await, an obsolete voice selection. The legacy
      // worker has no init identity, so an in-flight replacement needs a worker.
      if (
        lang === 'zh' || slot.engine !== engine ||
        (slot.initPromise && engine !== 'hojo')
      ) {
        this.resetRuntime()
      } else {
        this.releaseEnglish()
      }
    }

    if (this.worker && this.workerKind !== engine) this.resetRuntime()
    if (!this.worker) this.createWorker(engine)
    // AudioBuffer creation needs the context; media playback stays locked
    // until an actual user gesture calls unlock().
    this.ensureContext()
    slot.engine = engine
    // The worker runs one job at a time; idle lookahead must not delay the
    // initialization that playback is about to wait on.
    this.cancelIdlePending()

    slot.speakerId = pack.speakerId
    slot.signature = signature
    slot.signatureOverlayFingerprint = overlayFingerprint(pack.lexiconOverlay)
    slot.noiseScale = noiseScaleOf(pack)
    // Derive the per-book protected words from the SAME overlay that patches
    // the worker lexicon, so a re-init always keeps the two in sync.
    slot.protectedWords = overlayProtectedWords(pack.lexiconOverlay)
    const initId = ++this.initSequence
    slot.initId = initId
    const initPromise = new Promise<SherpaReadyInfo>((resolve, reject) => {
      let settled = false
      let timer = 0

      const fail = (error: Error) => {
        if (settled) return
        settled = true
        window.clearTimeout(timer)
        if (slot.initId === initId && slot.initReject === fail) {
          slot.initId = null
          slot.initReject = null
          slot.initFinish = null
          slot.readyInfo = null
          slot.signature = ''
        }
        reject(error)
      }
      slot.initReject = fail

      timer = window.setTimeout(
        () => {
          fail(new Error('离线音色初始化超时，请重试。'))
        },
        engine === 'hojo' ? HOJO_INIT_TIMEOUT_MS : INIT_TIMEOUT_MS,
      )

      const finishOk = (info: SherpaReadyInfo) => {
        if (settled || slot.initId !== initId) return
        settled = true
        window.clearTimeout(timer)
        slot.readyInfo = info
        slot.initFinish = null
        slot.initReject = null
        resolve(info)
      }
      slot.initFinish = finishOk

      const message: Record<string, unknown> = {
        type: 'init',
        initId,
        engine,
        lang,
        cacheName: pack.modelCacheName,
        model: pack.model,
        speakerId: pack.speakerId,
        sampleRate: pack.sampleRate,
        lexiconOverlay: pack.lexiconOverlay,
        files: pack.files,
        packId: pack.packId,
        packVersion: pack.packVersion,
        variantId: pack.variantId,
        runtimeBaseUrl: pack.runtimeBaseUrl,
        runtimeVersion: pack.runtimeVersion,
      }
      if (engine === 'hojo' || engine === 'mili' || engine === 'lvdou') {
        message.runtimeFiles = pack.runtimeFiles
      } else {
        message.glueUrl = pack.glueUrl
        message.apiUrl = pack.apiUrl
        message.wasmUrl = pack.wasmUrl
      }

      try {
        this.worker!.postMessage(message)
      } catch (error) {
        fail(
          error instanceof Error && error.message
            ? error
            : new Error('离线音色初始化失败。'),
        )
      }
    }).finally(() => {
      if (slot.initPromise === initPromise) slot.initPromise = null
    })
    slot.initPromise = initPromise

    return initPromise
  }

  private createWorker(engine: AiEngine): Worker {
    // The mili worker loads its wasm-bindgen glue as an ES module (the
    // upstream build is a plain `export class Mili` module), so it must be a
    // module worker; the sherpa/hojo workers stay classic scripts.
    const worker =
      engine === 'mili'
        ? new Worker(workerUrl(engine), { type: 'module', name: engine })
        : new Worker(workerUrl(engine))
    this.worker = worker
    this.workerKind = engine

    worker.onmessage = (event: MessageEvent<WorkerMessage>) => {
      if (this.worker === worker) this.handleMessage(event.data)
    }

    worker.onerror = (event) => {
      event.preventDefault?.()
      if (this.worker === worker) {
        this.failWorker(event.message || '离线音色运行时加载失败。')
      }
    }

    worker.onmessageerror = () => {
      if (this.worker === worker) this.failWorker('离线音色返回了无法解析的数据。')
    }

    return worker
  }

  private failWorker(message: string): void {
    const error = new Error(message)
    const worker = this.worker
    this.worker = null
    this.workerKind = null
    for (const lang of LANGS) {
      const slot = this.slots[lang]
      const fail = slot.initReject
      slot.initId = null
      slot.initPromise = null
      slot.initReject = null
      slot.initFinish = null
      slot.readyInfo = null
      slot.signature = ''
      slot.engine = null
      this.clearSlotCache(lang)
      if (fail) fail(error)
    }
    this.rejectPending(error)
    if (worker) {
      try {
        worker.terminate()
      } catch {
        // Already gone.
      }
    }
  }

  private resetRuntime(reason = '离线音色已切换。'): void {
    this.cancel()
    const worker = this.worker
    this.worker = null
    this.workerKind = null
    for (const lang of LANGS) {
      const slot = this.slots[lang]
      const fail = slot.initReject
      slot.initId = null
      slot.initPromise = null
      slot.initReject = null
      slot.initFinish = null
      slot.readyInfo = null
      slot.signature = ''
      slot.noiseScale = null
      slot.protectedWords = null
      slot.engine = null
      this.clearSlotCache(lang)
      slot.stats = emptyStats()
      if (fail) fail(new Error(reason))
    }
    this.rejectPending(new Error(reason))
    this.sink.clearClips()
    if (worker) {
      try {
        worker.postMessage({ type: 'dispose' })
      } catch {
        // Ignore a worker that already terminated.
      }
      worker.terminate()
    }
  }

  private runSpeak(
    options: SherpaSpeakOptions,
    handlers: SherpaSpeakHandlers,
  ): void {
    this.prepareSpeech()
    const generation = this.generation
    let request: SynthesisRequest
    try {
      request = this.synthesisRequest(options)
    } catch (error) {
      handlers.onError?.(error instanceof Error ? error.message : '朗读参数无效。')
      return
    }
    const { lang, engine, key } = request
    const slot = this.slots[lang]
    const plan: PrefetchPlan = {
      generation,
      chunks: (options.nextChunks ?? []).filter((chunk) => Boolean(chunk.text || chunk.tokens?.length)),
      watched: new Set(),
    }
    const cached = slot.cache.get(key)
    const orderedKeys = new Set([
      key,
      ...plan.chunks.map((chunk) => this.synthesisRequest(chunk).key),
    ])
    this.activeCacheKeys.clear()
    for (const orderedKey of orderedKeys) this.activeCacheKeys.add(orderedKey)
    // Preserve relevant work in either language, reserving a queue position
    // for a new current request before adding any more lookahead.
    const capacity = MAX_PENDING - (!cached && !this.hasPendingKey(key) ? 1 : 0)
    this.prunePending(
      new Set(
        [...orderedKeys].filter((item) => this.hasPendingKey(item)).slice(0, capacity),
      ),
    )
    // Retained preloads are now part of live playback, not disposable idle work.
    for (const pending of this.pending.values()) pending.idle = false

    if (!slot.readyInfo || !this.worker) {
      handlers.onError?.(
        lang === 'en' ? '英文离线音色尚未初始化。' : '离线音色尚未初始化。',
      )
      return
    }

    this.activeLang = lang
    this.prefetchPlan = plan
    if (cached) {
      slot.stats.cacheHits += 1
      flightRecorder.record('synth:cache-hit', {
        lang,
        hidden: isDocumentHidden(),
        sinkMode: this.sink.diagnostics.mode,
        sinkState: this.sink.diagnostics.state,
      })
      // Stay synchronous inside the previous clip's ended handler on iOS.
      this.playBuffer(cached, generation, handlers, options.rate, engine, options.awaitStart === true)
      this.prefetchAll(plan)
      return
    }

    flightRecorder.record('synth:cache-miss', {
      lang,
      hidden: isDocumentHidden(),
      sinkMode: this.sink.diagnostics.mode,
      sinkState: this.sink.diagnostics.state,
      chars: countSpeakableChars(options.text),
    })
    void this.synthesizeAndPlay(request, options.rate, plan, handlers, options.awaitStart === true)
  }

  private async synthesizeAndPlay(
    request: SynthesisRequest,
    rate: number,
    plan: PrefetchPlan,
    handlers: SherpaSpeakHandlers,
    awaitStart = false,
  ): Promise<void> {
    const { generation } = plan
    const waitStart = Date.now()
    const before = this.sink.diagnostics
    flightRecorder.record('synth:wait-start', {
      lang: request.lang,
      hidden: isDocumentHidden(),
      sinkMode: before.mode,
      sinkState: before.state,
      keepAliveWillStart: before.mode === 'media',
    })
    this.sink.startKeepAlive()
    try {
      if (this.context?.state === 'suspended') {
        void this.context.resume().catch(() => undefined)
      }
      // Enqueue the current sentence first, then fill spare worker positions
      // while it synthesizes (rather than waiting for playback to begin).
      const pending = this.requestBuffer(request)
      this.prefetchAll(plan)
      const buffer = await pending
      if (generation !== this.generation) {
        flightRecorder.record('synth:wait-abandoned', {
          lang: request.lang,
          elapsedMs: Date.now() - waitStart,
        })
        return
      }

      const after = this.sink.diagnostics
      flightRecorder.record('synth:wait-end', {
        lang: request.lang,
        elapsedMs: Date.now() - waitStart,
        hidden: isDocumentHidden(),
        sinkMode: after.mode,
        sinkState: after.state,
      })
      this.playBuffer(buffer, generation, handlers, rate, request.engine, awaitStart)
      this.prefetchAll(plan)
    } catch (error) {
      if (generation !== this.generation) return
      const failure = describeFailure(error)
      flightRecorder.record('synth:wait-failed', {
        lang: request.lang,
        elapsedMs: Date.now() - waitStart,
        hidden: isDocumentHidden(),
        error: failure.name,
        message: failure.message,
      })
      this.sink.stop()
      handlers.onError?.(
        error instanceof Error && error.message
          ? error.message
          : '离线音色播放失败。',
      )
    }
  }

  private playBuffer(
    buffer: AudioBuffer,
    generation: number,
    handlers: SherpaSpeakHandlers,
    rate: number,
    engine: AiEngine,
    awaitStart = false,
  ): void {
    const playbackRate = engine === 'hojo' ? rate : 1
    this.playThroughSink(buffer, generation, handlers, playbackRate, awaitStart)
  }

  private playThroughSink(
    buffer: AudioBuffer,
    generation: number,
    handlers: SherpaSpeakHandlers,
    playbackRate: number,
    awaitStart = false,
  ): void {
    const started = this.sink.playBuffer(
      buffer,
      {
        onStart: () => {
          if (generation !== this.generation) return
          handlers.onStart?.()
        },
        onEnd: () => {
          if (generation !== this.generation) return
          handlers.onEnd?.()
        },
        onError: () => {
          if (generation !== this.generation) return
          this.playViaWebAudio(buffer, generation, handlers, playbackRate)
        },
        onBlocked: () => {
          if (generation !== this.generation) return
          handlers.onBlocked?.()
        },
        onProgress: (seconds) => {
          if (generation !== this.generation) return
          handlers.onProgress?.(seconds)
        },
        onInterrupt: () => {
          if (generation !== this.generation) return
          handlers.onInterrupt?.()
        },
      },
      awaitStart ? { rate: playbackRate, awaitStart: true } : { rate: playbackRate },
    )
    if (!started) {
      this.playViaWebAudio(buffer, generation, handlers, playbackRate)
    }
  }

  private playViaWebAudio(
    buffer: AudioBuffer,
    generation: number,
    handlers: SherpaSpeakHandlers,
    rate: number,
  ): void {
    const context = this.context
    flightRecorder.record('webaudio:request', {
      hidden: isDocumentHidden(),
      contextState: context?.state ?? 'missing',
      bufferMs: Math.round((buffer.length / (buffer.sampleRate || 1)) * 1000),
    })
    if (!context) {
      flightRecorder.record('webaudio:unavailable', {
        hidden: isDocumentHidden(),
      })
      handlers.onError?.('离线音色播放失败。')
      return
    }
    if (isDocumentHidden()) {
      flightRecorder.record('webaudio:hidden-suppressed', {
        contextState: context.state,
      })
      this.sink.restoreMedia()
      handlers.onInterrupt?.()
      return
    }

    const start = () => {
      if (generation !== this.generation) return
      const source = context.createBufferSource()
      source.buffer = buffer
      source.playbackRate.value = rate
      const pitched = source as AudioBufferSourceNode & {
        preservesPitch?: boolean
        webkitPreservesPitch?: boolean
      }
      if ('preservesPitch' in pitched) pitched.preservesPitch = true
      pitched.webkitPreservesPitch = true
      if (this.master) source.connect(this.master)
      else source.connect(context.destination)

      source.onended = () => {
        if (generation !== this.generation) return
        this.source = null
        handlers.onEnd?.()
      }
      this.source = source
      source.start(context.currentTime + 0.03)
      flightRecorder.record('webaudio:start', {
        hidden: isDocumentHidden(),
        contextState: context.state,
      })
      handlers.onStart?.()
    }

    if (context.state === 'suspended') {
      flightRecorder.record('webaudio:resume-pending', {
        hidden: isDocumentHidden(),
      })
      void context.resume().then(start).catch((error: unknown) => {
        if (generation !== this.generation) return
        const failure = describeFailure(error)
        flightRecorder.record('webaudio:resume-failed', {
          hidden: isDocumentHidden(),
          error: failure.name,
          message: failure.message,
        })
        handlers.onError?.('离线音色播放失败。')
      })
      return
    }
    start()
  }

  private prefetchAll(plan: PrefetchPlan): void {
    if (plan.generation !== this.generation || plan !== this.prefetchPlan) return
    const pendingLimit = isDocumentHidden() ? HIDDEN_PREFETCH_PENDING : MAX_PENDING
    for (const chunk of plan.chunks) {
      const request = this.synthesisRequest(chunk)
      const slot = this.slots[request.lang]
      if (!slot.readyInfo || !this.worker) continue
      if (slot.cache.has(request.key) || plan.watched.has(request.key)) continue
      const existing = this.findPendingByKey(request.key)
      if (!existing && this.pending.size >= pendingLimit) continue
      plan.watched.add(request.key)
      const pending = existing ?? this.requestBuffer(request, plan.idle)
      // One watcher per key and plan: reused requests resolve once, and old
      // playback generations cannot refill the queue after a seek/voice change.
      void pending.then(
        () => this.prefetchAll(plan),
        () => this.prefetchAll(plan),
      )
    }
  }

  private stopSource(): void {
    const source = this.source
    this.source = null
    if (!source) return
    source.onended = null
    try {
      source.stop()
    } catch {
      // Already ended.
    }
    source.disconnect()
  }

  private synthesisRequest(options: SherpaSynthesisOptions): SynthesisRequest {
    const lang = normalizeLang(options.lang)
    const slot = this.slots[lang]
    const engine = slot.engine ?? 'sherpa'
    const speed = synthesisRate(engine, options.rate)
    const silenceScale = options.silenceScale ?? 1
    const volume = options.volume ?? 1
    // D1: clamp to the same bounds as sentenceGapMs; 1 keeps gaps unchanged.
    const pauseScale = Math.min(1.5, Math.max(0.5, options.pauseScale ?? 1))
    const tokens = normalizeTokens(options.tokens)
    const frontendVersion = tokens || lang !== 'zh' || engine !== 'sherpa'
      ? undefined
      : options.frontendVersion ?? 'matcha-g2p-v1'
    const dialogueGapMs = Math.min(
      MAX_DIALOGUE_GAP_MS,
      Math.max(
        MIN_DIALOGUE_GAP_MS,
        Math.round(Number(options.dialogueGapMs ?? DEFAULT_DIALOGUE_GAP_MS) || DEFAULT_DIALOGUE_GAP_MS),
      ),
    )
    return {
      key: synthesisKey(
        engine,
        lang,
        options.text,
        speed,
        slot.speakerId,
        silenceScale,
        volume,
        frontendVersion,
        tokens,
        dialogueGapMs,
        pauseScale,
      ),
      text: options.text,
      lang,
      engine,
      speed,
      speakerId: slot.speakerId,
      silenceScale,
      volume,
      frontendVersion,
      tokens,
      dialogueGapMs,
      pauseScale,
    }
  }

  private hasPendingKey(key: string): boolean {
    for (const item of this.pending.values()) {
      if (item.key === key) return true
    }
    return false
  }

  private cancelIdlePending(): void {
    if (this.prefetchPlan?.idle) this.prefetchPlan = null
    for (const [jobId, pending] of this.pending) {
      if (!pending.idle) continue
      this.pending.delete(jobId)
      window.clearTimeout(pending.timer)
      pending.reject(new Error('语音合成任务已取消。'))
      this.postCancelJob(jobId)
    }
  }

  private requestBuffer(request: SynthesisRequest, idle = false): Promise<AudioBuffer> {
    const { key, text, lang, engine, speed, speakerId, silenceScale, volume,
      frontendVersion, tokens, dialogueGapMs, pauseScale } = request
    const slot = this.slots[lang]
    const cached = slot.cache.get(key)
    if (cached) {
      slot.stats.cacheHits += 1
      // Touch on hit: the LRU order must reflect use, not just insertion, or
      // a repeatedly replayed sentence is evicted while cold lookahead stays.
      slot.cache.delete(key)
      slot.cache.set(key, cached)
      return Promise.resolve(cached)
    }

    const existing = this.findPendingByKey(key)
    if (existing) {
      slot.stats.cacheHits += 1
      return existing
    }

    if (!this.worker || !slot.readyInfo) {
      return Promise.reject(new Error('离线音色尚未初始化。'))
    }
    slot.stats.cacheMisses += 1

    let resolve!: (buffer: AudioBuffer) => void
    let reject!: (error: Error) => void
    const promise = new Promise<AudioBuffer>((res, rej) => {
      resolve = res
      reject = rej
    })
    const jobId = `job-${++this.jobSequence}`
    const timer = window.setTimeout(
      () => {
        const pending = this.takePending(jobId)
        if (!pending) return
        this.postCancelJob(jobId)
        pending.reject(new Error('语音合成超时，请重试。'))
      },
      engine === 'hojo' ? HOJO_SYNTH_TIMEOUT_MS : SYNTH_TIMEOUT_MS,
    )
    this.pending.set(jobId, {
      key,
      lang,
      engine,
      chars: countSpeakableChars(text),
      rate: speed,
      startedAt: Date.now(),
      promise,
      resolve,
      reject,
      timer,
      idle,
    })
    try {
      // Matcha resolves readings by longest-match over the lexicon, so a longer
      // word ending in the first character of a polyphonic word (学会 / 会计)
      // silently steals it. Force the protected word to start a new match. The
      // inserted U+200B is an OOV character the front end skips, so it adds no
      // token and does not change the audio when the word already matched.
      // Words in utteranceResets.v1.txt additionally get U+2060: the worker
      // splits there and synthesises twice, undoing long-sentence prosody that
      // a word boundary alone cannot fix (地盘's 地 squashed into `de`).
      const synthText =
        lang === 'zh' && engine === 'sherpa'
          ? preparePronunciationText(text, this.slots.zh.protectedWords ?? undefined)
          : text
      this.worker.postMessage({
        type: 'synth',
        lang,
        epoch: this.generation,
        jobId,
        text: synthText,
        speed,
        speakerId,
        silenceScale,
        volume,
        dialogueGapMs,
        pauseScale,
        ...(frontendVersion ? { frontendVersion } : {}),
        ...(tokens ? { tokens: [...tokens] } : {}),
      })
    } catch (error) {
      this.takePending(jobId)
      reject(error instanceof Error ? error : new Error('语音合成请求失败。'))
    }
    return promise
  }

  private findPendingByKey(key: string): Promise<AudioBuffer> | null {
    for (const item of this.pending.values()) {
      if (item.key === key) return item.promise
    }
    return null
  }

  private handleMessage(message: WorkerMessage): void {
    if (message.type === 'ready') {
      const lang = normalizeLang(message.lang)
      const slot = this.slots[lang]
      if (slot.engine === 'hojo' && message.initId !== slot.initId) return
      const finish = slot.initFinish
      if (!finish) return
      finish({
        sampleRate: message.sampleRate,
        numSpeakers: message.numSpeakers,
        initMs: message.initMs,
        warmupMs: message.warmupMs,
        heapBytes: message.heapBytes,
      })
      if (this.prefetchPlan) this.prefetchAll(this.prefetchPlan)
      return
    }

    if (message.type === 'overlay-updated') {
      const lang = normalizeLang(message.lang)
      const resolve = this.overlayResolvers.get(lang)
      if (resolve) {
        this.overlayResolvers.delete(lang)
        resolve(message)
      }
      return
    }

    if (message.type === 'probe-result') {
      this.workerProbe = {
        releasedModelBytes: message.releasedModelBytes,
        heapBytes: message.heapBytes,
        memfsFiles: message.memfsFiles,
        memfsBytes: message.memfsBytes,
      }
      return
    }

    if (message.type === 'disposed' || message.type === 'progress') {
      return
    }

    if (message.type === 'error') {
      const lang = normalizeLang(message.lang)
      const slot = this.slots[lang]
      const error = new Error(message.message || '语音合成失败。')
      if (message.jobId) {
        // A cancelled/timed-out job may fail after another voice starts loading.
        // It must never be interpreted as that voice's initialization failure.
        this.takePending(message.jobId)?.reject(error)
        return
      }
      if (message.code === 'init-failed' || message.initId !== undefined) {
        if (slot.engine === 'hojo' && message.initId !== slot.initId) return
        slot.initReject?.(error)
        return
      }
      if (slot.initReject) {
        if (slot.engine !== 'hojo') slot.initReject(error)
        return
      }
      slot.readyInfo = null
      this.rejectPendingLang(lang, error)
      return
    }

    const pending = this.takePending(message.jobId)
    if (!pending) return
    const slot = this.slots[pending.lang]

    const audioMs =
      message.sampleRate > 0
        ? (message.samples.byteLength / 4 / message.sampleRate) * 1000
        : 0
    slot.stats.synthCount += 1
    slot.stats.totalSynthMs += message.synthMs
    slot.stats.lastSynthMs = message.synthMs
    slot.stats.lastAudioMs = Math.round(audioMs)
    slot.stats.lastAudioMsPerChar =
      pending.chars > 0 && audioMs > 0
        ? (audioMs / pending.chars) * pending.rate
        : null
    slot.stats.lastRtf = audioMs > 0 ? message.synthMs / audioMs : null
    slot.stats.lastFrontend = typeof message.frontend === 'string' ? message.frontend : null
    slot.stats.lastTokenCount =
      typeof message.tokenCount === 'number' ? message.tokenCount : null

    flightRecorder.record('synth:done', {
      lang: pending.lang,
      engine: pending.engine,
      synthMs: message.synthMs,
      audioMs: Math.round(audioMs),
      hidden: isDocumentHidden(),
      startAt: pending.startedAt,
      elapsedMs: Math.max(0, Date.now() - pending.startedAt),
      // D2: seekable multi-part ratio (see flightRecorder.multiPartRatio()).
      parts: message.parts ?? 1,
    })

    // A2: the worker skips bad rows / unknown characters at sentence level so
    // the rest still speaks. Surface each degradation for observability and a
    // reader toast; never let it turn into a session-level fallback.
    for (const item of message.degraded ?? []) {
      const recordKind = item.kind === 'invalid-lexicon-row'
        ? 'lexicon:invalid-row'
        : 'synth:char-skipped'
      flightRecorder.record(recordKind, {
        kind: item.kind,
        value: item.value,
        lang: pending.lang,
      })
      this.onDegrade?.(item.kind, item.value)
    }

    const buffer = this.createBuffer(message.samples, message.sampleRate)
    if (!buffer) {
      pending.reject(new Error('离线音色返回了空音频。'))
      return
    }
    this.cacheBuffer(pending.lang, pending.key, buffer)
    pending.resolve(buffer)
  }

  private takePending(jobId: string): PendingSynth | null {
    const pending = this.pending.get(jobId)
    if (!pending) return null
    this.pending.delete(jobId)
    window.clearTimeout(pending.timer)
    return pending
  }

  private createBuffer(
    samples: ArrayBuffer,
    sampleRate: number,
  ): AudioBuffer | null {
    if (!this.context || !samples || samples.byteLength === 0) return null
    const data = new Float32Array(samples)
    if (data.length === 0) return null
    const audio = this.context.createBuffer(1, data.length, sampleRate)
    audio.copyToChannel(data, 0)
    return audio
  }

  private cacheBuffer(
    lang: AiPackLang,
    key: string,
    buffer: AudioBuffer,
  ): void {
    const slot = this.slots[lang]
    const cache = slot.cache
    const audioBytes = estimateAudioBytes(buffer)
    const wavBytes = estimateWavBytes(buffer)
    const existing = cache.get(key)
    if (existing) {
      slot.cacheAudioBytes -= estimateAudioBytes(existing)
      slot.cacheWavBytes -= estimateWavBytes(existing)
      cache.delete(key)
    }
    cache.set(key, buffer)
    slot.cacheAudioBytes += audioBytes
    slot.cacheWavBytes += wavBytes
    this.trimCache(lang, key)
    if (cache.has(key)) this.sink.warm(buffer)
  }

  private trimCache(lang: AiPackLang, keepKey: string): void {
    const slot = this.slots[lang]
    const cache = slot.cache
    while (
      cache.size > CACHE_LIMIT ||
      slot.cacheAudioBytes > AUDIO_CACHE_BYTE_LIMIT ||
      slot.cacheWavBytes > WAV_CACHE_BYTE_LIMIT
    ) {
      let evictedKey: string | null = null
      for (const key of cache.keys()) {
        if (key === keepKey || this.isCacheKeyPinned(key)) continue
        evictedKey = key
        break
      }
      if (evictedKey === null) break
      const evicted = cache.get(evictedKey)
      if (!evicted) break
      cache.delete(evictedKey)
      slot.cacheAudioBytes -= estimateAudioBytes(evicted)
      slot.cacheWavBytes -= estimateWavBytes(evicted)
      this.sink.forget(evicted)
    }
  }

  private isCacheKeyPinned(key: string): boolean {
    return (
      this.hasPendingKey(key) ||
      this.activeCacheKeys.has(key) ||
      this.lookbackPinnedKeys.has(key) ||
      Boolean(this.prefetchPlan?.watched.has(key))
    )
  }

  private clearSlotCache(lang: AiPackLang): void {
    const slot = this.slots[lang]
    for (const buffer of slot.cache.values()) this.sink.forget(buffer)
    slot.cache.clear()
    slot.cacheAudioBytes = 0
    slot.cacheWavBytes = 0
  }

  private prunePending(keep: Set<string>): void {
    if (this.pending.size === 0) return
    for (const [jobId, pending] of this.pending) {
      if (keep.has(pending.key)) continue
      this.pending.delete(jobId)
      window.clearTimeout(pending.timer)
      this.slots[pending.lang].stats.cancelledCount += 1
      pending.reject(new Error('语音合成任务已取消。'))
      this.postCancelJob(jobId)
    }
  }

  private cancelPending(): void {
    if (this.pending.size === 0) return
    for (const [jobId, pending] of this.pending) {
      this.pending.delete(jobId)
      window.clearTimeout(pending.timer)
      this.slots[pending.lang].stats.cancelledCount += 1
      pending.reject(new Error('语音播放已取消。'))
      this.postCancelJob(jobId)
    }
  }

  private postCancelJob(jobId: string): void {
    this.postMessage({ type: 'cancel-job', jobId })
  }

  private postMessage(message: Record<string, unknown>): void {
    if (!this.worker) return
    try {
      this.worker.postMessage(message)
    } catch {
      // The worker may already be terminating.
    }
  }

  private rejectPendingLang(lang: AiPackLang, error: Error): void {
    for (const [jobId, pending] of this.pending) {
      if (pending.lang !== lang) continue
      this.pending.delete(jobId)
      window.clearTimeout(pending.timer)
      pending.reject(error)
    }
  }

  private rejectPending(error: Error): void {
    for (const [jobId, pending] of this.pending) {
      this.pending.delete(jobId)
      window.clearTimeout(pending.timer)
      pending.reject(error)
    }
  }
}
