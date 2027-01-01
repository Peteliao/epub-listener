import { describe, expect, it, vi } from 'vitest'
import { ReaderController } from '../src/core/player/ReaderController'
import { splitLanguageSegments } from '../src/core/text/LanguageSegments'
import { DEFAULT_SETTINGS, type ReaderSettings } from '../src/types'

const PACK = 'lvdou-zh-89kb'
const lvdouVoice = {
  id: 'lvdou',
  lang: 'zh',
  label: '绿豆',
  packId: PACK,
  packName: '绿豆 TTS',
  engine: 'lvdou',
  modelType: 'lvdou',
}
const miliVoice = {
  id: 'mili-linxi',
  lang: 'zh',
  label: '林溪',
  packId: 'mili-zh-suqing',
  packName: 'mili 轻量',
  engine: 'mili',
  modelType: 'mili',
  voiceFile: 'linxi.film.gguf',
}
const voiceById = new Map([lvdouVoice, miliVoice].map((voice) => [voice.id, voice]))

function fixture(settings: Partial<ReaderSettings> = {}) {
  const reader = Object.assign(Object.create(ReaderController.prototype), {
    settings: {
      ...DEFAULT_SETTINGS,
      engine: 'sherpa',
      aiVoiceId: 'lvdou',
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
          lang: 'zh',
          voices: [lvdouVoice],
        },
      ],
      // Even when Kristin is cached, a Chinese-only engine has no
      // engine-compatible English voice, so English must stay on the system.
      englishPack: {
        id: 'piper-en-kristin',
        phase: 'ready',
        lang: 'en',
        voices: [{ id: 'kristin', lang: 'en', label: 'Kristin' }],
      },
    },
    ai: {
      getVoice: vi.fn((id: string) => voiceById.get(id) ?? null),
      getEnglishVoice: vi.fn(() => null),
      selectVoice: vi.fn(() => true),
      loadPack: vi.fn(async (id: string) => ({
        voiceId: id,
        packId: PACK,
        engine: 'lvdou',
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

describe('绿豆 TTS（lvdou）路由', () => {
  it('sends Chinese chunks to 绿豆 and keeps English on the system voice', () => {
    const reader = fixture()
    const plan = chunksFor(reader, '这个 audio pipeline 很好用。')
    expect(plan.map((chunk: { lang: string }) => chunk.lang)).toEqual(['zh', 'en', 'zh'])
    expect(plan.map((chunk: { engine: string }) => chunk.engine)).toEqual([
      'ai',
      'system',
      'ai',
    ])
  })

  it('keeps pure English sentences on the system voice even with englishAi enabled', () => {
    const reader = fixture()
    const plan = chunksFor(reader, 'It took 3.5 hours.')
    expect(plan).toHaveLength(1)
    expect(plan[0]).toMatchObject({ lang: 'en', engine: 'system' })
    expect(reader.ai.getEnglishVoice()).toBeNull()
  })

  it('does not use mili native mixed reading and requests Chinese at the configured rate', () => {
    const reader = fixture({ rate: 1.3, pausePreset: 'relaxed' })
    const plan = chunksFor(reader, '中英 mixed 混排。')
    expect(plan.map((chunk: { lang: string }) => chunk.lang)).toEqual(['zh', 'en', 'zh'])
    const request = reader.aiRequest(plan[0]!)
    expect(request).toMatchObject({ lang: 'zh', rate: 1.3, volume: 1 })
  })

  it('loads and initializes the 绿豆 pack for the Chinese slot', async () => {
    const reader = fixture()
    await reader.ensureAiReady()
    expect(reader.ai.loadPack).toHaveBeenCalledWith('lvdou', undefined)
    expect(reader.aiSpeech.init).toHaveBeenCalledTimes(1)
    expect(reader.aiLoadedVoiceId).toBe('lvdou')
    expect(reader.aiSpeech.initEnglish).not.toHaveBeenCalled()
  })

  it('releases the runtime when switching from mili to 绿豆', () => {
    const reader = fixture()
    reader.aiSpeech.initialized = true
    reader.aiLoadedVoiceId = 'mili-linxi'
    reader.handleAiVoiceChange('mili-linxi', 'lvdou')
    expect(reader.aiSpeech.release).toHaveBeenCalledTimes(1)
    expect(reader.aiLoadedVoiceId).toBeNull()
    expect(reader.aiSpeech.setSpeaker).not.toHaveBeenCalled()
  })
})
