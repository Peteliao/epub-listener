import { encodeWavBlob } from './wav'
import {
  describeFailure,
  describeMediaError,
  flightRecorder,
  isDocumentHidden,
} from '@/core/system/FlightRecorder'

export type AudioSinkMode = 'media' | 'webaudio'
/**
 * `starting` means play() has been issued but the element is not advancing
 * yet (currentTime still 0 / below HAVE_CURRENT_DATA). Reporting it as
 * `playing` made foreground logs claim audio was running while WebKit was
 * still stuck on metadata.
 */
export type AudioSinkState =
  | 'idle'
  | 'keepalive'
  | 'starting'
  | 'playing'
  | 'gap'

export interface MediaSinkHandlers {
  onStart?: () => void
  onEnd?: () => void
  onError?: (message: string) => void
  /**
   * The element stopped advancing without an ended or error event — iOS
   * suspends background playback that way. The session stays alive so the
   * caller can resume() it or restart the sentence.
   */
  onInterrupt?: () => void
  /** Media position of the active clip, used to track sentences in a batch. */
  onProgress?: (seconds: number) => void
  /** Auto-start was refused before real playback; never report it as started. */
  onBlocked?: () => void
}

export interface MediaPlaybackOptions {
  /** Playback speed with pitch preservation; 1 keeps the clip untouched. */
  rate?: number
  /** Only report onStart once the element really advances. */
  awaitStart?: boolean
}

export interface MediaSinkPosition {
  state: AudioSinkState
  paused: boolean
  currentTime: number
  duration: number
}

export interface MediaSinkDiagnostics {
  mode: AudioSinkMode
  state: AudioSinkState
  lastError: string | null
  clips: number
  recoveries: number
  /** Sample rate used for generated silence clips. */
  silenceRate: number
  /** Terminal events that belonged to a resource the element had moved off. */
  staleEvents: number
  /** Sessions that stopped advancing or were paused by the system. */
  stalls: number
  interrupted: boolean
  /** Distinct object URLs currently retained by the sink. */
  blobCount: number
  /** Encoded WAV bytes behind those object URLs. */
  blobBytes: number
  /** URLs deliberately kept alive for replay/resume. */
  liveCount: number
}

type PlaybackKind = 'speech' | 'gap' | 'keepalive'

interface PlaybackSession {
  id: number
  kind: PlaybackKind
  /** The exact src the element was pointed at for this session. */
  url: string
  /** Detaches this session's ended/error listeners on switch or settle. */
  detachTerminal: (() => void) | null
  handlers: MediaSinkHandlers | null
  settled: boolean
  started: boolean
  startLogged: boolean
  deferStart: boolean
  startReported: boolean
  requestedAt: number
  interrupted: boolean
  interrupts: number
  lastTime: number
  lastAdvanceAt: number
  startRetries: number
  stallRetries: number
  mediaRetries: number
}

// Silent clips used to use a fixed 8kHz rate while speech is 22.05/24kHz,
// forcing a decoder reconfiguration on every sentence boundary. Keep the
// silence on the same sample rate as the last speech clip.
const DEFAULT_SILENCE_RATE = 22050
const LOOP_SILENCE_MS = 1000
const CLIP_URL_LIMIT = 8
const GAP_URL_LIMIT = 24
export const START_PROBE_MS = 800
export const HIDDEN_START_PROBE_MS = 1800
const PROGRESS_PROBE_MS = 1000
const STALL_MS = 3000
const MAX_MEDIA_RETRIES = 2
const KEEPALIVE_FREQUENCY_HZ = 32
const KEEPALIVE_DBFS = -74
const KEEPALIVE_RETRY_MS = 300
/** Background retries cannot succeed without a gesture; foreground stops too. */
const MAX_KEEPALIVE_RETRIES = 5
// Keep the previous clip's url alive: a delayed decoder or event may still
// reference it, and revoking too early makes WebKit fail the load in the
// background.
const LIVE_URL_LIMIT = 3
const END_TOLERANCE_SEC = 0.05
/** Interruptions reported per clip before the caller has to restart it. */
const MAX_INTERRUPTS = 3

function isAbortError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: string }).name === 'AbortError'
  )
}

function describeBufferedRanges(element: HTMLMediaElement): string | null {
  try {
    const ranges = element.buffered
    if (!ranges || ranges.length === 0) return '0'
    const parts: string[] = []
    for (let index = 0; index < Math.min(ranges.length, 4); index += 1) {
      parts.push(
        `${ranges.start(index).toFixed(2)}-${ranges.end(index).toFixed(2)}`,
      )
    }
    return `${ranges.length}:${parts.join(',')}`
  } catch {
    return null
  }
}

function userGestureActive(): boolean | null {
  try {
    const activation = (
      navigator as Navigator & {
        userActivation?: { isActive?: boolean; hasBeenActive?: boolean }
      }
    ).userActivation
    if (!activation) return null
    return typeof activation.isActive === 'boolean'
      ? activation.isActive
      : null
  } catch {
    return null
  }
}

interface ReloadPlan {
  needsLoad: boolean
  reason: string | null
}

/**
 * iOS emits timeupdate/pause before the resource is decodable. A zero-time
 * element below HAVE_CURRENT_DATA has not started, so it cannot be treated as
 * a real playback interruption or as proof the clip is advancing.
 */
export function isStableMediaStart(element: HTMLMediaElement): boolean {
  return !(element.readyState < 2 && element.currentTime === 0)
}

export function createKeepAliveSamples(
  sampleRate: number,
  ms: number,
): Float32Array {
  const count = Math.max(1, Math.round((sampleRate * ms) / 1000))
  const cycles = Math.max(1, Math.round((KEEPALIVE_FREQUENCY_HZ * ms) / 1000))
  const amplitude = 10 ** (KEEPALIVE_DBFS / 20)
  const floor = 1 / 32767
  const samples = new Float32Array(count)
  for (let index = 0; index < count; index += 1) {
    const value =
      amplitude * Math.sin((2 * Math.PI * cycles * index) / count)
    samples[index] =
      Math.abs(value) < floor ? (value < 0 ? -floor : floor) : value
  }
  return samples
}

interface NavigationMedia {
  element: HTMLAudioElement
  url: string
  timer: number | null
}

let navigationMedia: NavigationMedia | null = null

function disposeNavigationMedia(): void {
  const shared = navigationMedia
  if (!shared) return
  navigationMedia = null
  if (shared.timer !== null) window.clearTimeout(shared.timer)
  try {
    shared.element.pause()
    shared.element.removeAttribute('src')
    shared.element.load()
  } catch {
    // Best-effort cleanup of a priming element that was never adopted.
  }
  shared.element.remove()
  URL.revokeObjectURL(shared.url)
}

function takeNavigationMediaElement(): HTMLAudioElement | null {
  const shared = navigationMedia
  if (!shared) return null
  navigationMedia = null
  if (shared.timer !== null) window.clearTimeout(shared.timer)
  const url = shared.url
  window.setTimeout(() => URL.revokeObjectURL(url), 5000)
  return shared.element
}

/**
 * Must run synchronously in the paste/continue click. Creates a short silent
 * media gesture that the reader's own sink adopts on the next screen.
 */
export function primeMediaForNavigation(): void {
  if (typeof document === 'undefined' || typeof Audio === 'undefined') return
  if (navigationMedia && document.body.contains(navigationMedia.element)) {
    void navigationMedia.element.play().catch(() => undefined)
    return
  }
  try {
    const rate = 22050
    const url = URL.createObjectURL(
      encodeWavBlob(new Float32Array(Math.round(rate * 0.08)), rate),
    )
    const element = document.createElement('audio')
    element.preload = 'auto'
    element.setAttribute('playsinline', '')
    element.setAttribute('webkit-playsinline', '')
    element.setAttribute('aria-hidden', 'true')
    element.tabIndex = -1
    element.style.cssText =
      'position:fixed;left:-2px;bottom:-2px;width:1px;height:1px;pointer-events:none;'
    element.src = url
    document.body.appendChild(element)
    void element.play().catch(() => undefined)
    const timer = window.setTimeout(disposeNavigationMedia, 12000)
    navigationMedia = { element, url, timer }
  } catch {
    // Navigation still works when a browser does not permit eager priming.
  }
}

export function cancelNavigationMedia(): void {
  disposeNavigationMedia()
}

/**
 * Plays synthesized speech through a hidden <audio> element. iOS keeps an
 * in-DOM playing element alive after the screen locks, while WebAudio and
 * timers are suspended or throttled, so this is the channel that carries the
 * reading chain in the background.
 *
 * The element is reused for every clip, so its events cannot be trusted to
 * belong to the clip that is currently loaded: a queued `ended` from the
 * previous sentence can arrive after the next src is already playing. Every
 * playback therefore binds its own ended/error listeners for the exact src it
 * loaded and detaches them as soon as the session is replaced or settled. A
 * late event from an old resource then has no listener to run, and a terminal
 * event is accepted only when the element confirms this session's resource
 * really finished or failed.
 */
export class MediaAudioSink {
  private element: HTMLAudioElement | null = null
  private mode: AudioSinkMode = 'media'
  private state: AudioSinkState = 'idle'
  private session: PlaybackSession | null = null
  private sessionSequence = 0
  /** Silent keep-alive clips cached per sample rate and reused across unlocks. */
  private readonly keepAliveUrls = new Map<number, string>()
  private lastEndedAt = 0
  private silenceRate = DEFAULT_SILENCE_RATE
  private readonly gapUrls = new Map<string, string>()
  private readonly clipUrls = new Map<AudioBuffer, string>()
  private readonly liveUrls: string[] = []
  private readonly urlBytes = new Map<string, number>()
  private lastError: string | null = null
  private probeTimer: number | null = null
  private keepAliveRetryTimer: number | null = null
  private keepAliveRetries = 0
  private recoveries = 0
  private staleEvents = 0
  private stalls = 0

  get diagnostics(): MediaSinkDiagnostics {
    const urls = new Set<string>([
      ...this.clipUrls.values(),
      ...this.gapUrls.values(),
      ...this.keepAliveUrls.values(),
      ...this.liveUrls,
    ])
    let blobBytes = 0
    for (const url of urls) blobBytes += this.urlBytes.get(url) ?? 0
    const live = new Set(this.liveUrls)
    if (this.session?.url) live.add(this.session.url)
    return {
      mode: this.mode,
      state: this.state,
      lastError: this.lastError,
      clips: this.clipUrls.size,
      recoveries: this.recoveries,
      silenceRate: this.silenceRate,
      staleEvents: this.staleEvents,
      stalls: this.stalls,
      interrupted: this.session?.interrupted ?? false,
      blobCount: urls.size,
      blobBytes,
      liveCount: live.size,
    }
  }

  get position(): MediaSinkPosition {
    const element = this.element
    return {
      state: this.state,
      paused: element ? element.paused : true,
      currentTime: element ? element.currentTime : 0,
      duration:
        element && Number.isFinite(element.duration) ? element.duration : 0,
    }
  }

  /**
   * Hidden pages cannot resume WebAudio without a gesture, so a channel that
   * was degraded while visible is restored only when the page is visible again
   * (or on the next tap).
   */
  restoreMedia(): void {
    this.keepAliveRetries = 0
    if (this.mode === 'media') {
      this.lastError = null
      return
    }
    const previousMode = this.mode
    this.mode = 'media'
    this.lastError = null
    flightRecorder.record('sink:restore-media', {
      previousMode,
      hidden: isDocumentHidden(),
      state: this.state,
    })
  }

  /**
   * Must run inside a user gesture; iOS only unlocks media playback there.
   * Hidden pages have no gesture and a failed attempt only starts a throttled
   * background retry loop, so hidden calls are logged and ignored.
   */
  unlock(source = 'unknown'): void {
    const element = this.ensureElement()
    if (!element) return
    // A rejected play() may just have been missing a gesture, so a fresh tap
    // gets another chance at the media channel.
    const previousMode = this.mode
    this.mode = 'media'
    this.lastError = null
    const hidden = isDocumentHidden()
    flightRecorder.record('sink:unlock', {
      caller: source,
      gestureActive: userGestureActive(),
      previousMode,
      state: this.state,
      hidden,
      paused: element.paused,
    })
    if (hidden) return
    // A new tap supersedes any pending keep-alive backoff and gives the fresh
    // attempt its own retry budget.
    this.resetKeepAliveRetry()
    if (this.state === 'idle') this.startKeepAlive()
  }

  /**
   * Clears stale speech or gap audio before the next sentence. The silent
   * keep-alive loop is left running on purpose: pausing it and calling play()
   * again within the same tap makes iOS drop the new clip, whereas swapping the
   * clip in over the running loop is the same path synthesized sentences use.
   */
  prepareSpeech(): void {
    const session = this.session
    if (!session) return
    if (session.kind === 'speech' || session.kind === 'gap') this.stop()
  }

  playBuffer(
    buffer: AudioBuffer,
    handlers: MediaSinkHandlers,
    options?: MediaPlaybackOptions,
  ): boolean {
    const element = this.ensureElement()
    if (!element || this.mode !== 'media') return false

    let url: string
    try {
      url = this.clipUrl(buffer)
    } catch (error) {
      if (options?.awaitStart) handlers.onBlocked?.()
      else handlers.onError?.('媒体播放通道出错，已切换到备用通道。')
      return true
    }
    this.silenceRate = buffer.sampleRate || this.silenceRate

    const session = this.begin('speech', url, handlers, options?.awaitStart === true)
    this.state = 'starting'

    try {
      element.loop = false
      this.applyRate(element, options?.rate)
      element.src = url
      this.play(session, element)
      if (session.deferStart) {
        this.armProbe(session, element)
      } else {
        handlers.onStart?.()
        this.armProbe(session, element)
      }
    } catch (error) {
      this.fail(session, error)
    }

    return true
  }

  playGap(ms: number, onEnd: () => void): boolean {
    const element = this.ensureElement()
    if (!element || this.mode !== 'media') return false
    if (!Number.isFinite(ms) || ms <= 0) return false

    let url: string
    try {
      url = this.gapUrl(ms)
    } catch (error) {
      this.markFallback(error)
      return false
    }

    const session = this.begin('gap', url, { onEnd })
    this.state = 'gap'

    try {
      element.loop = false
      this.applyRate(element, 1)
      element.src = url
      this.play(session, element)
      this.armProbe(session, element)
    } catch (error) {
      this.fail(session, error)
      return false
    }
    return true
  }

  /**
   * Holds the audio session with near-silent looping audio while the model
   * synthesizes or the next chapter renders.
   */
  startKeepAlive(): void {
    // A fresh request (a tap or a new wait) starts with a clean backoff.
    this.clearKeepAliveRetry()
    this.keepAliveRetries = 0
    this.startKeepAliveAttempt()
  }

  private startKeepAliveAttempt(): void {
    const element = this.ensureElement()
    if (!element || this.mode !== 'media') return
    if (this.session && this.session.kind !== 'keepalive') return
    if (this.state === 'keepalive' && !element.paused) return
    this.clearKeepAliveRetry()

    let url: string
    try {
      const cached = this.keepAliveUrls.get(this.silenceRate)
      if (cached) {
        url = cached
      } else {
        // Reuse one blob URL per sample rate for the whole session: repeating
        // revokeObjectURL and re-encoding inside every gesture/retry adds
        // latency and races decoders that still reference the old URL.
        url = this.keepAliveUrl(LOOP_SILENCE_MS)
        this.keepAliveUrls.set(this.silenceRate, url)
        flightRecorder.record('sink:keepalive-url', {
          silenceRate: this.silenceRate,
          hidden: isDocumentHidden(),
          previousKind: this.session?.kind ?? null,
          cached: false,
        })
      }
    } catch (error) {
      const failure = describeFailure(error)
      flightRecorder.record('sink:keepalive-url-failed', {
        hidden: isDocumentHidden(),
        error: failure.name,
        message: failure.message,
      })
      this.lastError = failure.message || '保活音频生成失败。'
      this.scheduleKeepAliveRetry()
      return
    }

    const session = this.begin('keepalive', url, null)
    this.state = 'keepalive'

    try {
      element.loop = true
      this.applyRate(element, 1)
      if (element.getAttribute('src') !== url) element.src = url
      this.play(session, element)
      this.armProbe(session, element)
    } catch (error) {
      this.fail(session, error)
    }
  }

  stop(reason = 'stop'): void {
    const session = this.session
    if (session) {
      session.settled = true
      this.detachTerminalEvents(session)
    }
    // Explicit lifecycle reasons are logged even after the session already
    // finished, which is how chapter end is told apart from a media-session
    // pause in the black box.
    if (session || (reason !== 'stop' && reason !== 'cancel')) {
      flightRecorder.record('sink:stop', {
        reason,
        kind: session?.kind ?? null,
        state: this.state,
        hidden: isDocumentHidden(),
        started: session?.started ?? null,
        currentTime: this.element?.currentTime ?? null,
      })
    }
    this.session = null
    this.state = 'idle'
    this.clearProbe()
    this.clearKeepAliveRetry()
    this.keepAliveRetries = 0
    this.pauseElement()
  }

  stopGap(): void {
    if (this.session?.kind === 'gap') this.stop()
  }

  /**
   * Revives a session the system suspended or that stopped advancing. Returns
   * false when there is nothing to resume or the element refuses to play, in
   * which case the caller has to restart the sentence.
   */
  resume(): boolean {
    const session = this.session
    const element = this.element
    if (!session || session.settled || !element) return false
    if (element.getAttribute('src') !== session.url) return false
    if (this.hasFinished(element, session)) {
      this.finish(session)
      return false
    }
    if (session.interrupts >= MAX_INTERRUPTS) return false
    if (!element.paused && !session.interrupted) return true

    session.interrupted = false
    session.lastAdvanceAt = Date.now()
    session.lastTime = element.currentTime
    try {
      this.play(session, element, true)
    } catch {
      this.reportInterrupt(session)
      return false
    }
    this.armProbe(session, element)
    return true
  }

  /** Jumps inside the active clip; used for next/previous inside a batch. */
  seek(seconds: number): boolean {
    const session = this.session
    const element = this.element
    if (!session || session.settled || !element) return false
    if (element.getAttribute('src') !== session.url) return false
    if (!Number.isFinite(seconds) || seconds < 0) return false

    const duration = Number.isFinite(element.duration) ? element.duration : 0
    const target = duration > 0 ? Math.min(seconds, duration) : seconds
    try {
      element.currentTime = target
    } catch {
      return false
    }
    session.lastTime = target
    session.lastAdvanceAt = Date.now()
    session.handlers?.onProgress?.(target)
    return true
  }

  /** Pre-encodes a synthesized clip so the next sentence starts without a wait. */
  warm(buffer: AudioBuffer): void {
    if (this.mode !== 'media') return
    try {
      this.clipUrl(buffer)
    } catch {
      // Encoding failures surface when the clip is actually played.
    }
  }

  clearClips(): void {
    for (const url of this.clipUrls.values()) {
      if (!this.isLive(url)) this.revokeUrl(url)
    }
    this.clipUrls.clear()
    for (let index = this.liveUrls.length - 1; index >= 0; index -= 1) {
      const url = this.liveUrls[index]!
      if (this.isRetainedOutsideClips(url)) continue
      this.revokeUrl(url)
      this.liveUrls.splice(index, 1)
    }
  }

  private isRetainedOutsideClips(url: string): boolean {
    return (
      url === this.session?.url ||
      Array.from(this.keepAliveUrls.values()).includes(url) ||
      Array.from(this.gapUrls.values()).includes(url)
    )
  }

  /** Drops one cached buffer without touching a live or retry-protected URL. */
  forget(buffer: AudioBuffer): void {
    const url = this.clipUrls.get(buffer)
    if (!url) return
    this.clipUrls.delete(buffer)
    if (!this.isLive(url)) this.revokeUrl(url)
  }

  release(): void {
    this.stop()
    this.clearKeepAliveRetry()
    this.keepAliveRetries = 0
    const element = this.element
    this.element = null
    if (element) {
      try {
        element.pause()
        element.removeAttribute('src')
        element.load()
      } catch {
        // A detached element may already be unloading.
      }
      element.remove()
    }
    this.clearClips()
    for (const url of this.gapUrls.values()) this.revokeUrl(url)
    this.gapUrls.clear()
    for (const url of this.keepAliveUrls.values()) this.revokeUrl(url)
    this.keepAliveUrls.clear()
    for (const url of this.liveUrls) this.revokeUrl(url)
    this.liveUrls.length = 0
    this.lastEndedAt = 0
    this.silenceRate = DEFAULT_SILENCE_RATE
  }

  private revokeUrl(url: string): void {
    URL.revokeObjectURL(url)
    this.urlBytes.delete(url)
  }

  private ensureElement(): HTMLAudioElement | null {
    if (this.element) return this.element
    const adopted = takeNavigationMediaElement()
    if (adopted) {
      adopted.addEventListener('timeupdate', this.handleTimeUpdate)
      this.element = adopted
      return adopted
    }
    if (typeof document === 'undefined' || typeof Audio === 'undefined') {
      this.mode = 'webaudio'
      return null
    }

    try {
      const element = document.createElement('audio')
      element.preload = 'auto'
      element.setAttribute('playsinline', '')
      element.setAttribute('webkit-playsinline', '')
      element.setAttribute('aria-hidden', 'true')
      element.tabIndex = -1
      element.volume = 1
      element.muted = false
      element.style.cssText =
        'position:fixed;left:-2px;bottom:-2px;width:1px;height:1px;pointer-events:none;'
      element.addEventListener('timeupdate', this.handleTimeUpdate)
      document.body.appendChild(element)
      this.element = element
      return element
    } catch {
      this.mode = 'webaudio'
      return null
    }
  }

  private begin(
    kind: PlaybackKind,
    url: string,
    handlers: MediaSinkHandlers | null,
    deferStart = false,
  ): PlaybackSession {
    const previous = this.session
    this.clearKeepAliveRetry()
    if (kind !== 'keepalive') this.keepAliveRetries = 0
    if (previous) {
      previous.settled = true
      this.detachTerminalEvents(previous)
    }
    this.clearProbe()

    const session: PlaybackSession = {
      id: ++this.sessionSequence,
      kind,
      url,
      detachTerminal: null,
      handlers,
      settled: false,
      started: false,
      startLogged: false,
      deferStart,
      startReported: false,
      requestedAt: Date.now(),
      interrupted: false,
      interrupts: 0,
      lastTime: 0,
      lastAdvanceAt: Date.now(),
      startRetries: 0,
      stallRetries: 0,
      mediaRetries: 0,
    }
    this.session = session
    this.rememberUrl(url)
    if (this.element) this.bindTerminalEvents(session, this.element)
    const currentSrc = this.element?.getAttribute('src') ?? null
    flightRecorder.record('sink:switch', {
      from: previous?.kind ?? null,
      to: kind,
      mode: this.mode,
      state: this.state,
      hidden: isDocumentHidden(),
      sameElement: Boolean(previous && this.element),
      srcChanged: currentSrc !== url,
      deferStart,
      ...(this.lastEndedAt > 0
        ? { sinceEndedMs: Math.max(0, Date.now() - this.lastEndedAt) }
        : {}),
    })
    return session
  }

  private play(
    session: PlaybackSession,
    element: HTMLAudioElement,
    keepPosition = false,
  ): void {
    const played = element.play()
    if (played && typeof played.catch === 'function') {
      played.catch((error: unknown) => {
        // AbortError only means a newer src or load() superseded this request,
        // which the session that owns the element now already accounts for.
        if (isAbortError(error)) return
        const failure = describeFailure(error)
        const media = describeMediaError(element.error)
        flightRecorder.record('sink:play-rejected', {
          kind: session.kind,
          keepPosition,
          error: failure.name,
          message: failure.message,
          mediaCode: media.code,
          mediaMessage: media.message,
          mode: this.mode,
          hidden: isDocumentHidden(),
          paused: element.paused,
          currentTime: element.currentTime,
          duration: Number.isFinite(element.duration) ? element.duration : null,
          readyState: element.readyState,
        })
        if (session.deferStart && !session.startReported) {
          this.blockStart(session, error)
          return
        }
        if (keepPosition) this.reportInterrupt(session)
        else if (
          isDocumentHidden() &&
          session.kind !== 'keepalive' &&
          this.retryMedia(session, element)
        ) {
          return
        } else this.fail(session, error)
      })
    }
  }

  /**
   * The element only ever holds one resource, so its own state — not the event
   * object — tells whether a terminal event belongs to the session.
   */
  private hasFinished(
    element: HTMLAudioElement,
    session: PlaybackSession,
  ): boolean {
    // A looping clip reaches its duration on every pass without ending.
    if (session.kind === 'keepalive') return false
    if (element.getAttribute('src') !== session.url) return false
    if (element.ended) return true
    const duration = element.duration
    return (
      Number.isFinite(duration) &&
      duration > 0 &&
      element.currentTime >= duration - END_TOLERANCE_SEC
    )
  }

  /**
   * Binds ended/error for one playback only. Both the session and its src are
   * captured in the closure: a shared listener reading `this.session` cannot
   * tell which resource produced a late event. Switching or settling detaches
   * these callbacks, so a queued event from an older clip cannot reach the
   * next session at all.
   */
  private bindTerminalEvents(
    session: PlaybackSession,
    element: HTMLAudioElement,
  ): void {
    const url = session.url
    const ended = (): void => {
      if (session.settled || this.session !== session) return
      const accepted =
        element.getAttribute('src') === url && this.hasFinished(element, session)
      flightRecorder.record('sink:ended', {
        kind: session.kind,
        accepted,
        hidden: isDocumentHidden(),
        currentTime: element.currentTime,
        duration: Number.isFinite(element.duration) ? element.duration : null,
      })
      if (!accepted) {
        // A queued `ended` from the resource the element was moved off.
        this.staleEvents += 1
        return
      }
      this.finish(session)
    }
    const error = (): void => {
      if (session.settled || this.session !== session) return
      if (element.getAttribute('src') !== url || !element.error) {
        this.staleEvents += 1
        return
      }
      const code = element.error.code
      const media = describeMediaError(element.error)
      flightRecorder.record('sink:media-error', {
        kind: session.kind,
        code,
        message: media.message,
        hidden: isDocumentHidden(),
        currentTime: element.currentTime,
        readyState: element.readyState,
        networkState: element.networkState,
      })
      this.fail(
        session,
        new Error(code ? `媒体音频加载失败（${code}）` : '媒体音频加载失败'),
      )
    }

    // pause is session-bound too: a queued pause from the previous resource
    // must not be read as the system suspending the next clip.
    const pause = (): void => this.handlePause(session, element)
    const loadingEvent = (kind: 'waiting' | 'stalled') => (): void => {
      if (session.settled || this.session !== session) return
      if (element.getAttribute('src') !== url) return
      flightRecorder.record(kind === 'waiting' ? 'sink:waiting' : 'sink:stalled', {
        kind: session.kind,
        hidden: isDocumentHidden(),
        started: session.started,
        currentTime: element.currentTime,
        readyState: element.readyState,
        networkState: element.networkState,
        bufferedRanges: describeBufferedRanges(element),
      })
    }
    const waiting = loadingEvent('waiting')
    const stalled = loadingEvent('stalled')

    const controller =
      typeof AbortController === 'function' ? new AbortController() : null
    const options: AddEventListenerOptions | undefined = controller
      ? { signal: controller.signal }
      : undefined
    element.addEventListener('ended', ended, options)
    element.addEventListener('error', error, options)
    element.addEventListener('pause', pause, options)
    element.addEventListener('waiting', waiting, options)
    element.addEventListener('stalled', stalled, options)
    // Older Safari ignores signal-aware addEventListener; removing explicitly
    // keeps the physical guarantee. Both operations are idempotent.
    session.detachTerminal = () => {
      controller?.abort()
      element.removeEventListener('ended', ended)
      element.removeEventListener('error', error)
      element.removeEventListener('pause', pause)
      element.removeEventListener('waiting', waiting)
      element.removeEventListener('stalled', stalled)
    }
  }

  private detachTerminalEvents(session: PlaybackSession): void {
    const detach = session.detachTerminal
    if (!detach) return
    session.detachTerminal = null
    detach()
  }

  private handlePause(session: PlaybackSession, element: HTMLAudioElement): void {
    if (session.settled || this.session !== session) return
    if (element.getAttribute('src') !== session.url) return
    if (this.hasFinished(element, session)) return
    // Only a clip that actually played can be interrupted: before that the
    // probe owns the session, and a queued pause from an earlier stop() must
    // not be read as the system suspending this clip.
    if (!session.started || !isStableMediaStart(element)) {
      flightRecorder.record('sink:pause', {
        ...this.scene(session),
        accepted: false,
        reason: session.started ? 'unstable' : 'not-started',
        readyState: element.readyState,
        currentTime: element.currentTime,
      })
      return
    }
    flightRecorder.record('sink:pause', {
      ...this.scene(session),
      accepted: true,
      reason: element.paused ? 'element-paused' : 'unknown',
    })
    this.reportInterrupt(session)
  }

  private markStarted(
    session: PlaybackSession,
    element: HTMLAudioElement,
  ): void {
    if (session.startLogged) return
    session.startLogged = true
    session.started = true
    if (this.session === session && session.kind !== 'keepalive') {
      this.state = session.kind === 'gap' ? 'gap' : 'playing'
    }
    if (session.deferStart && !session.startReported) {
      session.startReported = true
      session.handlers?.onStart?.()
    }
    if (session.kind === 'keepalive') {
      this.keepAliveRetries = 0
      this.clearKeepAliveRetry()
    }
    flightRecorder.record('sink:started', {
      kind: session.kind,
      latencyMs: Date.now() - session.requestedAt,
      hidden: isDocumentHidden(),
      currentTime: element.currentTime,
      duration: Number.isFinite(element.duration) ? element.duration : null,
      readyState: element.readyState,
    })
  }

  private readonly handleTimeUpdate = (): void => {
    const session = this.session
    const element = this.element
    if (!session || session.settled || !element) return
    if (element.getAttribute('src') !== session.url) return
    // currentTime always describes the resource loaded right now, so a late
    // timeupdate cannot report a foreign position. A zero-time event before
    // the resource is decodable is only a load notification, not playback.
    if (isStableMediaStart(element)) this.markStarted(session, element)
    session.lastTime = element.currentTime
    session.lastAdvanceAt = Date.now()
    if (session.interrupts > 0 || session.interrupted) {
      session.interrupts = 0
      session.interrupted = false
      flightRecorder.record('sink:interrupts-reset', {
        kind: session.kind,
        hidden: isDocumentHidden(),
      })
    }
    session.handlers?.onProgress?.(element.currentTime)
  }

  private finish(session: PlaybackSession): void {
    if (session.settled) return
    session.settled = true
    this.detachTerminalEvents(session)
    this.clearProbe()
    if (this.session === session) {
      this.session = null
      this.state = 'idle'
      this.lastEndedAt = Date.now()
    }
    if (session.kind === 'speech' || session.kind === 'gap') {
      session.handlers?.onEnd?.()
    }
  }

  /**
   * Decides whether a start retry must reload the resource instead of calling
   * play() again. WebKit can leave an element not-paused at HAVE_METADATA
   * (readyState 1, currentTime 0) after a background src swap; play() on that
   * state is a no-op. A local blob URL can be reloaded cheaply as soon as the
   * first retry proves it is stuck, while remote URLs get one more attempt.
   */
  private planReload(
    session: PlaybackSession,
    element: HTMLAudioElement,
    attempt: number,
  ): ReloadPlan {
    const mismatch = element.getAttribute('src') !== session.url
    const noSource = element.networkState === 3
    const isBlob = session.url.startsWith('blob:')
    const stuckAtMetadata =
      !element.paused &&
      element.currentTime === 0 &&
      element.readyState <= 1 &&
      !element.error
    const forceReload =
      stuckAtMetadata && (isBlob ? attempt >= 1 : attempt >= 2)
    let reason: string | null = null
    if (mismatch) reason = 'src-mismatch'
    else if (noSource) reason = 'network-no-source'
    else if (forceReload) reason = isBlob ? 'blob-stuck-metadata' : 'stuck-metadata'
    return { needsLoad: mismatch || noSource || forceReload, reason }
  }

  private retryMedia(
    session: PlaybackSession,
    element: HTMLAudioElement,
  ): boolean {
    if (session.settled || this.session !== session) return false
    if (session.mediaRetries >= MAX_MEDIA_RETRIES) return false
    session.mediaRetries += 1
    this.recoveries += 1
    const reloadPlan = this.planReload(
      session,
      element,
      Math.max(1, session.startRetries),
    )
    flightRecorder.record('sink:media-retry', {
      ...this.scene(session),
      attempt: session.mediaRetries,
      reloaded: reloadPlan.needsLoad,
      reloadReason: reloadPlan.reason,
    })
    this.clearProbe()
    try {
      // Reloading a resource the element already owns resets iOS's media
      // session and turns a recoverable play() rejection into NotAllowedError.
      // Only touch src/load when the source really changed, is unusable, or is
      // provably stuck at metadata.
      if (reloadPlan.needsLoad) {
        this.pauseElement()
        element.src = session.url
        element.load()
      }
      session.started = false
      session.startLogged = false
      session.requestedAt = Date.now()
      session.startRetries = 0
      session.stallRetries = 0
      session.lastTime = 0
      session.lastAdvanceAt = Date.now()
      this.state = session.kind === 'gap' ? 'gap' : 'starting'
      this.play(session, element)
      this.armProbe(session, element)
      return true
    } catch (error) {
      this.fail(session, error)
      return true
    }
  }

  private blockStart(session: PlaybackSession, error: unknown): void {
    if (session.settled || this.session !== session) return
    const failure = describeFailure(error)
    const scene = this.scene(session)
    this.clearProbe()
    session.settled = true
    this.detachTerminalEvents(session)
    this.session = null
    this.state = 'idle'
    this.resetKeepAliveRetry()
    this.lastError = failure.message || '自动播放未获允许。'
    this.pauseElement()
    flightRecorder.record('sink:autostart-blocked', {
      ...scene,
      error: failure.name,
      message: failure.message,
    })
    session.handlers?.onBlocked?.()
  }

  private fail(session: PlaybackSession, error: unknown): void {
    if (session.settled || this.session !== session) return
    if (session.deferStart && !session.startReported) {
      this.blockStart(session, error)
      return
    }

    const scene = this.scene(session)
    const failure = describeFailure(error)
    this.clearProbe()
    session.settled = true
    this.detachTerminalEvents(session)
    this.session = null
    this.state = 'idle'

    if (session.kind === 'keepalive') {
      flightRecorder.record('sink:keepalive-failed', {
        ...scene,
        error: failure.name,
        message: failure.message,
        retrySuppressed: isDocumentHidden(),
      })
      this.lastError = failure.message || '保活音频未能启动。'
      this.pauseElement()
      // Background keep-alive cannot recover without a gesture: a retry loop
      // there only burns throttled timers and repeats NotAllowedError.
      if (!isDocumentHidden()) this.scheduleKeepAliveRetry()
      return
    }

    if (isDocumentHidden()) {
      flightRecorder.record('sink:hidden-failed', {
        ...scene,
        error: failure.name,
        message: failure.message,
        fallbackSuppressed: true,
      })
      this.lastError = failure.message || '媒体音频未能启动。'
      this.pauseElement()
      if (session.kind === 'gap') session.handlers?.onEnd?.()
      else session.handlers?.onInterrupt?.()
      return
    }

    this.markFallback(error, scene)
    this.pauseElement()

    // A failed gap must not stall the chain; continue as if it finished.
    if (session.kind === 'gap') session.handlers?.onEnd?.()
    else if (session.kind === 'speech') {
      session.handlers?.onError?.('媒体播放通道出错，已切换到备用通道。')
    }
  }

  private scheduleKeepAliveRetry(): void {
    if (this.mode !== 'media') return
    if (isDocumentHidden()) {
      flightRecorder.record('sink:keepalive-retry-suppressed', {
        reason: 'hidden',
        retries: this.keepAliveRetries,
        hidden: true,
      })
      return
    }
    if (this.keepAliveRetryTimer !== null) return
    if (this.keepAliveRetries >= MAX_KEEPALIVE_RETRIES) {
      flightRecorder.record('sink:keepalive-retry-exhausted', {
        retries: this.keepAliveRetries,
        hidden: false,
      })
      return
    }
    this.keepAliveRetries += 1
    const delay = Math.min(2_000, KEEPALIVE_RETRY_MS * this.keepAliveRetries)
    flightRecorder.record('sink:keepalive-retry', {
      retries: this.keepAliveRetries,
      delayMs: delay,
      hidden: isDocumentHidden(),
    })
    this.keepAliveRetryTimer = window.setTimeout(() => {
      this.keepAliveRetryTimer = null
      if (this.mode !== 'media') return
      if (isDocumentHidden()) return
      if (this.session && this.session.kind !== 'keepalive') return
      if (this.state !== 'idle' && this.state !== 'keepalive') return
      this.startKeepAliveAttempt()
    }, delay)
  }

  private clearKeepAliveRetry(): void {
    if (this.keepAliveRetryTimer === null) return
    window.clearTimeout(this.keepAliveRetryTimer)
    this.keepAliveRetryTimer = null
  }

  /** Drops a pending keep-alive backoff and restores a fresh retry budget. */
  private resetKeepAliveRetry(): void {
    this.clearKeepAliveRetry()
    this.keepAliveRetries = 0
  }

  private reportInterrupt(session: PlaybackSession): void {
    if (session.settled) return
    const element = this.element
    const reason =
      session.kind === 'gap'
        ? 'gap-paused'
        : element?.paused
          ? 'element-paused'
          : 'stall'
    flightRecorder.record('sink:interrupt', {
      ...this.scene(session),
      reason,
      nextCount: session.interrupts + 1,
      willFinishGap: session.kind === 'gap',
    })
    // A pause that never finished must not hold the chain: the sentence gap is
    // already accounted for by the next clip.
    if (session.kind === 'gap') {
      this.finish(session)
      return
    }

    session.interrupts += 1
    if (!session.interrupted) {
      session.interrupted = true
      this.stalls += 1
    }
    this.clearProbe()
    if (session.kind === 'keepalive') {
      // A hidden page cannot restart keep-alive without a gesture; leave a
      // clean idle state for the next tap instead of scheduling blind retries.
      if (isDocumentHidden()) {
        this.stop('keepalive-interrupted-hidden')
        return
      }
      this.scheduleKeepAliveRetry()
      return
    }
    // Past the limit the caller has to rebuild the sentence instead of
    // retrying a media element that keeps refusing to play.
    if (session.interrupts > MAX_INTERRUPTS) return
    session.handlers?.onInterrupt?.()
  }

  private scene(
    session: PlaybackSession | null,
  ): Record<string, unknown> {
    const element = this.element
    return {
      kind: session?.kind ?? null,
      mode: this.mode,
      state: this.state,
      hidden: isDocumentHidden(),
      started: session?.started ?? null,
      startedLatencyMs: session
        ? Date.now() - session.requestedAt
        : null,
      interrupted: session?.interrupted ?? null,
      interrupts: session?.interrupts ?? null,
      startRetries: session?.startRetries ?? null,
      stallRetries: session?.stallRetries ?? null,
      paused: element ? element.paused : null,
      currentTime: element ? element.currentTime : null,
      duration:
        element && Number.isFinite(element.duration) ? element.duration : null,
      readyState: element?.readyState ?? null,
      networkState: element?.networkState ?? null,
      mediaCode: element?.error?.code ?? null,
      mediaMessage: element?.error?.message || null,
      sinceAdvanceMs: session ? Date.now() - session.lastAdvanceAt : null,
      stalls: this.stalls,
      recoveries: this.recoveries,
    }
  }

  private markFallback(error: unknown, scene?: Record<string, unknown>): void {
    const failure = describeFailure(error)
    const media = describeMediaError(this.element?.error)
    const detail = {
      fromMode: this.mode,
      error: failure.name,
      message: failure.message,
      mediaCode: media.code ?? (scene?.mediaCode as number | null | undefined) ?? null,
      mediaMessage:
        media.message ?? (scene?.mediaMessage as string | null | undefined) ?? null,
      hidden: isDocumentHidden(),
      ...scene,
    }
    if (isDocumentHidden()) {
      flightRecorder.record('sink:fallback-suppressed', detail)
      this.lastError =
        error instanceof Error && error.message
          ? error.message
          : '媒体元素播放失败。'
      return
    }
    flightRecorder.record('sink:fallback', detail)
    this.mode = 'webaudio'
    this.lastError =
      error instanceof Error && error.message
        ? error.message
        : '媒体元素播放失败。'
  }

  /**
   * iOS occasionally drops the play() issued right after a tap-resume: the
   * clip never starts and no event fires. A retry revives it — normally just
   * another play(), but an element stuck at HAVE_METADATA is reloaded once so
   * WebKit's decoder starts over — before handing the clip to WebAudio. The
   * same probe keeps watching afterwards, because a clip that started can
   * still freeze midway when the screen locks.
   */
  private armProbe(session: PlaybackSession, element: HTMLAudioElement): void {
    this.clearProbe()

    const tick = (): void => {
      this.probeTimer = null
      if (this.session !== session || session.settled) return

      const now = Date.now()
      const time = element.currentTime
      if (!element.paused && isStableMediaStart(element)) {
        this.markStarted(session, element)
      }

      if (this.hasFinished(element, session)) {
        // The ended event never made it back to JavaScript.
        this.finish(session)
        return
      }

      if (!session.started) {
        const maxStartRetries = isDocumentHidden() ? 2 : 1
        if (session.startRetries >= maxStartRetries) {
          flightRecorder.record('sink:start-timeout', {
            kind: session.kind,
            waitedMs: now - session.requestedAt,
            hidden: isDocumentHidden(),
            paused: element.paused,
            currentTime: time,
            readyState: element.readyState,
            networkState: element.networkState,
            mediaCode: element.error?.code ?? null,
          })
          if (
            isDocumentHidden() &&
            session.kind !== 'keepalive' &&
            this.retryMedia(session, element)
          ) {
            return
          }
          this.fail(session, new Error('媒体音频未能启动。'))
          return
        }
        session.startRetries += 1
        this.recoveries += 1
        const reloadPlan = this.planReload(
          session,
          element,
          session.startRetries,
        )
        const isBlob = session.url.startsWith('blob:')
        const networkState = element.networkState
        const bufferedRanges = describeBufferedRanges(element)
        let reloaded = false
        try {
          if (reloadPlan.needsLoad) {
            this.pauseElement()
            element.src = session.url
            element.load()
            reloaded = true
          }
          flightRecorder.record('sink:start-retry', {
            kind: session.kind,
            attempt: session.startRetries,
            waitedMs: now - session.requestedAt,
            hidden: isDocumentHidden(),
            paused: element.paused,
            currentTime: time,
            readyState: element.readyState,
            networkState,
            isBlob,
            mediaCode: element.error?.code ?? null,
            bufferedRanges,
            reloaded,
            reloadReason: reloadPlan.reason,
          })
          this.play(session, element)
        } catch (error) {
          this.fail(session, error)
          return
        }
        this.probeTimer = window.setTimeout(
          tick,
          isDocumentHidden() ? HIDDEN_START_PROBE_MS : START_PROBE_MS,
        )
        return
      }

      if (time !== session.lastTime) {
        session.lastTime = time
        session.lastAdvanceAt = now
        if (session.interrupts > 0 || session.interrupted) {
          session.interrupts = 0
          session.interrupted = false
          flightRecorder.record('sink:interrupts-reset', {
            kind: session.kind,
            hidden: isDocumentHidden(),
          })
        }
        session.handlers?.onProgress?.(time)
      }

      if (element.paused || now - session.lastAdvanceAt >= STALL_MS) {
        if (session.stallRetries < 1) {
          session.stallRetries += 1
          this.recoveries += 1
          flightRecorder.record('sink:stall-retry', {
            kind: session.kind,
            hidden: isDocumentHidden(),
            paused: element.paused,
            currentTime: time,
            sinceAdvanceMs: now - session.lastAdvanceAt,
            readyState: element.readyState,
          })
          session.lastAdvanceAt = now
          try {
            // Keep the position: reloading the src would replay the sentence.
            this.play(session, element, true)
          } catch {
            this.reportInterrupt(session)
            return
          }
          this.probeTimer = window.setTimeout(tick, PROGRESS_PROBE_MS)
          return
        }
        this.reportInterrupt(session)
        return
      }

      this.probeTimer = window.setTimeout(tick, PROGRESS_PROBE_MS)
    }

    this.probeTimer = window.setTimeout(
      tick,
      isDocumentHidden() ? HIDDEN_START_PROBE_MS : START_PROBE_MS,
    )
  }

  private clearProbe(): void {
    if (this.probeTimer === null) return
    window.clearTimeout(this.probeTimer)
    this.probeTimer = null
  }

  private applyRate(element: HTMLAudioElement, rate: number | undefined): void {
    const value = rate && Number.isFinite(rate) && rate > 0 ? rate : 1
    // The load algorithm resets playbackRate to defaultPlaybackRate, so both
    // must be set before the new src is assigned.
    element.defaultPlaybackRate = value
    element.playbackRate = value
    const pitched = element as HTMLAudioElement & {
      preservesPitch?: boolean
      webkitPreservesPitch?: boolean
    }
    if ('preservesPitch' in pitched) pitched.preservesPitch = true
    pitched.webkitPreservesPitch = true
  }

  private pauseElement(): void {
    try {
      this.element?.pause()
    } catch {
      // Ignore an element that is already shutting down.
    }
  }

  private rememberUrl(url: string): void {
    const index = this.liveUrls.indexOf(url)
    if (index >= 0) this.liveUrls.splice(index, 1)
    this.liveUrls.push(url)
    while (this.liveUrls.length > LIVE_URL_LIMIT) {
      const removed = this.liveUrls.shift()
      if (removed && !this.isReferenced(removed)) this.revokeUrl(removed)
    }
  }

  private isReferenced(url: string): boolean {
    return (
      url === this.session?.url ||
      Array.from(this.keepAliveUrls.values()).includes(url) ||
      Array.from(this.clipUrls.values()).includes(url) ||
      Array.from(this.gapUrls.values()).includes(url)
    )
  }

  private isLive(url: string): boolean {
    return url === this.session?.url || this.liveUrls.includes(url)
  }

  private clipUrl(buffer: AudioBuffer): string {
    const existing = this.clipUrls.get(buffer)
    if (existing) {
      this.clipUrls.delete(buffer)
      this.clipUrls.set(buffer, existing)
      return existing
    }

    const blob = encodeWavBlob(buffer.getChannelData(0), buffer.sampleRate)
    const url = this.objectUrl(blob)
    this.clipUrls.set(buffer, url)
    while (this.clipUrls.size > CLIP_URL_LIMIT) {
      const oldest = this.clipUrls.keys().next().value
      if (oldest === undefined) break
      const stale = this.clipUrls.get(oldest)!
      this.clipUrls.delete(oldest)
      if (!this.isLive(stale)) this.revokeUrl(stale)
    }
    return url
  }

  private gapUrl(ms: number): string {
    const duration = Math.max(1, Math.round(ms / 10) * 10)
    // The cache key must include the sample rate: the same 210ms gap encoded
    // at 22.05kHz and 24kHz is a different WAV.
    const key = `${this.silenceRate}:${duration}`
    const existing = this.gapUrls.get(key)
    if (existing) {
      this.gapUrls.delete(key)
      this.gapUrls.set(key, existing)
      return existing
    }

    const url = this.silenceUrl(duration)
    this.gapUrls.set(key, url)
    while (this.gapUrls.size > GAP_URL_LIMIT) {
      const oldest = this.gapUrls.keys().next().value
      if (oldest === undefined) break
      const stale = this.gapUrls.get(oldest)!
      this.gapUrls.delete(oldest)
      if (!this.isLive(stale)) this.revokeUrl(stale)
    }
    return url
  }

  private silenceUrl(ms: number): string {
    const rate = this.silenceRate
    const sampleCount = Math.max(1, Math.round((rate * ms) / 1000))
    return this.objectUrl(encodeWavBlob(new Float32Array(sampleCount), rate))
  }

  private keepAliveUrl(ms: number): string {
    const rate = this.silenceRate
    return this.objectUrl(encodeWavBlob(createKeepAliveSamples(rate, ms), rate))
  }

  private objectUrl(blob: Blob): string {
    const url = URL.createObjectURL(blob)
    this.urlBytes.set(url, blob.size)
    return url
  }
}
