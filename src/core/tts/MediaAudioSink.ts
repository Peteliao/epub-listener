import { encodeWavBlob } from './wav'

export type AudioSinkMode = 'media' | 'webaudio'
export type AudioSinkState = 'idle' | 'keepalive' | 'playing' | 'gap'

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
}

export interface MediaPlaybackOptions {
  /** Playback speed with pitch preservation; 1 keeps the clip untouched. */
  rate?: number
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
  interrupted: boolean
  interrupts: number
  lastTime: number
  lastAdvanceAt: number
  startRetries: number
  stallRetries: number
}

// Silent clips used to use a fixed 8kHz rate while speech is 22.05/24kHz,
// forcing a decoder reconfiguration on every sentence boundary. Keep the
// silence on the same sample rate as the last speech clip.
const DEFAULT_SILENCE_RATE = 22050
const LOOP_SILENCE_MS = 1000
const CLIP_URL_LIMIT = 8
const GAP_URL_LIMIT = 24
const START_PROBE_MS = 500
const PROGRESS_PROBE_MS = 1000
const STALL_MS = 3000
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
  private loopUrl: string | null = null
  private loopRate = 0
  private silenceRate = DEFAULT_SILENCE_RATE
  private readonly staleLoopUrls: string[] = []
  private readonly gapUrls = new Map<string, string>()
  private readonly clipUrls = new Map<AudioBuffer, string>()
  private readonly liveUrls: string[] = []
  private lastError: string | null = null
  private probeTimer: number | null = null
  private recoveries = 0
  private staleEvents = 0
  private stalls = 0

  get diagnostics(): MediaSinkDiagnostics {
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

  /** Must run inside a user gesture; iOS only unlocks media playback there. */
  unlock(): void {
    const element = this.ensureElement()
    if (!element) return
    // A rejected play() may just have been missing a gesture, so a fresh tap
    // gets another chance at the media channel.
    this.mode = 'media'
    this.lastError = null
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
      this.markFallback(error)
      handlers.onError?.('媒体播放通道出错，已切换到备用通道。')
      return true
    }
    this.silenceRate = buffer.sampleRate || this.silenceRate

    const session = this.begin('speech', url, handlers)
    this.state = 'playing'

    try {
      element.loop = false
      this.applyRate(element, options?.rate)
      element.src = url
      this.play(session, element)
      handlers.onStart?.()
      this.armProbe(session, element)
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
    const element = this.ensureElement()
    if (!element || this.mode !== 'media') return
    if (this.session && this.session.kind !== 'keepalive') return
    if (this.state === 'keepalive' && !element.paused) return

    try {
      if (!this.loopUrl || this.loopRate !== this.silenceRate) {
        if (this.loopUrl) this.staleLoopUrls.push(this.loopUrl)
        this.loopUrl = this.silenceUrl(LOOP_SILENCE_MS)
        this.loopRate = this.silenceRate
      }
    } catch (error) {
      this.markFallback(error)
      return
    }

    const url = this.loopUrl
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

  stop(): void {
    const session = this.session
    if (session) {
      session.settled = true
      this.detachTerminalEvents(session)
    }
    this.session = null
    this.state = 'idle'
    this.clearProbe()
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
      if (!this.isLive(url)) URL.revokeObjectURL(url)
    }
    this.clipUrls.clear()
  }

  release(): void {
    this.stop()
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
    for (const url of this.gapUrls.values()) URL.revokeObjectURL(url)
    this.gapUrls.clear()
    if (this.loopUrl) {
      URL.revokeObjectURL(this.loopUrl)
      this.loopUrl = null
    }
    for (const url of this.staleLoopUrls) URL.revokeObjectURL(url)
    this.staleLoopUrls.length = 0
    this.liveUrls.length = 0
    this.loopRate = 0
    this.silenceRate = DEFAULT_SILENCE_RATE
  }

  private ensureElement(): HTMLAudioElement | null {
    if (this.element) return this.element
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
      element.addEventListener('pause', this.handlePause)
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
  ): PlaybackSession {
    const previous = this.session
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
      interrupted: false,
      interrupts: 0,
      lastTime: 0,
      lastAdvanceAt: Date.now(),
      startRetries: 0,
      stallRetries: 0,
    }
    this.session = session
    this.rememberUrl(url)
    if (this.element) this.bindTerminalEvents(session, this.element)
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
        if (keepPosition) this.reportInterrupt(session)
        else this.fail(session, error)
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
      if (
        element.getAttribute('src') !== url ||
        !this.hasFinished(element, session)
      ) {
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
      this.fail(
        session,
        new Error(code ? `媒体音频加载失败（${code}）` : '媒体音频加载失败'),
      )
    }

    const controller =
      typeof AbortController === 'function' ? new AbortController() : null
    const options: AddEventListenerOptions | undefined = controller
      ? { signal: controller.signal }
      : undefined
    element.addEventListener('ended', ended, options)
    element.addEventListener('error', error, options)
    // Older Safari ignores signal-aware addEventListener; removing explicitly
    // keeps the physical guarantee. Both operations are idempotent.
    session.detachTerminal = () => {
      controller?.abort()
      element.removeEventListener('ended', ended)
      element.removeEventListener('error', error)
    }
  }

  private detachTerminalEvents(session: PlaybackSession): void {
    const detach = session.detachTerminal
    if (!detach) return
    session.detachTerminal = null
    detach()
  }

  private readonly handlePause = (): void => {
    const session = this.session
    const element = this.element
    if (!session || session.settled || !element) return
    if (element.getAttribute('src') !== session.url) return
    if (this.hasFinished(element, session)) return
    // Only a clip that actually played can be interrupted: before that the
    // probe owns the session, and a queued pause from an earlier stop() must
    // not be read as the system suspending this clip.
    if (!session.started) return
    this.reportInterrupt(session)
  }

  private readonly handleTimeUpdate = (): void => {
    const session = this.session
    const element = this.element
    if (!session || session.settled || !element) return
    if (element.getAttribute('src') !== session.url) return
    // currentTime always describes the resource loaded right now, so a late
    // timeupdate cannot report a foreign position.
    session.started = true
    session.lastTime = element.currentTime
    session.lastAdvanceAt = Date.now()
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
    }
    if (session.kind === 'speech' || session.kind === 'gap') {
      session.handlers?.onEnd?.()
    }
  }

  private fail(session: PlaybackSession, error: unknown): void {
    if (session.settled || this.session !== session) return

    this.clearProbe()
    session.settled = true
    this.detachTerminalEvents(session)
    this.session = null
    this.state = 'idle'
    this.markFallback(error)
    this.pauseElement()

    // A failed gap must not stall the chain; continue as if it finished.
    if (session.kind === 'gap') session.handlers?.onEnd?.()
    else if (session.kind === 'speech') {
      session.handlers?.onError?.('媒体播放通道出错，已切换到备用通道。')
    }
  }

  private reportInterrupt(session: PlaybackSession): void {
    if (session.settled) return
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
    // Past the limit the caller has to rebuild the sentence instead of
    // retrying a media element that keeps refusing to play.
    if (session.interrupts > MAX_INTERRUPTS) return
    session.handlers?.onInterrupt?.()
  }

  private markFallback(error: unknown): void {
    this.mode = 'webaudio'
    this.lastError =
      error instanceof Error && error.message
        ? error.message
        : '媒体元素播放失败。'
  }

  /**
   * iOS occasionally drops the play() issued right after a tap-resume: the
   * clip never starts and no event fires. A pause + reload + play cycle
   * revives it — the same thing a second tap on play does — so retry once
   * before handing the clip to the WebAudio fallback. The same probe keeps
   * watching afterwards, because a clip that started can still freeze midway
   * when the screen locks.
   */
  private armProbe(session: PlaybackSession, element: HTMLAudioElement): void {
    this.clearProbe()

    const tick = (): void => {
      this.probeTimer = null
      if (this.session !== session || session.settled) return

      const now = Date.now()
      const time = element.currentTime
      if (!element.paused && time > 0) session.started = true

      if (this.hasFinished(element, session)) {
        // The ended event never made it back to JavaScript.
        this.finish(session)
        return
      }

      if (!session.started) {
        if (session.startRetries >= 1) {
          this.fail(session, new Error('媒体音频未能启动。'))
          return
        }
        session.startRetries += 1
        this.recoveries += 1
        try {
          this.pauseElement()
          element.src = session.url
          element.load()
          this.play(session, element)
        } catch (error) {
          this.fail(session, error)
          return
        }
        this.probeTimer = window.setTimeout(tick, START_PROBE_MS)
        return
      }

      if (time !== session.lastTime) {
        session.lastTime = time
        session.lastAdvanceAt = now
        session.handlers?.onProgress?.(time)
      }

      if (element.paused || now - session.lastAdvanceAt >= STALL_MS) {
        if (session.stallRetries < 1) {
          session.stallRetries += 1
          this.recoveries += 1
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

    this.probeTimer = window.setTimeout(tick, START_PROBE_MS)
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
    while (this.liveUrls.length > LIVE_URL_LIMIT) this.liveUrls.shift()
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

    const url = URL.createObjectURL(
      encodeWavBlob(buffer.getChannelData(0), buffer.sampleRate),
    )
    this.clipUrls.set(buffer, url)
    while (this.clipUrls.size > CLIP_URL_LIMIT) {
      const oldest = this.clipUrls.keys().next().value
      if (oldest === undefined) break
      const stale = this.clipUrls.get(oldest)!
      this.clipUrls.delete(oldest)
      if (!this.isLive(stale)) URL.revokeObjectURL(stale)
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
      if (!this.isLive(stale)) URL.revokeObjectURL(stale)
    }
    return url
  }

  private silenceUrl(ms: number): string {
    const rate = this.silenceRate
    const sampleCount = Math.max(1, Math.round((rate * ms) / 1000))
    return URL.createObjectURL(
      encodeWavBlob(new Float32Array(sampleCount), rate),
    )
  }
}
