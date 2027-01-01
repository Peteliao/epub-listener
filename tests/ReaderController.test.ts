import { afterEach, describe, expect, it, vi } from 'vitest'
import { ReaderController } from '../src/core/player/ReaderController'
import { DEFAULT_SETTINGS } from '../src/types'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function fixture() {
  const voice = { id: 'en-01', packId: 'hojo', engine: 'hojo', lang: 'en' }
  const reader = Object.assign(Object.create(ReaderController.prototype), {
    settings: {
      ...DEFAULT_SETTINGS, engine: 'sherpa', aiVoiceId: 'zh-01',
      aiEnglishVoiceId: 'en-01', englishAi: true,
    },
    options: { onToast: vi.fn() },
    destroyed: false,
    initialized: true,
    isPlaying: false,
    aiRuntimeGeneration: 0,
    englishAiGeneration: 0,
    playbackGeneration: 0,
    aiInitPromise: null,
    englishAiInitPromise: null,
    aiLoadedVoiceId: null,
    aiLoadedEnglishVoiceId: null,
    aiLoadedEnglishPackId: null,
    englishAiFallback: false,
    aiFallback: false,
    units: [],
    sentenceIndex: 0,
    activePlanIndex: 0,
    leadStartPending: false,
    transientUnits: [],
    leadStartAt: null,
    leadChars: 0,
    speech: { supported: true, cancelActive: vi.fn(), cancel: vi.fn() },
    ai: {
      getVoice: vi.fn(() => ({ id: 'zh-01', engine: 'hojo', modelType: 'hojo' })),
      getEnglishVoice: vi.fn(() => voice),
      loadPack: vi.fn(async (id: string) => ({
        voiceId: id, packId: 'hojo', model: { config: {} },
      })),
      selectEnglishVoice: vi.fn((id: string) => { voice.id = id }),
    },
    aiStatus: { supported: true, phase: 'ready', packs: [{ id: 'hojo', phase: 'ready', voices: [voice] }] },
    aiSpeech: {
      initialized: false, englishInitialized: false,
      init: vi.fn(async () => {}), initEnglish: vi.fn(async () => {}),
      unlock: vi.fn(), releaseEnglish: vi.fn(), release: vi.fn(),
      prepareSpeech: vi.fn(), keepAlive: vi.fn(), cancelStalePreloads: vi.fn(),
      pinCacheKeys: vi.fn(),
      cancel: vi.fn(), speak: vi.fn(), preload: vi.fn(),
    },
    bookLexicon: { waitForOverlay: vi.fn(async () => ''), setEnabled: vi.fn() },
    maybeStartBookLexicon: vi.fn(),
  })
  return reader
}

function unit(start: number, text: string) {
  return { start, end: start, text, speechText: text }
}

function batchFixture() {
  const reader = Object.assign(Object.create(ReaderController.prototype), {
    settings: {
      ...DEFAULT_SETTINGS, engine: 'sherpa', aiVoiceId: 'zh-01', englishAi: false,
    },
    options: { onToast: vi.fn() },
    destroyed: false,
    initialized: true,
    isPlaying: true,
    isLoading: false,
    playbackGeneration: 0,
    aiLoadedVoiceId: 'zh-01',
    aiFallback: false,
    englishAiFallback: false,
    iosDevice: false,
    pocketActive: false,
    units: [] as ReturnType<typeof unit>[],
    sentenceIndex: 0,
    sentenceEndIndex: 0,
    batch: null,
    leadStartPending: false,
    transientUnits: [],
    leadStartAt: null,
    leadChars: 0,
    interruptRestarts: 0,
    healthTimer: null,
    speech: { supported: true, cancelActive: vi.fn(), cancel: vi.fn() },
    ai: {
      getVoice: vi.fn(() => ({ id: 'zh-01', engine: 'sherpa', modelType: 'matcha', packId: 'zh' })),
      getEnglishVoice: vi.fn(() => null),
    },
    aiStatus: {
      supported: true, phase: 'ready',
      packs: [{ id: 'zh', phase: 'ready', voices: [{ id: 'zh-01' }] }],
    },
    aiSpeech: {
      initialized: true,
      englishInitialized: false,
      prepareSpeech: vi.fn(),
      keepAlive: vi.fn(),
      cancelStalePreloads: vi.fn(),
      pinCacheKeys: vi.fn(),
      preload: vi.fn(),
      hasClip: vi.fn(() => true),
      peekClip: vi.fn(() => ({ sampleRate: 22050, duration: 1 })),
      requestClip: vi.fn(async (options: { text: string }) => ({
        sampleRate: 22050, duration: 1, text: options.text,
      })),
      buildBatch: vi.fn((clips: unknown[], _lang: string, _rate: number) => ({
        buffer: { clips },
        segments: clips.map((_clip, index) => ({
          startSec: index * 1.2, endSec: index * 1.2 + 1,
        })),
        durationSec: clips.length * 1.2,
        playbackRate: 1,
      })),
      playBatch: vi.fn(),
      resume: vi.fn(() => true),
      seek: vi.fn(() => true),
      position: { state: 'playing', paused: false, currentTime: 0, duration: 10 },
    },
    ensureAiReady: vi.fn(async () => {}),
    ensureEnglishAiReady: vi.fn(async () => {}),
    clearSentenceGap: vi.fn(),
    clearChunkGap: vi.fn(),
    resetActivePlan: vi.fn(),
    highlightCurrent: vi.fn(),
    scheduleProgressSave: vi.fn(),
    emitState: vi.fn(),
    noteAiSpeed: vi.fn(),
    speakUnits: vi.fn(),
    advanceToNextSentence: vi.fn(),
    fallbackFromAi: vi.fn(),
  })
  return reader
}

function batchHandlers(reader: ReturnType<typeof batchFixture>) {
  const call = reader.aiSpeech.playBatch.mock.calls[0]
  if (!call) throw new Error('no batch was played')
  return call[1] as {
    onStart: () => void
    onProgress: (seconds: number) => void
    onEnd: () => void
    onError: (message: string) => void
    onInterrupt: () => void
    onBlocked: () => void
  }
}

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

describe('ReaderController bilingual playback', () => {
  it('defaults Chinese synthesis to G2P and reserves native for explicit comparison', () => {
    const reader = fixture()
    expect(reader.aiRequest({ lang: 'zh', text: '中文' })).toMatchObject({
      frontendVersion: 'matcha-g2p-v1',
    })
    expect(reader.aiRequest({ lang: 'en', text: 'English' }).frontendVersion).toBeUndefined()
    reader.settings.labNativeFrontend = true
    expect(reader.aiRequest({ lang: 'zh', text: '中文' }).frontendVersion).toBe('native')
    expect(reader.aiRequest({ lang: 'en', text: 'English' }).frontendVersion).toBeUndefined()
  })

  it('prefetches the next language before later same-language chunks across units', () => {
    const reader = fixture()
    reader.units = [unit(0, '第一句。'), unit(1, 'The next sentence.'), unit(2, '第三句。')]
    const plan = reader.buildSpeechPlan([{ lang: 'zh', text: '第一句。' }], true)
    expect(plan[0].nextChunks).toEqual([
      { lang: 'en', text: 'The next sentence.' }, { lang: 'zh', text: '第三句。' },
    ])
  })

  it('keeps mixed chunks in playback order and excludes system English from prefetch', () => {
    const reader = fixture()
    const segments = [
      { lang: 'zh', text: '你好。' }, { lang: 'en', text: 'Hello.' }, { lang: 'zh', text: '再见。' },
    ]
    expect(reader.buildSpeechPlan(segments, true)[0].nextChunks.map((c: { lang: string }) => c.lang))
      .toEqual(['en', 'zh'])
    reader.settings.englishAi = false
    expect(reader.buildSpeechPlan(segments, true)[0].nextChunks.map((c: { lang: string }) => c.lang))
      .toEqual(['zh'])
  })

  it('initializes Hojo English lookahead before the first Chinese chunk', async () => {
    const reader = fixture()
    reader.isPlaying = true
    const order: string[] = []
    reader.ensureAiReady = vi.fn(async () => { order.push('zh') })
    reader.ensureEnglishAiReady = vi.fn(async () => { order.push('en') })
    reader.runSpeechPlan = vi.fn(() => { order.push('play') })
    await reader.speakWithAi([{
      engine: 'ai', lang: 'zh', text: '你好。', nextChunks: [{ lang: 'en', text: 'Hello.' }],
    }], 0, 0)
    expect(order).toEqual(['zh', 'en', 'play'])
  })

  it('does not wait for pronunciation overlays when starting Hojo', async () => {
    const reader = fixture()
    await reader.ensureAiReady()
    expect(reader.bookLexicon.waitForOverlay).not.toHaveBeenCalled()
    expect(reader.aiSpeech.init).toHaveBeenCalledTimes(1)
  })

  it('shares initialization between idle prewarming and playback', async () => {
    const reader = fixture()
    const loading = deferred<unknown>()
    reader.ai.loadPack.mockImplementationOnce(() => loading.promise)
    reader.aiSpeech.init.mockImplementation(async () => { reader.aiSpeech.initialized = true })
    const warm = reader.ensureAiReady()
    const play = reader.ensureAiReady()
    loading.resolve({ voiceId: 'zh-01', packId: 'hojo', model: { config: {} } })
    await Promise.all([warm, play])
    expect(reader.ai.loadPack).toHaveBeenCalledTimes(1)
    expect(reader.aiSpeech.init).toHaveBeenCalledTimes(1)
  })

  it.each([false, true])('preloads real bilingual text silently with initialized=%s', async (initialized) => {
    const reader = fixture()
    reader.aiSpeech.initialized = initialized
    reader.aiSpeech.englishInitialized = initialized
    reader.units = [unit(0, '你好。'), unit(1, 'Hello.'), unit(2, '再见。')]
    reader.settings.englishVolume = 0.7
    await reader.prewarmAi()
    expect(reader.aiSpeech.init).toHaveBeenCalledTimes(initialized ? 0 : 1)
    expect(reader.aiSpeech.initEnglish).toHaveBeenCalledTimes(initialized ? 0 : 1)
    expect(reader.bookLexicon.waitForOverlay).not.toHaveBeenCalled()
    expect(reader.aiSpeech.preload).toHaveBeenCalledWith([
      expect.objectContaining({ text: '你好。', lang: 'zh', volume: 1 }),
      expect.objectContaining({ text: 'Hello.', lang: 'en', volume: 0.7 }),
      expect.objectContaining({ text: '再见。', lang: 'zh', volume: 1 }),
    ])
    expect(reader.aiSpeech.speak).not.toHaveBeenCalled()
  })

  it.each(['play', 'seek', 'settings', 'release', 'destroy'])('does not preload stale text after %s during initialization', async (change) => {
    const reader = fixture()
    reader.units = [unit(0, '你好。'), unit(1, 'Hello.')]
    const loading = deferred<void>()
    reader.ensureAiReady = vi.fn(() => loading.promise)
    reader.ensureEnglishAiReady = vi.fn()
    const warm = reader.prewarmAi()
    if (change === 'play') reader.isPlaying = true
    if (change === 'seek') reader.playbackGeneration += 1
    if (change === 'settings') reader.settings = { ...reader.settings, englishVolume: 0.8 }
    if (change === 'release') reader.releaseAiRuntime()
    if (change === 'destroy') reader.destroyed = true
    loading.resolve()
    await warm
    expect(reader.ensureEnglishAiReady).not.toHaveBeenCalled()
    expect(reader.aiSpeech.preload).not.toHaveBeenCalled()
  })

  it('does not synthesize idle text when the system engine is selected', async () => {
    const reader = fixture()
    reader.settings.engine = 'system'
    reader.units = [unit(0, '你好。')]
    await reader.prewarmAi()
    expect(reader.aiSpeech.preload).not.toHaveBeenCalled()
  })

  it('does not reuse an English voice just because it shares a pack', async () => {
    const reader = fixture()
    reader.aiSpeech.englishInitialized = true
    reader.aiLoadedEnglishPackId = 'hojo'
    reader.aiLoadedEnglishVoiceId = 'en-00'
    await reader.ensureEnglishAiReady()
    expect(reader.aiSpeech.initEnglish).toHaveBeenCalledTimes(1)
    expect(reader.aiLoadedEnglishVoiceId).toBe('en-01')
  })

  it('ignores old English cache loads finishing after a voice switch', async () => {
    const reader = fixture()
    const old = deferred<unknown>()
    reader.ai.loadPack.mockImplementationOnce(() => old.promise)
    const pending = reader.ensureEnglishAiReady()
    reader.releaseEnglishAi()
    reader.ai.selectEnglishVoice('en-02')
    await reader.ensureEnglishAiReady()
    old.resolve({ voiceId: 'en-01', packId: 'hojo', model: { config: {} } })
    await pending
    expect(reader.aiSpeech.initEnglish).toHaveBeenCalledTimes(1)
    expect(reader.aiSpeech.initEnglish.mock.calls[0][0].voiceId).toBe('en-02')
    expect(reader.aiLoadedEnglishVoiceId).toBe('en-02')
  })

  it('does not overwrite new voice tracking when an old initialization finishes', async () => {
    const reader = fixture()
    const old = deferred<void>()
    reader.aiSpeech.initEnglish.mockImplementationOnce(() => old.promise)
    const pending = reader.ensureEnglishAiReady()
    await Promise.resolve()
    reader.releaseEnglishAi()
    reader.ai.selectEnglishVoice('en-02')
    await reader.ensureEnglishAiReady()
    old.resolve()
    await pending
    expect(reader.aiLoadedEnglishVoiceId).toBe('en-02')
  })

  it('invalidates a model load after the runtime is released', async () => {
    const reader = fixture()
    const old = deferred<unknown>()
    reader.ai.loadPack.mockImplementationOnce(() => old.promise)
    const pending = reader.ensureAiReady()
    reader.releaseAiRuntime()
    old.resolve({ voiceId: 'zh-01', packId: 'hojo', model: { config: {} } })
    await pending
    expect(reader.aiSpeech.init).not.toHaveBeenCalled()
    expect(reader.aiLoadedVoiceId).toBeNull()
  })

  it('stops old playback synchronously before awaiting a replacement voice', () => {
    const reader = fixture()
    reader.isPlaying = true
    reader.units = [unit(0, '你好。Hello.')]
    reader.clearSentenceGap = vi.fn()
    reader.clearChunkGap = vi.fn()
    reader.highlightCurrent = vi.fn()
    reader.scheduleProgressSave = vi.fn()
    reader.emitState = vi.fn()
    const pending = deferred<void>()
    reader.speakWithAi = vi.fn(() => pending.promise)
    reader.speakCurrent(1)
    expect(reader.aiSpeech.prepareSpeech).toHaveBeenCalledTimes(1)
    expect(reader.aiSpeech.prepareSpeech.mock.invocationCallOrder[0])
      .toBeLessThan(reader.speakWithAi.mock.invocationCallOrder[0])
    expect(reader.speakWithAi.mock.calls[0][2]).toBe(1)
  })

  it('restarts only the active chunk when changing the English voice', () => {
    const reader = fixture()
    reader.isPlaying = true
    reader.activePlanIndex = 2
    reader.restartPlanIndex = 2
    reader.speakCurrent = vi.fn()
    reader.setSettings({ ...reader.settings, aiEnglishVoiceId: 'en-02' })
    expect(reader.aiSpeech.releaseEnglish).toHaveBeenCalledTimes(1)
    expect(reader.speakCurrent).toHaveBeenCalledWith(2)
  })

  it('resumes the same chunk when the English voice changes again during initialization', () => {
    const reader = fixture()
    reader.isPlaying = true
    reader.restartPlanIndex = 2
    reader.speakCurrent = vi.fn((index = 0) => { reader.restartPlanIndex = index })
    reader.setSettings({ ...reader.settings, aiEnglishVoiceId: 'en-02' })
    reader.setSettings({ ...reader.settings, aiEnglishVoiceId: 'en-03' })
    expect(reader.speakCurrent.mock.calls).toEqual([[2], [2]])
  })

  it('passes the English rate and volume to cross-language synthesis', () => {
    const reader = fixture()
    reader.isPlaying = true
    reader.settings.rate = 1.2
    reader.settings.englishRate = 0.8
    reader.settings.englishVolume = 0.7
    reader.shouldSkipChunk = vi.fn(() => false)
    reader.runSpeechPlan([{
      engine: 'ai', lang: 'zh', text: '你好。', nextChunks: [{ lang: 'en', text: 'Hello.' }],
    }], 0, 0)
    expect(reader.aiSpeech.speak.mock.calls[0][0].nextChunks[0]).toMatchObject({
      lang: 'en', text: 'Hello.', rate: 0.96, volume: 0.7,
    })
  })
})

describe('ReaderController continuous playback', () => {
  it('hands a ready batch straight to speech without a keepalive bridge', async () => {
    const reader = batchFixture()
    reader.units = [unit(0, '第一句。'), unit(1, '第二句。')]
    const running = reader.startBatch()
    // The whole ready handoff runs synchronously before the first await.
    expect(reader.aiSpeech.playBatch).toHaveBeenCalledTimes(1)
    expect(reader.aiSpeech.keepAlive).not.toHaveBeenCalled()
    await running
    expect(reader.batch.positions).toEqual([0, 1])
  })

  it('only starts keepalive when the first clip has to wait for synthesis', async () => {
    const reader = batchFixture()
    reader.units = [unit(0, '第一句。')]
    reader.aiSpeech.hasClip = vi.fn(() => false)
    reader.aiSpeech.peekClip = vi.fn(() => null)
    await reader.startBatch()
    expect(reader.aiSpeech.keepAlive).toHaveBeenCalled()
    expect(reader.aiSpeech.playBatch).toHaveBeenCalledTimes(1)
  })

  it('defers next-batch preload until playback has really advanced', async () => {
    const reader = batchFixture()
    reader.units = [
      unit(0, '第一句。'), unit(1, '第二句。'), unit(2, '第三句。'),
      unit(3, '第四句。'), unit(4, '第五句。'), unit(5, '第六句。'),
    ]
    await reader.startBatch()
    const handlers = batchHandlers(reader)
    expect(reader.aiSpeech.preload).not.toHaveBeenCalled()
    handlers.onProgress(0.2)
    expect(reader.aiSpeech.preload).not.toHaveBeenCalled()
    handlers.onProgress(0.3)
    expect(reader.aiSpeech.preload).toHaveBeenCalledWith([
      expect.objectContaining({ text: '第五句。' }),
      expect.objectContaining({ text: '第六句。' }),
    ])
  })

  it('skips hidden preload when enough audio is already buffered', async () => {
    const visibility = vi
      .spyOn(document, 'visibilityState', 'get')
      .mockReturnValue('hidden')
    const reader = batchFixture()
    reader.units = [
      unit(0, '第一句。'), unit(1, '第二句。'), unit(2, '第三句。'),
      unit(3, '第四句。'), unit(4, '第五句。'), unit(5, '第六句。'),
    ]
    reader.aiSpeech.peekClip = vi.fn(() => ({ sampleRate: 22050, duration: 25 }))
    await reader.startBatch()
    batchHandlers(reader).onProgress(0.4)
    expect(reader.aiSpeech.preload).not.toHaveBeenCalled()
    visibility.mockRestore()
  })

  it('merges the sentences that are already synthesized into one clip', async () => {
    const reader = batchFixture()
    reader.units = [unit(0, '第一句。'), unit(1, '第二句。'), unit(2, '第三句。')]
    await reader.startBatch()

    expect(reader.aiSpeech.playBatch).toHaveBeenCalledTimes(1)
    const [buffer] = reader.aiSpeech.playBatch.mock.calls[0]
    expect(buffer.clips).toHaveLength(3)
    expect(reader.batch).toMatchObject({ positions: [0, 1, 2], index: -1 })
    expect(reader.speakUnits).not.toHaveBeenCalled()
  })

  it('keeps the batch at the sentences that are ready', async () => {
    const reader = batchFixture()
    reader.units = [unit(0, '第一句。'), unit(1, '第二句。'), unit(2, '第三句。')]
    reader.aiSpeech.hasClip = vi.fn(() => false)
    reader.aiSpeech.peekClip = vi.fn(() => null)
    await reader.startBatch()

    const [buffer] = reader.aiSpeech.playBatch.mock.calls[0]
    expect(buffer.clips).toHaveLength(1)
    expect(reader.batch.positions).toEqual([0])
    batchHandlers(reader).onProgress(0.4)
    expect(reader.aiSpeech.preload).toHaveBeenCalledWith([
      expect.objectContaining({ text: '第二句。' }),
      expect.objectContaining({ text: '第三句。' }),
    ])
  })

  it('stops the batch at a unit the media element cannot carry', async () => {
    const reader = batchFixture()
    reader.units = [unit(0, '第一句。'), unit(1, '你好。Hello.'), unit(2, '第三句。')]
    await reader.startBatch()

    expect(reader.batch.positions).toEqual([0])
  })

  it('leaves mixed units to the per-sentence chain', () => {
    const reader = batchFixture()
    reader.units = [unit(0, '你好。Hello.')]
    expect(reader.batchCandidate()).toBe(false)

    reader.speakCurrent()
    expect(reader.speakUnits).toHaveBeenCalledWith(0)
  })

  it('tracks the sentence from the media position', async () => {
    const reader = batchFixture()
    reader.units = [unit(0, '第一句。'), unit(1, '第二句。'), unit(2, '第三句。')]
    await reader.startBatch()
    const handlers = batchHandlers(reader)

    handlers.onStart()
    expect(reader.isLoading).toBe(false)

    handlers.onProgress(0.3)
    expect(reader.sentenceIndex).toBe(0)
    // Inside the pause after the first sentence the highlight must not move.
    handlers.onProgress(1.1)
    expect(reader.sentenceIndex).toBe(0)
    handlers.onProgress(1.3)
    expect(reader.sentenceIndex).toBe(1)
    expect(reader.highlightCurrent).toHaveBeenCalled()
    handlers.onProgress(2.5)
    expect(reader.sentenceIndex).toBe(2)
  })

  it('advances past the batch without a separate gap clip', async () => {
    const reader = batchFixture()
    reader.units = [unit(0, '第一句。'), unit(1, '第二句。')]
    await reader.startBatch()

    batchHandlers(reader).onEnd()

    expect(reader.batch).toBeNull()
    expect(reader.sentenceIndex).toBe(1)
    expect(reader.advanceToNextSentence).toHaveBeenCalledTimes(1)
  })

  it('resets the interrupt-restart budget after a batch finishes normally', async () => {
    const reader = batchFixture()
    reader.units = [unit(0, '第一句。'), unit(1, '第二句。')]
    await reader.startBatch()
    reader.interruptRestarts = 3

    batchHandlers(reader).onEnd()

    expect(reader.interruptRestarts).toBe(0)
  })

  it('jumps inside the batch instead of restarting playback', async () => {
    const reader = batchFixture()
    reader.units = [unit(0, '第一句。'), unit(1, '第二句。'), unit(2, '第三句。')]
    await reader.startBatch()

    expect(reader.seekInsideBatch(2)).toBe(true)
    expect(reader.aiSpeech.seek).toHaveBeenCalledWith(2.4)
    expect(reader.sentenceIndex).toBe(2)
    expect(reader.seekInsideBatch(9)).toBe(false)
  })

  it('coalesces a pause storm and resumes after the async cooldown', async () => {
    vi.useFakeTimers()
    const reader = batchFixture()
    reader.units = [unit(0, '第一句。')]
    await reader.startBatch()
    const generation = reader.playbackGeneration
    reader.speakCurrent = vi.fn()

    // Three pause events inside 8ms must not burn three interrupt budgets.
    reader.handlePlaybackInterrupt(generation)
    reader.handlePlaybackInterrupt(generation)
    reader.handlePlaybackInterrupt(generation)
    expect(reader.aiSpeech.resume).not.toHaveBeenCalled()
    expect(reader.speakCurrent).not.toHaveBeenCalled()

    vi.advanceTimersByTime(150)
    expect(reader.aiSpeech.resume).toHaveBeenCalledTimes(1)
    expect(reader.speakCurrent).not.toHaveBeenCalled()
  })

  it('uses the longer backoff on a repeated cooldown attempt', async () => {
    vi.useFakeTimers()
    const reader = batchFixture()
    reader.units = [unit(0, '第一句。')]
    await reader.startBatch()
    const generation = reader.playbackGeneration
    reader.speakCurrent = vi.fn()
    reader.aiSpeech.resume = vi.fn(() => true)
    ;(reader as unknown as { interruptResumeAttempt: number }).interruptResumeAttempt = 1

    reader.handlePlaybackInterrupt(generation)
    vi.advanceTimersByTime(399)
    expect(reader.aiSpeech.resume).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(reader.aiSpeech.resume).toHaveBeenCalledTimes(1)
  })

  it('restarts only after the cooldown resume fails', async () => {
    vi.useFakeTimers()
    const reader = batchFixture()
    reader.units = [unit(0, '第一句。')]
    await reader.startBatch()
    const generation = reader.playbackGeneration
    reader.speakCurrent = vi.fn()
    reader.aiSpeech.resume = vi.fn(() => false)

    reader.handlePlaybackInterrupt(generation)
    expect(reader.speakCurrent).not.toHaveBeenCalled()
    vi.advanceTimersByTime(150)
    expect(reader.speakCurrent).toHaveBeenCalledTimes(1)
  })

  it('restarts the sentence when the clip is frozen on return to the foreground', async () => {
    vi.useFakeTimers()
    const reader = batchFixture()
    reader.units = [unit(0, '第一句。')]
    await reader.startBatch()
    reader.speakCurrent = vi.fn()
    reader.aiSpeech.resume = vi.fn(() => false)

    reader.verifyPlayback()
    vi.advanceTimersByTime(400)

    expect(reader.speakCurrent).toHaveBeenCalledTimes(1)
  })

  it('leaves a healthy clip alone on return to the foreground', async () => {
    vi.useFakeTimers()
    const reader = batchFixture()
    reader.units = [unit(0, '第一句。')]
    await reader.startBatch()
    reader.speakCurrent = vi.fn()
    let time = 5
    Object.defineProperty(reader.aiSpeech, 'position', {
      configurable: true,
      get: () => ({ state: 'playing', paused: false, currentTime: (time += 1), duration: 100 }),
    })

    reader.verifyPlayback()
    vi.advanceTimersByTime(400)

    expect(reader.speakCurrent).not.toHaveBeenCalled()
    expect(reader.aiSpeech.resume).not.toHaveBeenCalled()
  })

  it('falls back to the per-sentence chain when synthesis fails', async () => {
    const reader = batchFixture()
    reader.units = [unit(0, '第一句。')]
    reader.aiSpeech.peekClip = vi.fn(() => null)
    reader.aiSpeech.requestClip = vi.fn(async () => {
      throw new Error('合成失败')
    })

    await reader.startBatch()

    expect(reader.aiSpeech.playBatch).not.toHaveBeenCalled()
    expect(reader.speakUnits).toHaveBeenCalledTimes(1)
  })

  it('abandons a batch that a newer playback generation replaced', async () => {
    const reader = batchFixture()
    reader.units = [unit(0, '第一句。')]
    const pending = deferred<unknown>()
    reader.aiSpeech.peekClip = vi.fn(() => null)
    reader.aiSpeech.requestClip = vi.fn(() => pending.promise)

    const running = reader.startBatch()
    reader.playbackGeneration += 1
    pending.resolve({ sampleRate: 22050, duration: 1 })
    await running

    expect(reader.aiSpeech.playBatch).not.toHaveBeenCalled()
    expect(reader.speakUnits).not.toHaveBeenCalled()
  })

  it('creates a cold first-sentence lead and resumes the exact tail', () => {
    const reader = batchFixture()
    const sentences = [
      { text: '第一句。', speechText: '第一句。', paragraphEnd: false, dialogue: false },
      { text: '第二句。', speechText: '第二句。', paragraphEnd: false, dialogue: false },
      { text: '第三句。', speechText: '第三句。', paragraphEnd: true, dialogue: false },
    ]
    reader.highlighter = { sentences }
    reader.units = [{
      start: 0, end: 2, text: '第一句。第二句。第三句。',
      speechText: '第一句。第二句。第三句。', paragraphEnd: true, dialogue: false,
      terminal: 'statement',
    }, {
      start: 3, end: 3, text: '下一句。', speechText: '下一句。',
      paragraphEnd: true, dialogue: false, terminal: 'statement',
    }]
    reader.sentenceIndex = 0
    reader.sentenceEndIndex = 2
    reader.leadStartPending = true
    reader.aiSpeech.hasClip = vi.fn(() => false)

    reader.speakCurrent()

    expect(reader.transientUnits.map((item: { start: number; end: number }) => [item.start, item.end]))
      .toEqual([[0, 0], [1, 2]])
    expect(reader.speakUnits).toHaveBeenCalledTimes(1)

    reader.transientUnits[0] = { ...reader.transientUnits[0], start: 0, end: 0 }
    ;(Object.getPrototypeOf(reader) as { advanceToNextSentence: () => void })
      .advanceToNextSentence.call(reader)
    expect(reader.sentenceIndex).toBe(1)
    expect(reader.sentenceEndIndex).toBe(2)
    expect(reader.transientUnits[0].start).toBe(1)

    ;(Object.getPrototypeOf(reader) as { advanceToNextSentence: () => void })
      .advanceToNextSentence.call(reader)
    expect(reader.sentenceIndex).toBe(3)
    expect(reader.transientUnits).toHaveLength(0)
  })

  it('does not split a dialogue unit that carries U+2062', () => {
    const reader = batchFixture()
    const speechText = '“怎么了？”\u2062草薙问岸谷。'
    reader.highlighter = {
      sentences: [
        { text: '“怎么了？”', speechText: '“怎么了？”', paragraphEnd: false, dialogue: true },
        { text: '草薙问岸谷。', speechText: '草薙问岸谷。', paragraphEnd: true, dialogue: false },
      ],
    }
    reader.units = [{
      start: 0, end: 1, text: '“怎么了？”草薙问岸谷。', speechText,
      paragraphEnd: true, dialogue: true, terminal: 'question',
    }]
    reader.sentenceIndex = 0
    reader.sentenceEndIndex = 1
    reader.leadStartPending = true
    reader.aiSpeech.hasClip = vi.fn(() => false)
    reader.batchCandidate = vi.fn(() => false)

    reader.speakCurrent()

    expect(reader.transientUnits).toHaveLength(0)
    expect(reader.speakUnits).toHaveBeenCalledTimes(1)
  })

  it('does not split a long-clause unit that carries U+2063', () => {
    const reader = batchFixture()
    const speechText = '他走进屋里\u2063然后坐下。'
    reader.highlighter = {
      sentences: [
        { text: '他走进屋里', speechText: '他走进屋里', paragraphEnd: false, dialogue: false },
        { text: '然后坐下。', speechText: '然后坐下。', paragraphEnd: true, dialogue: false },
      ],
    }
    reader.units = [{
      start: 0, end: 1, text: '他走进屋里然后坐下。', speechText,
      paragraphEnd: true, dialogue: false, terminal: 'statement',
    }]
    reader.sentenceIndex = 0
    reader.sentenceEndIndex = 1
    reader.leadStartPending = true
    reader.aiSpeech.hasClip = vi.fn(() => false)
    reader.batchCandidate = vi.fn(() => false)

    reader.speakCurrent()

    expect(reader.transientUnits).toHaveLength(0)
    expect(reader.speakUnits).toHaveBeenCalledTimes(1)
  })

  it('keeps a first sentence longer than 30 characters whole', () => {
    const reader = batchFixture()
    const long = '这是一个超过三十个汉字但仍然必须完整保留的首句内容。'
    reader.highlighter = {
      sentences: [
        { text: long, speechText: long, paragraphEnd: false, dialogue: false },
        { text: '第二句。', speechText: '第二句。', paragraphEnd: true, dialogue: false },
      ],
    }
    reader.units = [{
      start: 0, end: 1, text: long + '第二句。', speechText: long + '第二句。',
      paragraphEnd: true, dialogue: false, terminal: 'statement',
    }]
    reader.sentenceIndex = 0
    reader.sentenceEndIndex = 1
    reader.leadStartPending = true
    reader.aiSpeech.hasClip = vi.fn(() => false)

    reader.speakCurrent()

    expect(reader.transientUnits[0].speechText).toBe(long)
    expect(reader.transientUnits[0].start).toBe(0)
    expect(reader.transientUnits[0].end).toBe(0)
  })

  it('skips the lead split when the parent unit is already cached', () => {
    const reader = batchFixture()
    reader.highlighter = {
      sentences: [
        { text: '第一句。', speechText: '第一句。', paragraphEnd: false, dialogue: false },
        { text: '第二句。', speechText: '第二句。', paragraphEnd: true, dialogue: false },
      ],
    }
    reader.units = [{
      start: 0, end: 1, text: '第一句。第二句。', speechText: '第一句。第二句。',
      paragraphEnd: true, dialogue: false, terminal: 'statement',
    }]
    reader.sentenceIndex = 0
    reader.sentenceEndIndex = 1
    reader.leadStartPending = true
    reader.aiSpeech.hasClip = vi.fn(() => true)

    reader.speakCurrent()

    expect(reader.transientUnits).toHaveLength(0)
  })
})

describe('ReaderController iOS silent-switch hint', () => {
  const HINT_KEY = 'shusheng:ios-silent-hint'

  afterEach(() => { localStorage.removeItem(HINT_KEY) })

  it('warns about the silent switch only once and remembers the dismissal', () => {
    localStorage.removeItem(HINT_KEY)
    const reader = fixture()
    reader.notifyIosSilentSwitch()
    reader.notifyIosSilentSwitch()
    expect(reader.options.onToast).toHaveBeenCalledTimes(1)
    expect(reader.options.onToast.mock.calls[0][0]).toContain('静音')
    expect(localStorage.getItem(HINT_KEY)).toBe('1')
  })

  it('stays silent when the hint was already dismissed in a previous session', () => {
    localStorage.setItem(HINT_KEY, '1')
    const reader = fixture()
    reader.notifyIosSilentSwitch()
    expect(reader.options.onToast).not.toHaveBeenCalled()
  })
})

describe('ReaderController automatic quick-listen start', () => {
  function autoFixture() {
    const reader = batchFixture()
    Object.assign(reader, {
      autoStart: true,
      isPlaying: false,
      isLoading: true,
      sentenceCount: 1,
      sentenceIndex: 0,
      sentenceEndIndex: 0,
      chapters: [],
      sentenceGapTimer: null,
      chunkGapTimer: null,
      sentenceGapActive: false,
      interruptResumeTimer: null,
      mediaSession: { update: vi.fn(), clear: vi.fn() },
      wakeLock: { setEnabled: vi.fn(), destroy: vi.fn() },
    })
    Object.assign(reader.aiSpeech, {
      cancel: vi.fn(),
      release: vi.fn(),
      stopGap: vi.fn(),
      unlock: vi.fn(),
    })
    delete (reader as any).fallbackFromAi
    reader.options.onAutoPlayBlocked = vi.fn()
    reader.options.onState = vi.fn()
    return reader
  }

  it('keeps the first sentence and emits no toast when fallback is refused during auto start', () => {
    const reader = autoFixture()
    reader.fallbackFromAi('浏览器阻止了播放')
    expect(reader.isPlaying).toBe(false)
    expect(reader.isLoading).toBe(false)
    expect(reader.autoStart).toBe(false)
    expect(reader.sentenceIndex).toBe(0)
    expect(reader.options.onAutoPlayBlocked).toHaveBeenCalledTimes(1)
    expect(reader.options.onToast).not.toHaveBeenCalled()
    expect(reader.speech.cancel).toHaveBeenCalled()
    expect(reader.aiSpeech.cancel).toHaveBeenCalled()
  })

  it('quiets a blocked batch start and clears autoStart on a real onStart', () => {
    const blocked = autoFixture()
    const built = {
      buffer: { clips: [] },
      segments: [{ startSec: 0, endSec: 1 }],
      durationSec: 1,
      playbackRate: 1,
    }
    blocked.playBatch(built, [0], 'zh', blocked.playbackGeneration)
    expect(blocked.aiSpeech.playBatch.mock.calls[0]![3]).toBe(true)
    batchHandlers(blocked).onBlocked()
    expect(blocked.isPlaying).toBe(false)
    expect(blocked.options.onAutoPlayBlocked).toHaveBeenCalledTimes(1)
    expect(blocked.options.onToast).not.toHaveBeenCalled()

    const started = autoFixture()
    started.isPlaying = true
    started.playBatch(built, [0], 'zh', started.playbackGeneration)
    const handlers = batchHandlers(started)
    handlers.onStart()
    expect(started.autoStart).toBe(false)
    expect(started.isLoading).toBe(false)
    expect(started.isPlaying).toBe(true)
    expect(started.options.onAutoPlayBlocked).not.toHaveBeenCalled()
  })

  it('keeps normal error handling when playback was started manually', () => {
    const reader = autoFixture()
    reader.autoStart = false
    reader.isPlaying = true
    reader.sentenceCount = 1
    reader.units = [{
      start: 0,
      end: 0,
      text: '第一句。',
      speechText: '第一句。',
      paragraphEnd: true,
      dialogue: false,
      terminal: 'statement',
    }]
    reader.speakCurrent = vi.fn()
    reader.fallbackFromAi('离线音色启动失败。')

    expect(reader.options.onToast).toHaveBeenCalledWith('离线音色启动失败。已切换为系统语音。')
    expect(reader.options.onAutoPlayBlocked).not.toHaveBeenCalled()
    expect(reader.speakCurrent).toHaveBeenCalledTimes(1)
  })
})
