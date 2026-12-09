import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import vm from 'node:vm'
import { describe, expect, it } from 'vitest'
import { DIALOGUE_RESET } from '../src/core/text/speechGroups'
import {
  SEAMLESS_UTTERANCE_RESET,
  UTTERANCE_RESET,
  UTTERANCE_RESET_WORDS,
  WORD_BOUNDARY,
  applySeamlessUtteranceResets,
  applyUtteranceResets,
  preparePronunciationText,
  protectPronunciations,
} from '../src/core/tts/pronunciationGuard'

const root = process.cwd()
const overlay = readFileSync(
  resolve(root, 'src/core/tts/polyphones.v1.txt'),
  'utf8',
)
const workerSource = readFileSync(
  resolve(root, 'public/workers/sherpa-tts.worker.js'),
  'utf8',
)

function overlayReading(word: string): string | undefined {
  for (const line of overlay.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const [key, ...phones] = trimmed.split(/\s+/)
    if (key === word) return phones.join(' ')
  }
  return undefined
}

function loadWorker() {
  const messages: any[] = []
  const context: Record<string, unknown> = {
    console,
    performance,
    Float32Array,
    Uint8Array,
    ArrayBuffer,
    Math,
    Set,
    Map,
    Promise,
    Error,
    Date,
    JSON,
    self: {
      postMessage: (message: any) => messages.push(message),
      close: () => undefined,
      onmessage: null,
    },
  }
  vm.createContext(context)
  vm.runInContext(
    `${workerSource}\n;globalThis.__probe = { utteranceParts, utteranceSegments, joinUtteranceAudio, joinSeamlessUtteranceAudio, joinSegmentedAudio, UTTERANCE_RESET, DIALOGUE_RESET, LONG_CLAUSE_RESET, SEAMLESS_UTTERANCE_RESET, SEAMLESS_FADE_MS, UTTERANCE_RESET_GAP_MS, DEFAULT_DIALOGUE_GAP_MS, LONG_CLAUSE_GAP_MS, EDGE_PAD_HEAD_MS, EDGE_PAD_TAIL_MS, synthesize, slots }`,
    context,
  )
  return { probe: (context as any).__probe, messages }
}

describe('2026-11-11 第五次复听：便宜是音素层问题', () => {
  it('占便宜的「宜」回到标准轻声 yi，且是训练过的轻声音素', () => {
    expect(overlayReading('占便宜')).toBe('" zhan4 pian2 yi')
    const neutrals = readFileSync(
      join(root, 'src/core/tts/trainedNeutrals.v1.txt'),
      'utf8',
    ).split(/\r?\n/).map((line) => line.trim())
    expect(neutrals).toContain('yi')
  })

  it('两个阳平 pian2 + yi2 不再出现在覆盖表的「占便宜」行里', () => {
    expect(overlayReading('占便宜')).not.toContain('yi2')
    expect(overlayReading('占便宜')).toContain('pian2')
  })

  it('便宜本身与同类词没有因为改轻声而被误加整词保护', () => {
    expect(protectPronunciations('一些会占便宜的有钱人')).toBe(
      `一些会${WORD_BOUNDARY}占便宜的有钱人`,
    )
  })
})

describe('2026-11-11 第五次复听：地盘是长句韵律问题', () => {
  it('重置词表只登记复听确认过的词，不含便宜', () => {
    expect(UTTERANCE_RESET_WORDS).toContain('地盘')
    expect(UTTERANCE_RESET_WORDS).not.toContain('占便宜')
  })

  it('在「地盘」前插入 U+2060 + U+200B，且保持幂等', () => {
    const sentence = '朱元璋对张士诚极为头疼，自己只是占了点地盘；'
    const prepared = preparePronunciationText(sentence)
    expect(prepared).toBe(
      `朱元璋对张士诚极为头疼，自己只是占了点${UTTERANCE_RESET}${WORD_BOUNDARY}地盘；`,
    )
    expect(preparePronunciationText(prepared)).toBe(prepared)
    expect(applyUtteranceResets(prepared)).toBe(prepared)
  })

  it('U+2062 短气口不被后续读音保护误删，也不被无缝规则跨越', () => {
    const text = `“怎么了？”${DIALOGUE_RESET}草薙问岸谷。`
    expect(preparePronunciationText(text)).toBe(text)
    expect(preparePronunciationText(preparePronunciationText(text))).toBe(text)
    const withResetWord = `看穿了${DIALOGUE_RESET}地盘之争`
    expect(preparePronunciationText(withResetWord)).toContain(DIALOGUE_RESET)
    const clause = '看穿了\u2063此偷梁换柱之法'
    expect(preparePronunciationText(clause)).toBe(clause)
  })

  it('句首的重置词、更长的复合词、普通保护词都不触发切分', () => {
    expect(preparePronunciationText('地盘很小。')).toBe('地盘很小。')
    const compound = '占了点地盘之争'
    expect(preparePronunciationText(compound)).toBe(
      `占了点${WORD_BOUNDARY}地盘之争`,
    )
    expect(preparePronunciationText(compound)).not.toContain(UTTERANCE_RESET)
    expect(preparePronunciationText('可能是学会计出身的，')).not.toContain(UTTERANCE_RESET)
  })
})

describe('worker 的语句重置', () => {
  it('只在 matcha 中文下按哨兵切成两段', () => {
    const { probe } = loadWorker()
    expect(probe.UTTERANCE_RESET).toBe(UTTERANCE_RESET)
    const text = `自己只是占了点${UTTERANCE_RESET}${WORD_BOUNDARY}地盘；`
    const parts = probe.utteranceParts(text, true)
    expect(parts).toHaveLength(2)
    expect(parts[1]).toContain('地盘')
    for (const part of parts) expect(part).not.toContain(UTTERANCE_RESET)
    expect(probe.utteranceParts(text, false)).toBeNull()
    expect(probe.utteranceParts('没有标记的一句话。', true)).toBeNull()
  })

  it('拼接保留两段 PCM 并在中间留出 120ms 静音', () => {
    const { probe } = loadWorker()
    const a = new Float32Array(100).fill(0.25)
    const b = new Float32Array(70).fill(-0.5)
    const joined = probe.joinUtteranceAudio(
      [{ samples: a, sampleRate: 1000 }, { samples: b, sampleRate: 1000 }],
      1000,
      120,
    )
    expect(joined.sampleRate).toBe(1000)
    expect(joined.samples.length).toBe(100 + 120 + 70)
    expect(joined.samples[0]).toBeCloseTo(0.25)
    expect(joined.samples[99]).toBeCloseTo(0.25)
    expect(joined.samples[100]).toBe(0)
    expect(joined.samples[219]).toBe(0)
    expect(joined.samples[220]).toBeCloseTo(-0.5)
  })

  it('无缝拼接规则按登记字数插入且保持幂等', () => {
    const rules = [{ word: '谢天谢地', after: 2 }]
    const prepared = applySeamlessUtteranceResets('谢天谢地', rules)
    expect(prepared).toBe(`谢天${SEAMLESS_UTTERANCE_RESET}谢地`)
    expect(applySeamlessUtteranceResets(prepared, rules)).toBe(prepared)
    expect(applySeamlessUtteranceResets(`${WORD_BOUNDARY}谢天谢地`, rules))
      .toBe(`${WORD_BOUNDARY}谢天${SEAMLESS_UTTERANCE_RESET}谢地`)
  })

  it('U+2061 只标记无缝拼接段，交叉淡化不插入 120ms 静音', () => {
    const { probe } = loadWorker()
    expect(probe.SEAMLESS_UTTERANCE_RESET).toBe(SEAMLESS_UTTERANCE_RESET)
    const segments = probe.utteranceSegments(`谢天${SEAMLESS_UTTERANCE_RESET}谢地`, true)
    expect(segments).toEqual([
      { text: '谢天', joinBefore: null },
      { text: '谢地', joinBefore: 'seamless' },
    ])
    const joined = probe.joinSeamlessUtteranceAudio(
      [{ samples: new Float32Array(100).fill(0.25), sampleRate: 1000 },
        { samples: new Float32Array(70).fill(-0.5), sampleRate: 1000 }],
      1000,
    )
    expect(joined.samples).toHaveLength(100 + 70 - Math.round(1000 * probe.SEAMLESS_FADE_MS / 1000))
    expect(joined.samples[0]).toBeCloseTo(0.25)
    expect(joined.samples.at(-1)).toBeCloseTo(-0.5)
    expect([...joined.samples].every(Number.isFinite)).toBe(true)
  })

  it('整句只有无缝拼接时不额外加入 120ms 静音', () => {
    const { probe } = loadWorker()
    const results = [
      { samples: new Float32Array(100).fill(0.25), sampleRate: 1000 },
      { samples: new Float32Array(70).fill(-0.5), sampleRate: 1000 },
    ]
    const segments = probe.utteranceSegments(
      `谢天${SEAMLESS_UTTERANCE_RESET}谢地，得救了。`,
      true,
    )
    const joined = probe.joinSegmentedAudio(results, 1000, segments)
    expect(joined.samples).toHaveLength(100 + 70 - Math.round(1000 * probe.SEAMLESS_FADE_MS / 1000))
    expect(joined.samples.slice(80, 100).every((sample: number) => sample === 0)).toBe(false)
  })

  it('真实 synth 任务对「谢天谢地」调用两次合成并无停顿拼接', async () => {
    const { probe, messages } = loadWorker()
    const slot = probe.slots.zh
    slot.ready = true
    slot.modelType = 'matcha'
    slot.sampleRate = 22050
    slot.numSpeakers = 1
    slot.speakerId = 0
    const calls: string[] = []
    slot.tts = {
      generateWithConfig: (text: string) => {
        calls.push(text)
        return { samples: new Float32Array(2205).fill(0.1), sampleRate: 22050 }
      },
    }
    const prepared = preparePronunciationText('“谢天谢地，得救了。”', ['谢天谢地', '谢地'])
    await probe.synthesize({ type: 'synth', jobId: 'seamless', lang: 'zh', epoch: 1, text: prepared, speed: 1 })
    expect(calls).toHaveLength(2)
    expect(calls[0]).toContain('谢天')
    expect(calls[1]).toContain('谢地')
    expect(calls.every((text) => !text.includes(SEAMLESS_UTTERANCE_RESET))).toBe(true)
    const result = messages.find((message) => message.type === 'result')
    const fade = Math.round(22050 * probe.SEAMLESS_FADE_MS / 1000)
    const pads = Math.round(22050 * probe.EDGE_PAD_HEAD_MS / 1000)
      + Math.round(22050 * probe.EDGE_PAD_TAIL_MS / 1000)
    expect(result.samples.byteLength / 4).toBe(2205 * 2 - fade + pads)
  })

  it('真实 synth 任务对含「地盘」的句子调用两次合成，普通句子仍只调用一次', async () => {
    const { probe, messages } = loadWorker()
    const slot = probe.slots.zh
    slot.ready = true
    slot.modelType = 'matcha'
    slot.sampleRate = 22050
    slot.numSpeakers = 1
    slot.speakerId = 0
    const calls: string[] = []
    slot.tts = {
      generateWithConfig: (text: string) => {
        calls.push(text)
        return { samples: new Float32Array(2205).fill(0.1), sampleRate: 22050 }
      },
    }

    const job = (jobId: string, text: string) => ({
      type: 'synth', jobId, lang: 'zh', epoch: 1, text, speed: 1,
    })
    await probe.synthesize(job('reset', preparePronunciationText('自己只是占了点地盘；')))
    expect(calls).toHaveLength(2)
    expect(calls[0]).not.toContain(UTTERANCE_RESET)
    expect(calls[1]).toContain('地盘')
    const resetResult = messages.find((message) => message.type === 'result')
    expect(resetResult).toBeTruthy()
    const pads = Math.round(22050 * probe.EDGE_PAD_HEAD_MS / 1000)
      + Math.round(22050 * probe.EDGE_PAD_TAIL_MS / 1000)
    expect(resetResult.samples.byteLength / 4)
      .toBe(2205 * 2 + Math.round(22050 * 0.12) + pads)

    calls.length = 0
    await probe.synthesize(job('plain', preparePronunciationText('一些会占便宜的有钱人；')))
    expect(calls).toHaveLength(1)
    expect(calls[0]).not.toContain(UTTERANCE_RESET)
  })

  it('U+2062 只按对话段切分，并用可调 40–80ms 间隙拼接', () => {
    const { probe } = loadWorker()
    expect(probe.DIALOGUE_RESET).toBe(DIALOGUE_RESET)
    const text = `“怎么了？”${DIALOGUE_RESET}草薙问岸谷。`
    expect(probe.utteranceSegments(text, true)).toEqual([
      { text: '“怎么了？”', joinBefore: null },
      { text: '草薙问岸谷。', joinBefore: 'dialogue' },
    ])
    expect(probe.utteranceParts(text, true)).toHaveLength(2)
    const results = [
      { samples: new Float32Array(100).fill(0.25), sampleRate: 1000 },
      { samples: new Float32Array(70).fill(-0.5), sampleRate: 1000 },
    ]
    const segments = probe.utteranceSegments(text, true)
    expect(probe.joinSegmentedAudio(results, 1000, segments, 40).samples).toHaveLength(210)
    expect(probe.joinSegmentedAudio(results, 1000, segments, 80).samples).toHaveLength(250)
    // Out-of-range values are clamped rather than silently producing a long gap.
    expect(probe.joinSegmentedAudio(results, 1000, segments, 500).samples).toHaveLength(250)
    expect(probe.joinSegmentedAudio(results, 1000, segments, 1).samples).toHaveLength(210)
  })

  it('U+2063 长句微气口固定 35ms，不受对话 80ms 设置影响', () => {
    const { probe } = loadWorker()
    const text = '可惜汤川看穿了\u2063此偷梁换柱之法。'
    expect(probe.LONG_CLAUSE_RESET).toBe('\u2063')
    expect(probe.utteranceSegments(text, true)).toEqual([
      { text: '可惜汤川看穿了', joinBefore: null },
      { text: '此偷梁换柱之法。', joinBefore: 'clause' },
    ])
    const results = [
      { samples: new Float32Array(100), sampleRate: 1000 },
      { samples: new Float32Array(70), sampleRate: 1000 },
    ]
    const segments = probe.utteranceSegments(text, true)
    expect(probe.joinSegmentedAudio(results, 1000, segments, 80).samples).toHaveLength(205)
  })

  it('真实 synth 任务把引号问句与后句拆成两次请求', async () => {
    const { probe, messages } = loadWorker()
    const slot = probe.slots.zh
    slot.ready = true
    slot.modelType = 'matcha'
    slot.sampleRate = 22050
    slot.numSpeakers = 1
    slot.speakerId = 0
    const calls: string[] = []
    slot.tts = {
      generateWithConfig: (text: string) => {
        calls.push(text)
        return { samples: new Float32Array(2205).fill(0.1), sampleRate: 22050 }
      },
    }
    const text = `“怎么了？”${DIALOGUE_RESET}草薙问岸谷。`
    await probe.synthesize({
      type: 'synth', jobId: 'dialogue', lang: 'zh', epoch: 1,
      text, speed: 1, dialogueGapMs: 60,
    })
    expect(calls).toHaveLength(2)
    expect(calls[0]).toContain('怎么了')
    expect(calls[1]).toContain('草薙')
    expect(calls.every((part) => !part.includes(DIALOGUE_RESET))).toBe(true)
    const result = messages.find((message) => message.type === 'result')
    const pads = Math.round(22050 * probe.EDGE_PAD_HEAD_MS / 1000)
      + Math.round(22050 * probe.EDGE_PAD_TAIL_MS / 1000)
    expect(result.samples.byteLength / 4)
      .toBe(2205 * 2 + Math.round(22050 * 0.06) + pads)
  })
})
