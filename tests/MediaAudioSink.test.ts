import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  MediaAudioSink,
  START_PROBE_MS,
  cancelNavigationMedia,
  createKeepAliveSamples,
  primeMediaForNavigation,
} from '../src/core/tts/MediaAudioSink'
import { flightRecorder } from '../src/core/system/FlightRecorder'

let urlSeq = 0

interface FakeMedia {
  ended: boolean
  currentTime: number
  duration: number
  paused: boolean
  error: MediaError | null
}

const states = new WeakMap<HTMLAudioElement, FakeMedia>()

function fakeBuffer(): AudioBuffer {
  const sampleRate = 8000
  const samples = new Float32Array(sampleRate / 2)
  return {
    sampleRate,
    length: samples.length,
    duration: 0.5,
    getChannelData: () => samples,
  } as unknown as AudioBuffer
}

function element(): HTMLAudioElement {
  const found = document.querySelector('audio')
  if (!found) throw new Error('audio element missing')
  return found
}

/** Drives the element state the sink reads; jsdom keeps these at defaults. */
function media(audio: HTMLAudioElement): FakeMedia {
  let state = states.get(audio)
  if (state) return state
  state = {
    ended: false,
    currentTime: 0,
    duration: 0.5,
    paused: true,
    error: null,
  }
  states.set(audio, state)
  Object.defineProperty(audio, 'ended', {
    configurable: true,
    get: () => state!.ended,
  })
  Object.defineProperty(audio, 'currentTime', {
    configurable: true,
    get: () => state!.currentTime,
    set: (value: number) => {
      state!.currentTime = value
    },
  })
  Object.defineProperty(audio, 'duration', {
    configurable: true,
    get: () => state!.duration,
  })
  Object.defineProperty(audio, 'paused', {
    configurable: true,
    get: () => state!.paused,
  })
  Object.defineProperty(audio, 'error', {
    configurable: true,
    get: () => state!.error,
  })
  return state
}

function setReadyState(audio: HTMLAudioElement, readyState: number): void {
  Object.defineProperty(audio, 'readyState', {
    configurable: true,
    get: () => readyState,
  })
}

/** Starts the clip that is loaded right now. */
function startClip(audio: HTMLAudioElement, seconds = 0.2): void {
  const state = media(audio)
  state.paused = false
  state.currentTime = seconds
  audio.dispatchEvent(new Event('timeupdate'))
}

/** What a browser does when the loaded resource plays to its end. */
function finishClip(audio: HTMLAudioElement): void {
  const state = media(audio)
  state.currentTime = state.duration
  state.ended = true
  audio.dispatchEvent(new Event('ended'))
}

/** Terminal callbacks the sink bound for the sessions seen by a spy. */
function terminalListeners(
  audio: HTMLAudioElement,
  type: 'ended' | 'error' | 'pause',
) {
  return vi.mocked(audio.addEventListener).mock.calls
    .filter((call) => call[0] === type)
    .map((call) => call[1] as EventListener)
}

describe('MediaAudioSink', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
    urlSeq = 0
    ;(
      URL as unknown as { createObjectURL: (blob: Blob) => string }
    ).createObjectURL = vi.fn(() => `blob:test-${++urlSeq}`)
    ;(
      URL as unknown as { revokeObjectURL: (url: string) => void }
    ).revokeObjectURL = vi.fn()
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function (
      this: HTMLAudioElement,
    ) {
      media(this).paused = false
      return Promise.resolve()
    })
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function (
      this: HTMLAudioElement,
    ) {
      media(this).paused = true
      this.dispatchEvent(new Event('pause'))
    })
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('primes a looped keep-alive element inside the start gesture', () => {
    const sink = new MediaAudioSink()
    sink.unlock()

    const audio = element()
    expect(audio.loop).toBe(true)
    expect(audio.muted).toBe(false)
    expect(audio.volume).toBe(1)
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1)
    expect(sink.diagnostics).toMatchObject({
      mode: 'media',
      state: 'keepalive',
    })
  })

  it('hands the keep-alive loop over to the next clip without pausing', () => {
    const sink = new MediaAudioSink()
    sink.unlock()
    sink.prepareSpeech()

    const onStart = vi.fn()
    expect(sink.playBuffer(fakeBuffer(), { onStart })).toBe(true)

    expect(HTMLMediaElement.prototype.pause).not.toHaveBeenCalled()
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(2)
    expect(onStart).toHaveBeenCalledTimes(1)
    expect(sink.diagnostics).toMatchObject({ mode: 'media', state: 'starting' })

    sink.stop()
  })

  it('stops a stale sentence before the next one is prepared', () => {
    const sink = new MediaAudioSink()
    sink.unlock()
    const onEnd = vi.fn()
    sink.playBuffer(fakeBuffer(), { onEnd })

    sink.prepareSpeech()

    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledTimes(1)
    expect(sink.diagnostics.state).toBe('idle')
    element().dispatchEvent(new Event('ended'))
    expect(onEnd).not.toHaveBeenCalled()
  })

  it('stops a sentence gap when speech takes over', () => {
    const sink = new MediaAudioSink()
    sink.unlock()
    const onEnd = vi.fn()
    sink.playGap(120, onEnd)

    sink.prepareSpeech()

    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledTimes(1)
    expect(sink.diagnostics.state).toBe('idle')
    element().dispatchEvent(new Event('ended'))
    expect(onEnd).not.toHaveBeenCalled()
  })

  it('plays a clip synchronously and reports its end', () => {
    const sink = new MediaAudioSink()
    sink.unlock()

    const onStart = vi.fn()
    const onEnd = vi.fn()
    expect(sink.playBuffer(fakeBuffer(), { onStart, onEnd })).toBe(true)

    expect(onStart).toHaveBeenCalledTimes(1)
    expect(element().loop).toBe(false)
    expect(sink.diagnostics.state).toBe('starting')

    finishClip(element())
    expect(onEnd).toHaveBeenCalledTimes(1)
    expect(sink.diagnostics.state).toBe('idle')
  })

  it('applies a playback rate to speech and resets it for silence', () => {
    const sink = new MediaAudioSink()
    sink.unlock()

    expect(sink.playBuffer(fakeBuffer(), {}, { rate: 1.2 })).toBe(true)
    const audio = element()
    expect(audio.defaultPlaybackRate).toBe(1.2)
    expect(audio.playbackRate).toBe(1.2)

    sink.playGap(120, () => {})
    expect(audio.defaultPlaybackRate).toBe(1)
    expect(audio.playbackRate).toBe(1)
  })

  it('plays an exact-length silence between sentences', () => {
    const sink = new MediaAudioSink()
    sink.unlock()

    const onEnd = vi.fn()
    expect(sink.playGap(120, onEnd)).toBe(true)
    expect(sink.diagnostics.state).toBe('gap')

    finishClip(element())
    expect(onEnd).toHaveBeenCalledTimes(1)
  })

  it('drops a pending gap callback when the gap is cancelled', () => {
    const sink = new MediaAudioSink()
    sink.unlock()

    const onEnd = vi.fn()
    sink.playGap(200, onEnd)
    sink.stopGap()
    element().dispatchEvent(new Event('ended'))

    expect(onEnd).not.toHaveBeenCalled()
    expect(sink.diagnostics.state).toBe('idle')
  })

  it('falls back to WebAudio when a visible speech clip rejects playback', async () => {
    const sink = new MediaAudioSink()
    sink.unlock()
    sink.prepareSpeech()
    vi.mocked(HTMLMediaElement.prototype.play).mockRejectedValueOnce(
      new Error('blocked'),
    )

    sink.playBuffer(fakeBuffer(), {})
    await vi.waitFor(() => {
      expect(sink.diagnostics.mode).toBe('webaudio')
    })
    expect(sink.diagnostics.lastError).toBe('blocked')
  })

  it('continues the chain when a gap cannot play', async () => {
    const sink = new MediaAudioSink()
    sink.unlock()
    vi.mocked(HTMLMediaElement.prototype.play).mockRejectedValueOnce(
      new Error('gap-blocked'),
    )

    const onEnd = vi.fn()
    expect(sink.playGap(150, onEnd)).toBe(true)
    await vi.waitFor(() => {
      expect(onEnd).toHaveBeenCalledTimes(1)
    })
    expect(sink.diagnostics.mode).toBe('webaudio')
  })

  it('reports speech playback failures so the driver can use WebAudio', async () => {
    const sink = new MediaAudioSink()
    sink.unlock()
    vi.mocked(HTMLMediaElement.prototype.play).mockRejectedValueOnce(
      new Error('speech-blocked'),
    )

    const onError = vi.fn()
    sink.playBuffer(fakeBuffer(), { onError })
    await vi.waitFor(() => {
      expect(onError).toHaveBeenCalledTimes(1)
    })
  })

  it('ignores a play() aborted by the next clip', async () => {
    const sink = new MediaAudioSink()
    sink.unlock()

    let rejectFirst: ((error: unknown) => void) | undefined
    vi.mocked(HTMLMediaElement.prototype.play).mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectFirst = reject
        }),
    )

    const onError = vi.fn()
    sink.playBuffer(fakeBuffer(), { onError })
    sink.playBuffer(fakeBuffer(), { onError })
    ;(rejectFirst as ((error: unknown) => void) | undefined)?.(
      Object.assign(new Error('aborted'), { name: 'AbortError' }),
    )
    await Promise.resolve()

    expect(onError).not.toHaveBeenCalled()
    expect(sink.diagnostics.mode).toBe('media')
  })

  it('ignores an ended event left over from the previous clip', () => {
    const sink = new MediaAudioSink()
    sink.unlock()

    const firstEnd = vi.fn()
    sink.playBuffer(fakeBuffer(), { onEnd: firstEnd })
    const secondEnd = vi.fn()
    sink.playBuffer(fakeBuffer(), { onEnd: secondEnd })

    const audio = element()
    startClip(audio, 0.2)
    // The previous clip's ended was already queued when the src was swapped.
    audio.dispatchEvent(new Event('ended'))

    expect(firstEnd).not.toHaveBeenCalled()
    expect(secondEnd).not.toHaveBeenCalled()
    expect(sink.diagnostics.staleEvents).toBe(1)
    expect(sink.diagnostics.state).toBe('playing')

    finishClip(audio)
    expect(secondEnd).toHaveBeenCalledTimes(1)
    expect(sink.diagnostics.staleEvents).toBe(1)
  })

  it('ignores an error event left over from the previous clip', () => {
    const sink = new MediaAudioSink()
    sink.unlock()

    const firstError = vi.fn()
    sink.playBuffer(fakeBuffer(), { onError: firstError })
    const onError = vi.fn()
    sink.playBuffer(fakeBuffer(), { onError })

    const audio = element()
    startClip(audio, 0.2)
    audio.dispatchEvent(new Event('error'))

    expect(firstError).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
    expect(sink.diagnostics.staleEvents).toBe(1)
    expect(sink.diagnostics.mode).toBe('media')

    media(audio).error = { code: 3 } as MediaError
    audio.dispatchEvent(new Event('error'))
    expect(onError).toHaveBeenCalledTimes(1)
    expect(sink.diagnostics.mode).toBe('webaudio')
  })

  it('ignores a second ended event for the same clip', () => {
    const sink = new MediaAudioSink()
    sink.unlock()

    const onEnd = vi.fn()
    sink.playBuffer(fakeBuffer(), { onEnd })

    const audio = element()
    finishClip(audio)
    finishClip(audio)

    expect(onEnd).toHaveBeenCalledTimes(1)
  })

  it('旧 ended 在新 speech 开始后延迟到达时无法触发回调', () => {
    const sink = new MediaAudioSink()
    sink.unlock()
    const audio = element()
    vi.spyOn(audio, 'addEventListener')
    const remove = vi.spyOn(audio, 'removeEventListener')
    const abort = vi.spyOn(AbortController.prototype, 'abort')

    const firstEnd = vi.fn()
    sink.playBuffer(fakeBuffer(), { onEnd: firstEnd })
    const oldEnded = terminalListeners(audio, 'ended')[0]

    const secondEnd = vi.fn()
    sink.playBuffer(fakeBuffer(), { onEnd: secondEnd })

    // 每次播放各自绑定，切源时旧会话的监听器必须物理注销。
    expect(terminalListeners(audio, 'ended')).toHaveLength(2)
    expect(remove).toHaveBeenCalledWith('ended', oldEnded)
    // keepalive → 第一段 speech → 第二段 speech，两次切换各注销一次。
    expect(abort).toHaveBeenCalledTimes(2)
    // 旧资源排队的回调即使此时才送达，也找不到属于它的监听器。
    oldEnded(new Event('ended'))
    expect(firstEnd).not.toHaveBeenCalled()
    expect(secondEnd).not.toHaveBeenCalled()
    expect(sink.diagnostics.state).toBe('starting')

    startClip(audio, 0.2)
    finishClip(audio)
    expect(secondEnd).toHaveBeenCalledTimes(1)
    expect(firstEnd).not.toHaveBeenCalled()
  })

  it('旧 error 在新 speech 开始后延迟到达时无法触发回调', () => {
    const sink = new MediaAudioSink()
    sink.unlock()
    const audio = element()
    vi.spyOn(audio, 'addEventListener')
    const remove = vi.spyOn(audio, 'removeEventListener')

    const firstError = vi.fn()
    sink.playBuffer(fakeBuffer(), { onError: firstError })
    const oldError = terminalListeners(audio, 'error')[0]

    const secondError = vi.fn()
    sink.playBuffer(fakeBuffer(), { onError: secondError })
    expect(remove).toHaveBeenCalledWith('error', oldError)

    oldError(new Event('error'))
    expect(firstError).not.toHaveBeenCalled()
    expect(secondError).not.toHaveBeenCalled()
    expect(sink.diagnostics.state).toBe('starting')

    // 新资源自己的 error 仍然走正常降级路径。
    media(audio).error = { code: 3 } as MediaError
    audio.dispatchEvent(new Event('error'))
    expect(secondError).toHaveBeenCalledTimes(1)
    expect(firstError).not.toHaveBeenCalled()
    expect(sink.diagnostics.mode).toBe('webaudio')
  })

  it('reports an interruption when the system pauses the element', () => {
    const sink = new MediaAudioSink()
    sink.unlock()

    const onInterrupt = vi.fn()
    sink.playBuffer(fakeBuffer(), { onInterrupt })

    const audio = element()
    startClip(audio, 0.2)
    media(audio).paused = true
    audio.dispatchEvent(new Event('pause'))

    expect(onInterrupt).toHaveBeenCalledTimes(1)
    expect(sink.diagnostics).toMatchObject({ stalls: 1, interrupted: true })
    expect(sink.diagnostics.mode).toBe('media')
  })

  it('ignores a zero-time pause before the resource is decodable', () => {
    const sink = new MediaAudioSink()
    sink.unlock()

    const onInterrupt = vi.fn()
    sink.playBuffer(fakeBuffer(), { onInterrupt })

    const audio = element()
    setReadyState(audio, 4)
    startClip(audio, 0.2)
    // iOS briefly reports the pre-roll state again while swapping sources.
    setReadyState(audio, 0)
    media(audio).currentTime = 0
    media(audio).paused = true
    audio.dispatchEvent(new Event('pause'))

    expect(onInterrupt).not.toHaveBeenCalled()
    expect(sink.diagnostics.interrupted).toBe(false)
  })

  it('ignores a pause left over from an earlier session', () => {
    const sink = new MediaAudioSink()
    sink.unlock()

    const audio = element()
    vi.spyOn(audio, 'addEventListener')
    const first = vi.fn()
    const second = vi.fn()
    sink.playBuffer(fakeBuffer(), { onInterrupt: first })
    const stalePause = terminalListeners(audio, 'pause')[0]

    sink.playBuffer(fakeBuffer(), { onInterrupt: second })
    startClip(element(), 0.2)
    media(element()).paused = true
    stalePause?.(new Event('pause'))

    expect(first).not.toHaveBeenCalled()
    expect(second).not.toHaveBeenCalled()
    expect(sink.diagnostics.interrupted).toBe(false)
  })

  it('resumes a paused clip from where it stopped', () => {
    const sink = new MediaAudioSink()
    sink.unlock()

    const onInterrupt = vi.fn()
    sink.playBuffer(fakeBuffer(), { onInterrupt })

    const audio = element()
    startClip(audio, 0.2)
    media(audio).paused = true
    audio.dispatchEvent(new Event('pause'))
    const plays = vi.mocked(HTMLMediaElement.prototype.play).mock.calls.length

    expect(sink.resume()).toBe(true)
    expect(vi.mocked(HTMLMediaElement.prototype.play).mock.calls.length).toBe(
      plays + 1,
    )
    expect(HTMLMediaElement.prototype.load).not.toHaveBeenCalled()
    expect(media(audio).currentTime).toBe(0.2)
    expect(sink.diagnostics.interrupted).toBe(false)
  })

  it('reports a clip that stops advancing while it is still playing', () => {
    vi.useFakeTimers()
    const sink = new MediaAudioSink()
    sink.unlock()

    const onInterrupt = vi.fn()
    const onEnd = vi.fn()
    sink.playBuffer(fakeBuffer(), { onInterrupt, onEnd })

    const audio = element()
    startClip(audio, 0.2)
    vi.advanceTimersByTime(8000)

    expect(onEnd).not.toHaveBeenCalled()
    expect(onInterrupt).toHaveBeenCalledTimes(1)
    expect(sink.diagnostics).toMatchObject({ stalls: 1, recoveries: 1 })
    expect(sink.diagnostics.mode).toBe('media')
  })

  it('continues the chain when the system pauses a gap', () => {
    const sink = new MediaAudioSink()
    sink.unlock()

    const onEnd = vi.fn()
    sink.playGap(200, onEnd)

    const audio = element()
    startClip(audio, 0.1)
    media(audio).paused = true
    audio.dispatchEvent(new Event('pause'))

    expect(onEnd).toHaveBeenCalledTimes(1)
  })

  it('stops offering a resume that keeps failing', async () => {
    const sink = new MediaAudioSink()
    sink.unlock()

    const onInterrupt = vi.fn()
    sink.playBuffer(fakeBuffer(), { onInterrupt })

    const audio = element()
    startClip(audio, 0.2)
    vi.mocked(HTMLMediaElement.prototype.play).mockRejectedValue(
      new Error('blocked'),
    )

    for (let attempt = 0; attempt < 5; attempt += 1) {
      media(audio).paused = true
      audio.dispatchEvent(new Event('pause'))
      await Promise.resolve()
      if (!sink.resume()) break
      await Promise.resolve()
    }

    expect(onInterrupt.mock.calls.length).toBeLessThanOrEqual(3)
    expect(sink.resume()).toBe(false)
  })

  it('finishes a clip whose ended event never reached JavaScript', () => {
    vi.useFakeTimers()
    const sink = new MediaAudioSink()
    sink.unlock()

    const onEnd = vi.fn()
    sink.playBuffer(fakeBuffer(), { onEnd })

    const audio = element()
    startClip(audio, 0.2)
    media(audio).currentTime = media(audio).duration
    media(audio).ended = true
    vi.advanceTimersByTime(900)

    expect(onEnd).toHaveBeenCalledTimes(1)
    expect(sink.diagnostics.state).toBe('idle')
  })

  it('tracks the position of the active clip', () => {
    const sink = new MediaAudioSink()
    sink.unlock()

    const onProgress = vi.fn()
    sink.playBuffer(fakeBuffer(), { onProgress })

    const audio = element()
    startClip(audio, 0.2)
    expect(onProgress).toHaveBeenLastCalledWith(0.2)
    expect(sink.position).toMatchObject({
      state: 'playing',
      paused: false,
      currentTime: 0.2,
      duration: 0.5,
    })

    expect(sink.seek(0.35)).toBe(true)
    expect(media(audio).currentTime).toBe(0.35)
    expect(onProgress).toHaveBeenLastCalledWith(0.35)
  })

  it('pre-encodes a clip once and reuses its blob url', () => {
    const sink = new MediaAudioSink()
    const buffer = fakeBuffer()
    sink.warm(buffer)
    sink.unlock()
    sink.playBuffer(buffer, {})

    expect(URL.createObjectURL).toHaveBeenCalledTimes(2)
    sink.stop()
  })

  it('keeps the urls of recently played clips alive', () => {
    const sink = new MediaAudioSink()
    sink.unlock()

    for (let i = 0; i < 10; i += 1) sink.playBuffer(fakeBuffer(), {})
    const revoked = (
      URL.revokeObjectURL as ReturnType<typeof vi.fn>
    ).mock.calls.map((call) => call[0] as string)
    const played = Array.from({ length: 10 }, (_, index) => `blob:test-${index + 2}`)

    expect(revoked.length).toBeGreaterThan(0)
    for (const url of played.slice(-3)) expect(revoked).not.toContain(url)
    sink.stop()
  })

  it('builds a non-zero, seamless, inaudible keep-alive tone', () => {
    const samples = createKeepAliveSamples(22050, 1000)
    const peak = Math.max(...Array.from(samples, (value) => Math.abs(value)))
    const dbfs = 20 * Math.log10(peak)

    expect(samples).toHaveLength(22050)
    expect(dbfs).toBeGreaterThanOrEqual(-75)
    expect(dbfs).toBeLessThanOrEqual(-72)
    expect(samples.every((value) => value !== 0)).toBe(true)
    expect(Math.abs(samples[0]! - samples[samples.length - 1]!)).toBeLessThan(
      1e-4,
    )
  })

  it('never degrades the media channel when keep-alive playback fails', async () => {
    const sink = new MediaAudioSink()
    vi.mocked(HTMLMediaElement.prototype.play).mockRejectedValueOnce(
      new Error('keepalive-blocked'),
    )
    sink.unlock()
    await vi.waitFor(() => {
      expect(sink.diagnostics.lastError).toBe('keepalive-blocked')
    })

    expect(sink.diagnostics.mode).toBe('media')
    expect(sink.diagnostics.state).toBe('idle')
    sink.stop()
  })

  it('keeps the media channel when speech fails while the page is hidden', async () => {
    const visibility = vi
      .spyOn(document, 'visibilityState', 'get')
      .mockReturnValue('hidden')
    const sink = new MediaAudioSink()
    sink.unlock()
    sink.prepareSpeech()
    vi.mocked(HTMLMediaElement.prototype.play).mockRejectedValue(
      new Error('NotAllowedError'),
    )

    sink.playBuffer(fakeBuffer(), { onError: vi.fn() })
    await vi.waitFor(() => {
      expect(sink.diagnostics.lastError).toBe('NotAllowedError')
    })
    expect(sink.diagnostics.mode).toBe('media')
    sink.stop()
    visibility.mockRestore()
  })

  it('revives a clip that iOS never actually started', () => {
    vi.useFakeTimers()
    const sink = new MediaAudioSink()
    sink.unlock()

    const audio = element()
    sink.playBuffer(fakeBuffer(), {})
    media(audio).paused = true
    media(audio).currentTime = 0

    vi.advanceTimersByTime(800)
    expect(sink.diagnostics.recoveries).toBe(1)
    // The src is already loaded; reloading it would tear down iOS's session.
    expect(HTMLMediaElement.prototype.pause).not.toHaveBeenCalled()
    expect(HTMLMediaElement.prototype.load).not.toHaveBeenCalled()
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(3)

    startClip(audio, 0.3)
    vi.advanceTimersByTime(800)
    expect(sink.diagnostics).toMatchObject({
      mode: 'media',
      state: 'playing',
      recoveries: 1,
      interrupted: false,
    })
  })

  it('leaves a clip alone once it is actually playing', () => {
    vi.useFakeTimers()
    const sink = new MediaAudioSink()
    sink.unlock()

    sink.playBuffer(fakeBuffer(), {})
    startClip(element(), 0.3)
    vi.advanceTimersByTime(1000)

    expect(sink.diagnostics.recoveries).toBe(0)
    expect(HTMLMediaElement.prototype.pause).not.toHaveBeenCalled()
  })

  it('falls back when the clip still will not start after a retry', () => {
    vi.useFakeTimers()
    const sink = new MediaAudioSink()
    sink.unlock()

    const onError = vi.fn()
    sink.playBuffer(fakeBuffer(), { onError })
    media(element()).paused = true
    vi.advanceTimersByTime(1700)

    expect(sink.diagnostics.recoveries).toBe(1)
    expect(sink.diagnostics.mode).toBe('webaudio')
    expect(sink.diagnostics.lastError).toBe('媒体音频未能启动。')
    expect(onError).toHaveBeenCalledTimes(1)
  })

  it('revokes live speech URLs when clips are cleared after playback stops', () => {
    const sink = new MediaAudioSink()
    sink.unlock()
    const played: string[] = []
    for (let i = 0; i < 5; i += 1) {
      const buffer = fakeBuffer()
      sink.playBuffer(buffer, {})
      const url = (URL.createObjectURL as ReturnType<typeof vi.fn>).mock.results.at(-1)?.value
      if (typeof url === 'string') played.push(url)
    }
    sink.stop()
    sink.clearClips()

    const revoked = (URL.revokeObjectURL as ReturnType<typeof vi.fn>).mock.calls.map(
      (call) => call[0] as string,
    )
    for (const url of played) expect(revoked).toContain(url)
    expect(sink.diagnostics.blobCount).toBeGreaterThanOrEqual(1)
  })

  it('releases all remembered live URLs when the sink is released', () => {
    const sink = new MediaAudioSink()
    sink.unlock()
    const created: string[] = []
    for (let i = 0; i < 5; i += 1) {
      sink.playBuffer(fakeBuffer(), {})
      const url = (URL.createObjectURL as ReturnType<typeof vi.fn>).mock.results.at(-1)?.value
      if (typeof url === 'string') created.push(url)
    }
    sink.release()

    const revoked = (URL.revokeObjectURL as ReturnType<typeof vi.fn>).mock.calls.map(
      (call) => call[0] as string,
    )
    for (const url of created) expect(revoked).toContain(url)
  })

  it('keeps a live buffer URL when the cache forgets it for retry', () => {
    const sink = new MediaAudioSink()
    sink.unlock()
    const buffer = fakeBuffer()
    sink.playBuffer(buffer, {})
    const url = (URL.createObjectURL as ReturnType<typeof vi.fn>).mock.results.at(-1)?.value
    sink.forget(buffer)

    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith(url)
    sink.stop()
    sink.release()
  })

  it('releases the element and its blob urls', () => {
    const sink = new MediaAudioSink()
    sink.unlock()
    sink.playBuffer(fakeBuffer(), {})
    sink.release()

    expect(document.querySelector('audio')).toBeNull()
    expect(URL.revokeObjectURL).toHaveBeenCalled()
  })

  it('generates silence at the speech sample rate', () => {
    const sink = new MediaAudioSink()
    expect(sink.diagnostics.silenceRate).toBe(22050)
    sink.unlock()
    // Keep-alive silence must not force a sample-rate switch before the first
    // sentence either.
    expect(sink.diagnostics.silenceRate).toBe(22050)

    const buffer = fakeBuffer()
    ;(buffer as { sampleRate: number }).sampleRate = 24000
    sink.playBuffer(buffer, {})
    expect(sink.diagnostics.silenceRate).toBe(24000)

    sink.playGap(210, () => {})
    expect(sink.diagnostics.silenceRate).toBe(24000)
    sink.stop()
  })

  it('keys cached gaps by both duration and sample rate', () => {
    const sink = new MediaAudioSink()
    sink.unlock()
    sink.playGap(210, () => {})
    const first = (URL.createObjectURL as ReturnType<typeof vi.fn>).mock.calls.length
    sink.playGap(210, () => {})
    expect((URL.createObjectURL as ReturnType<typeof vi.fn>).mock.calls.length).toBe(first)

    const buffer = fakeBuffer()
    ;(buffer as { sampleRate: number }).sampleRate = 24000
    sink.playBuffer(buffer, {})
    sink.playGap(210, () => {})
    expect((URL.createObjectURL as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(first + 1)
    sink.stop()
  })

  it('waits for real playback before reporting an automatic onStart', () => {
    const sink = new MediaAudioSink()
    sink.unlock()
    sink.prepareSpeech()
    const onStart = vi.fn()
    const onBlocked = vi.fn()
    const onError = vi.fn()
    expect(
      sink.playBuffer(
        fakeBuffer(),
        { onStart, onBlocked, onError },
        { awaitStart: true },
      ),
    ).toBe(true)

    expect(onStart).not.toHaveBeenCalled()
    expect(onBlocked).not.toHaveBeenCalled()
    startClip(element())
    expect(onStart).toHaveBeenCalledTimes(1)
    expect(onBlocked).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
    sink.release()
  })

  it('quietly reports a NotAllowedError auto-start without onStart, fallback or retry', async () => {
    vi.useFakeTimers()
    const sink = new MediaAudioSink()
    sink.unlock()
    sink.prepareSpeech()
    const onStart = vi.fn()
    const onBlocked = vi.fn()
    const onError = vi.fn()
    vi.mocked(HTMLMediaElement.prototype.play).mockRejectedValueOnce(
      new DOMException('play blocked', 'NotAllowedError'),
    )

    sink.playBuffer(
      fakeBuffer(),
      { onStart, onBlocked, onError },
      { awaitStart: true },
    )
    await Promise.resolve()
    await Promise.resolve()

    expect(onStart).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
    expect(onBlocked).toHaveBeenCalledTimes(1)
    expect(sink.diagnostics).toMatchObject({
      mode: 'media',
      state: 'idle',
    })
    const calls = vi.mocked(HTMLMediaElement.prototype.play).mock.calls.length
    await vi.advanceTimersByTimeAsync(1500)
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(calls)
    sink.release()
  })

  it('quietly blocks an automatic start that never actually advances', async () => {
    vi.useFakeTimers()
    const sink = new MediaAudioSink()
    sink.unlock()
    sink.prepareSpeech()
    const onStart = vi.fn()
    const onBlocked = vi.fn()
    const onError = vi.fn()

    sink.playBuffer(
      fakeBuffer(),
      { onStart, onBlocked, onError },
      { awaitStart: true },
    )
    await vi.advanceTimersByTimeAsync(START_PROBE_MS * 3)

    expect(onStart).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
    expect(onBlocked).toHaveBeenCalledTimes(1)
    expect(sink.diagnostics.state).toBe('idle')
    sink.release()
  })

  it('adopts the gesture-primed navigation element instead of creating a second one', () => {
    primeMediaForNavigation()
    const primed = element()
    const sink = new MediaAudioSink()
    sink.unlock()
    expect(document.querySelectorAll('audio')).toHaveLength(1)
    expect(element()).toBe(primed)
    sink.release()
    expect(document.querySelector('audio')).toBeNull()
    cancelNavigationMedia()
  })

  it('reloads a blob clip stuck at HAVE_METADATA on the first start retry', () => {
    vi.useFakeTimers()
    flightRecorder.clear()
    const sink = new MediaAudioSink()
    sink.unlock()
    sink.prepareSpeech()
    const play = vi.mocked(HTMLMediaElement.prototype.play)
    const pause = vi.mocked(HTMLMediaElement.prototype.pause)
    const load = vi.mocked(HTMLMediaElement.prototype.load)
    const onError = vi.fn()
    sink.playBuffer(fakeBuffer(), { onError })

    const audio = element()
    // WebKit background failure: play() was accepted, but the element stays
    // not-paused at HAVE_METADATA and currentTime 0 forever.
    media(audio).paused = false
    media(audio).currentTime = 0
    setReadyState(audio, 1)
    play.mockClear()
    pause.mockClear()
    load.mockClear()

    vi.advanceTimersByTime(START_PROBE_MS)

    expect(pause).toHaveBeenCalledTimes(1)
    expect(load).toHaveBeenCalledTimes(1)
    expect(play).toHaveBeenCalledTimes(1)
    expect(sink.diagnostics.recoveries).toBe(1)
    expect(onError).not.toHaveBeenCalled()
    const retry = flightRecorder
      .snapshot()
      .filter((event) => event.k === 'sink:start-retry')
      .at(-1)
    expect(retry?.d).toMatchObject({
      attempt: 1,
      isBlob: true,
      reloaded: true,
      reloadReason: 'blob-stuck-metadata',
      networkState: expect.any(Number),
    })
    expect(retry?.d).toHaveProperty('bufferedRanges')
  })

  it('ignores unlock while hidden and leaves the sink idle', () => {
    const visibility = vi
      .spyOn(document, 'visibilityState', 'get')
      .mockReturnValue('hidden')
    const sink = new MediaAudioSink()
    sink.unlock('play')
    expect(sink.diagnostics.state).toBe('idle')
    expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled()
    visibility.mockRestore()
    sink.release()
  })

  it('stops keepalive retries after NotAllowedError while hidden', async () => {
    vi.useFakeTimers()
    const visibility = vi
      .spyOn(document, 'visibilityState', 'get')
      .mockReturnValue('hidden')
    const sink = new MediaAudioSink()
    vi.mocked(HTMLMediaElement.prototype.play).mockRejectedValue(
      new DOMException('play blocked', 'NotAllowedError'),
    )
    sink.startKeepAlive()
    await vi.advanceTimersByTimeAsync(0)
    await Promise.resolve()
    await Promise.resolve()
    expect(sink.diagnostics).toMatchObject({ mode: 'media', state: 'idle' })
    const calls = vi.mocked(HTMLMediaElement.prototype.play).mock.calls.length
    expect(calls).toBe(1)

    await vi.advanceTimersByTimeAsync(10_000)
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(calls)
    visibility.mockRestore()
    sink.release()
  })

  it('caps foreground keepalive retries', async () => {
    vi.useFakeTimers()
    const sink = new MediaAudioSink()
    vi.mocked(HTMLMediaElement.prototype.play).mockRejectedValue(
      new DOMException('play blocked', 'NotAllowedError'),
    )
    sink.unlock('play')
    await vi.advanceTimersByTimeAsync(30_000)
    // Initial attempt + MAX_KEEPALIVE_RETRIES (5) backoff attempts.
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(6)
    sink.release()
  })

  it('clears a pending keepalive retry and resets its counter on a new unlock', async () => {
    vi.useFakeTimers()
    flightRecorder.clear()
    const sink = new MediaAudioSink()
    const play = vi.mocked(HTMLMediaElement.prototype.play)
    play.mockRejectedValueOnce(new Error('keepalive-blocked'))
    sink.unlock('first-tap')
    await vi.advanceTimersByTimeAsync(0)
    await Promise.resolve()
    const first = flightRecorder
      .snapshot()
      .filter((event) => event.k === 'sink:keepalive-retry')
    expect(first).toHaveLength(1)
    expect(first[0]?.d?.retries).toBe(1)

    // A new tap arrives before the 300ms backoff fires: the old timer must be
    // dropped and the fresh attempt succeeds.
    play.mockClear()
    sink.unlock('second-tap')
    expect(sink.diagnostics.state).toBe('keepalive')
    expect(play).toHaveBeenCalledTimes(1)
    // Only the new probe remains; the old 300ms retry timer was cleared.
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(400)
    expect(play).toHaveBeenCalledTimes(1)
    sink.stop('test')
    play.mockRejectedValueOnce(new Error('keepalive-blocked'))
    sink.startKeepAlive()
    await vi.advanceTimersByTimeAsync(0)
    await Promise.resolve()
    const after = flightRecorder
      .snapshot()
      .filter((event) => event.k === 'sink:keepalive-retry')
    expect(after.at(-1)?.d?.retries).toBe(1)
    sink.release()
  })
})
