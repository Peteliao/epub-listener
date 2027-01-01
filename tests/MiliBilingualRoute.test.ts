import { describe, expect, it, vi } from 'vitest'
import { ReaderController } from '../src/core/player/ReaderController'
import { splitLanguageSegments } from '../src/core/text/LanguageSegments'
import { DEFAULT_SETTINGS, type ReaderSettings } from '../src/types'

const PACK = 'mili-zh-suqing'
const linxiVoice = {
  id: 'mili-linxi',
  lang: 'zh',
  label: '林溪',
  packId: PACK,
  packName: 'mili 轻量',
  engine: 'mili',
  modelType: 'mili',
  voiceFile: 'linxi.film.gguf',
}
const suqingVoice = {
  id: 'mili-suqing',
  lang: 'zh',
  label: '苏晴',
  packId: PACK,
  packName: 'mili 轻量',
  engine: 'mili',
  modelType: 'mili',
  voiceFile: 'suqing.film.gguf',
}
const linxiEnVoice = {
  id: 'mili-linxi-en',
  lang: 'en',
  label: '林溪',
  packId: PACK,
  packName: 'mili 轻量',
  engine: 'mili',
  modelType: 'mili',
  voiceFile: 'linxi.film.gguf',
  pairId: 'mili-linxi',
}
const voices = [linxiVoice, suqingVoice, linxiEnVoice]
const voiceById = new Map(voices.map((voice) => [voice.id, voice]))

function fixture(settings: Partial<ReaderSettings> = {}) {
  const reader = Object.assign(Object.create(ReaderController.prototype), {
    settings: {
      ...DEFAULT_SETTINGS,
      engine: 'sherpa',
      aiVoiceId: 'mili-linxi',
      aiEnglishVoiceId: 'kristin',
      englishAi: true,
      ...settings,
    },
    options: { onToast: vi.fn() },
    destroyed: false,
    initialized: true,
    isPlaying: false,
    aiFallback: false,
    englishAiFallback: false,
    aiRuntimeGeneration: 0,
    englishAiGeneration: 0,
    aiInitPromise: null,
    englishAiInitPromise: null,
    playbackGeneration: 0,
    units: [],
    sentenceIndex: 0,
    speech: { supported: true },
    aiLoadedPackId: null,
    aiLoadedVoiceId: null,
    aiLoadedOverlay: '',
    aiLoadedEnglishPackId: null,
    aiLoadedEnglishVoiceId: null,
    aiStatus: {
      supported: true,
      phase: 'ready',
      packs: [
        {
          id: PACK,
          phase: 'ready',
          lang: 'bi',
          voices,
        },
      ],
      englishPack: null,
    },
    ai: {
      getVoice: vi.fn((id: string) => voiceById.get(id) ?? null),
      getEnglishVoice: vi.fn(() => linxiEnVoice),
      selectVoice: vi.fn(() => true),
      loadPack: vi.fn(async (id: string) => ({
        voiceId: id,
        packId: PACK,
        engine: 'mili',
        model: { config: {} },
      })),
    },
    aiSpeech: {
      initialized: false,
      englishInitialized: false,
      init: vi.fn(async () => undefined),
      initEnglish: vi.fn(async () => undefined),
      unlock: vi.fn(),
      preload: vi.fn(),
      release: vi.fn(),
      releaseEnglish: vi.fn(),
      setSpeaker: vi.fn(),
      cancel: vi.fn(),
    },
  })
  return reader
}

function chunksFor(
  reader: ReturnType<typeof fixture>,
  text: string,
  useAi = true,
  chineseOnlyAi = false,
) {
  return reader.buildSpeechPlan(splitLanguageSegments(text), useAi, chineseOnlyAi)
}

describe('苏晴（mili）中英混读路由', () => {
  it('keeps a Chinese-English sentence in one AI chunk for native mixed reading', () => {
    const reader = fixture()
    const plan = chunksFor(reader, '这个 audio pipeline 的 latency 非常低。')
    expect(plan).toHaveLength(1)
    expect(plan[0]).toMatchObject({ lang: 'zh', engine: 'ai' })
    expect(plan[0]!.text).toContain('audio pipeline')
    expect(plan[0]!.text).toContain('latency')
    expect(plan[0]!.text.endsWith('。')).toBe(true)
  })

  it('routes pure English to the mili English slot with English rate/volume', () => {
    const reader = fixture({ englishVolume: 0.7, englishRate: 0.8, rate: 1.2 })
    const plan = chunksFor(reader, 'It took 3.5 hours.')
    expect(plan).toHaveLength(1)
    expect(plan[0]).toMatchObject({ lang: 'en', engine: 'ai' })
    expect(plan[0]!.text).not.toContain('3.5')
    const request = reader.aiRequest(plan[0]!)
    expect(request).toMatchObject({ lang: 'en', volume: 0.7 })
    expect(request.rate).toBeCloseTo(1.2 * 0.8, 5)
  })

  it('falls back to split routing when offline English is disabled', () => {
    const reader = fixture({ englishAi: false })
    const plan = chunksFor(reader, '这个 audio pipeline 很好用。')
    expect(plan.map((chunk: { lang: string }) => chunk.lang)).toEqual(['zh', 'en', 'zh'])
    expect(plan.map((chunk: { engine: string }) => chunk.engine)).toEqual(['ai', 'system', 'ai'])
  })

  it('keeps English on the system voice for the Chinese-only pronunciation route', () => {
    const reader = fixture()
    const plan = chunksFor(reader, '这个 audio pipeline 很好用。', true, true)
    expect(plan.map((chunk: { lang: string }) => chunk.lang)).toEqual(['zh', 'en', 'zh'])
    expect(plan.map((chunk: { engine: string }) => chunk.engine)).toEqual(['ai', 'system', 'ai'])
  })

  it('initializes the English slot before an upcoming English chunk', async () => {
    const reader = fixture()
    reader.isPlaying = true
    const order: string[] = []
    reader.ensureAiReady = vi.fn(async () => {
      order.push('zh')
    })
    reader.ensureEnglishAiReady = vi.fn(async () => {
      order.push('en')
    })
    reader.runSpeechPlan = vi.fn(() => {
      order.push('play')
    })
    await reader.speakWithAi(
      [
        {
          engine: 'ai',
          lang: 'zh',
          text: '你好。',
          nextChunks: [{ lang: 'en', text: 'Hello.' }],
        },
      ],
      0,
      0,
    )
    expect(order).toEqual(['zh', 'en', 'play'])
  })

  it('loads the paired mili English voice from the same bilingual pack', async () => {
    const reader = fixture()
    await reader.ensureEnglishAiReady()
    expect(reader.ai.loadPack).toHaveBeenCalledWith('mili-linxi-en')
    expect(reader.aiSpeech.initEnglish).toHaveBeenCalledTimes(1)
    expect(reader.aiLoadedEnglishVoiceId).toBe('mili-linxi-en')
  })

  it('releases the runtime when switching to another mili voice adapter', () => {
    const reader = fixture()
    reader.aiSpeech.initialized = true
    reader.aiLoadedVoiceId = 'mili-linxi'
    reader.handleAiVoiceChange('mili-linxi', 'mili-suqing')
    expect(reader.aiSpeech.release).toHaveBeenCalledTimes(1)
    expect(reader.aiLoadedVoiceId).toBeNull()
    expect(reader.aiSpeech.setSpeaker).not.toHaveBeenCalled()
  })
})
