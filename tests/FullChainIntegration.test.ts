import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createContext, runInContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
// @ts-ignore -- dev-only ESM helper has no type declarations
import { createMatchaSynth } from '../scripts/lib/matchaSynth.mjs'
// @ts-ignore -- dev-only ESM helper has no type declarations
import { loadMatchaAssets, ROOT } from '../scripts/lib/reading.mjs'
import { Highlighter } from '../src/core/reader/Highlighter'
import { ReaderController } from '../src/core/player/ReaderController'
import { splitLanguageSegments } from '../src/core/text/LanguageSegments'
import { buildSpeechUnits } from '../src/core/text/speechGroups'
import {
  overlayProtectedWords,
  preparePronunciationText,
} from '../src/core/tts/pronunciationGuard'
import { DEFAULT_SETTINGS } from '../src/types'

const MARKERS: Record<number, string> = {
  0x200b: '\\u200b', 0x2060: '\\u2060', 0x2061: '\\u2061',
  0x2062: '\\u2062', 0x2063: '\\u2063',
}
function esc(value: string): string {
  return Array.from(value, (char) => {
    const code = char.codePointAt(0)!
    return MARKERS[code] ?? char
  }).join('')
}

function loadWorker() {
  const denied = (what: string) => () => { throw new Error(`测试不得在 worker 中${what}`) }
  const self: Record<string, unknown> = {
    postMessage: denied('发送消息'), onmessage: () => {},
  }
  const context = createContext({
    self, importScripts: denied('调用 importScripts'), URL, Error, TextDecoder,
    TextEncoder, Uint8Array, Float32Array, Uint16Array, ArrayBuffer, Math,
    JSON, Promise, performance, caches: {
      open: async () => ({ match: async () => undefined }),
    },
  })
  runInContext(
    readFileSync(join(ROOT, 'public/workers/sherpa-tts.worker.js'), 'utf8'),
    context,
  )
  runInContext(
    readFileSync(join(ROOT, 'public/vendor/pinyin-pro.js'), 'utf8'),
    context,
  )
  self.pinyinPro = runInContext('pinyinPro', context)
  runInContext(
    'globalThis.__probe = { createMatchaFrontend, matchaTextToTokens, patchLexicon, utteranceSegments, MATCHA_PUNCTUATION, WORD_JOINER }',
    context,
  )
  return (context as any).__probe
}

function buildFrontend(worker: any) {
  const lexicon = new Uint8Array(readFileSync(
    join(ROOT, 'public/models/matcha-icefall-zh-baker/lexicon.v3.txt'),
  ))
  const overlay = readFileSync(join(ROOT, 'src/core/tts/polyphones.v1.txt'), 'utf8')
  const patched = worker.patchLexicon(lexicon, overlay)
  return worker.createMatchaFrontend(
    new TextDecoder().decode(patched),
    readFileSync(join(ROOT, 'public/models/matcha-icefall-zh-baker/tokens.txt'), 'utf8'),
  )
}

function tokenize(worker: any, frontend: any, text: string): string[] {
  const result = worker.matchaTextToTokens(text, frontend)
  if (!result.supported) throw new Error(`worker 分词失败：${JSON.stringify(text)}`)
  return Array.from(result.tokens) as string[]
}

/** 10ms energy + ZCR DP segmentation, same proxy as lab-diji. */
function segmentSyllables(samples: Float32Array, rate: number, k: number) {
  const frame = Math.max(1, Math.round(rate * 0.01))
  const windows = Math.floor(samples.length / frame)
  const db = new Float64Array(windows)
  const zcr = new Float64Array(windows)
  for (let index = 0; index < windows; index += 1) {
    let sum = 0
    let crossings = 0
    for (let i = 0; i < frame; i += 1) {
      const value = samples[index * frame + i] ?? 0
      sum += value * value
      if (i > 0 && (value >= 0) !== ((samples[index * frame + i - 1] ?? 0) >= 0)) crossings += 1
    }
    const rms = Math.sqrt(sum / frame)
    db[index] = rms > 0 ? Math.max(-80, 20 * Math.log10(rms)) : -80
    zcr[index] = crossings / frame
  }
  const floorDb = -46
  let first = 0
  let last = Math.max(0, windows - 1)
  for (let index = 0; index < windows; index += 1) if (db[index] >= floorDb) { first = index; break }
  for (let index = windows - 1; index >= 0; index -= 1) if (db[index] >= floorDb) { last = index; break }
  const from = Math.max(0, first - 1)
  const to = Math.min(windows, last + 2)
  const n = to - from
  const minDur = 6
  const maxDur = 70
  const target = 16
  const cut = new Float64Array(n + 1).fill(0)
  const usable = new Uint8Array(n + 1)
  for (let position = 1; position < n; position += 1) {
    const index = from + position
    let nextLoud = -80
    for (let d = 1; d <= 15 && index + d < windows; d += 1) {
      nextLoud = Math.max(nextLoud, db[index + d])
    }
    if (db[index] < floorDb && nextLoud < floorDb) continue
    const jump = zcr[Math.min(windows - 1, index + 1)] - zcr[Math.max(0, index - 1)]
    cut[position] = db[index] - 22 * Math.max(0, jump)
    usable[position] = 1
  }
  const INF = Number.POSITIVE_INFINITY
  const dp = Array.from({ length: k + 1 }, () => new Float64Array(n + 1).fill(INF))
  const back = Array.from({ length: k + 1 }, () => new Int32Array(n + 1).fill(-1))
  dp[0][0] = 0
  for (let j = 1; j <= k; j += 1) {
    for (let i = j * minDur; i <= n - (k - j) * minDur; i += 1) {
      for (let length = minDur; length <= maxDur; length += 1) {
        const prev = i - length
        if (prev < (j - 1) * minDur) break
        if (dp[j - 1][prev] === INF) continue
        if (j !== k && !usable[i]) continue
        const value = dp[j - 1][prev] + (j === k ? 0 : cut[i])
          + 0.9 * ((length - target) / 10) ** 2
        if (value < dp[j][i]) { dp[j][i] = value; back[j][i] = length }
      }
    }
  }
  let boundaries: number[]
  if (dp[k][n] === INF) boundaries = Array.from({ length: k + 1 }, (_, i) => Math.round(n * i / k))
  else {
    boundaries = [n]
    let position = n
    for (let j = k; j >= 1; j -= 1) {
      position -= back[j][position]
      boundaries.unshift(position)
    }
  }
  return boundaries.slice(0, k).map((start, index) => {
    const end = boundaries[index + 1]
    const view = samples.subarray((from + start) * frame, Math.min(samples.length, (from + end) * frame))
    let sum = 0
    for (const value of view) sum += value ** 2
    const rms = Math.sqrt(sum / Math.max(1, view.length))
    return {
      ms: Math.round(view.length / rate * 10000) / 10,
      db: Math.round(Math.max(-120, rms > 0 ? 20 * Math.log10(rms) : -120) * 10) / 10,
    }
  })
}

interface Case {
  id: string
  text: string
  target: string
  expectedJoin: 'clause' | 'dialogue'
}

const CASES: Case[] = [
  {
    id: 's1',
    text: '可惜汤川看穿了此偷梁换柱之法，石神因而向警方自首。',
    target: '此',
    expectedJoin: 'clause',
  },
  {
    id: 's2',
    text: '“怎么了？”草薙问岸谷。',
    target: '么',
    expectedJoin: 'dialogue',
  },
]

describe('完整原句穿透 Highlighter → Worker', () => {
  for (const testCase of CASES) {
    it(`${testCase.id} ${testCase.text}`, async () => {
      document.body.innerHTML = `<p>${testCase.text}</p>`
      const highlighter = new Highlighter(document, 0)
      console.log(`\n===== ${testCase.id} ${testCase.text} =====`)
      console.log('Highlighter sentences:', highlighter.sentences.map((s) => ({
        text: esc(s.text), speechText: esc(s.speechText), dialogue: s.dialogue,
      })))

      const units = buildSpeechUnits(highlighter.sentences)
      console.log('buildSpeechUnits:', units.map((unit) => ({
        text: esc(unit.text), speechText: esc(unit.speechText),
      })))

      const worker = loadWorker()
      const frontend = buildFrontend(worker)
      const assets = await loadMatchaAssets()
      const protectedWords = overlayProtectedWords(assets.overlayText)
      const synth = await createMatchaSynth()
      const acoustics: Array<Record<string, unknown>> = []
      const joins: string[] = []

      try {
        for (const unit of units) {
          for (const segment of splitLanguageSegments(unit.speechText)) {
            const prepared = preparePronunciationText(segment.text, protectedWords)
            const marker = testCase.expectedJoin === 'clause' ? '\u2063' : '\u2062'
            expect(segment.text).toContain(marker)
            expect(prepared).toContain(marker)
            const tokens = tokenize(worker, frontend, prepared)
            const parts = worker.utteranceSegments(prepared, true)
            console.log('language segment :', esc(segment.text))
            console.log('prepared         :', esc(prepared))
            console.log('worker tokens    :', JSON.stringify(tokens))
            console.log('worker segments  :', JSON.stringify(parts))
            if (!parts) continue
            const rendered = parts.map((part: any) => synth.generate(tokenize(worker, frontend, part.text)))
            rendered.forEach((result: any, index: number) => {
              const join = parts[index].joinBefore
              if (join) joins.push(join)
              const partText = String(parts[index].text)
              const chars = Array.from(partText).filter((char) => /\p{Script=Han}/u.test(char))
              const targetIndex = chars.indexOf(testCase.target)
              const measurement: Record<string, unknown> = {
                text: esc(partText),
                joinBefore: join,
                durationMs: Math.round(result.samples.length / result.sampleRate * 10000) / 10,
              }
              if (targetIndex >= 0) {
                measurement.target = {
                  char: testCase.target,
                  ...segmentSyllables(Float32Array.from(result.samples), result.sampleRate, chars.length)[targetIndex],
                }
              }
              acoustics.push(measurement)
            })
          }
        }
      } finally {
        synth.free()
      }

      console.log('acoustics:', JSON.stringify(acoustics))
      expect(joins).toContain(testCase.expectedJoin)
      expect(acoustics.some((item) => item.target)).toBe(true)

      const controller = Object.assign(Object.create(ReaderController.prototype), {
        settings: { ...DEFAULT_SETTINGS, engine: 'sherpa' },
      }) as any
      expect(controller.aiRequest({ lang: 'zh', text: testCase.text, rate: 1 }))
        .toMatchObject({ dialogueGapMs: 60, frontendVersion: 'matcha-g2p-v1' })
    }, 30000)
  }
})

describe('短问句家族 ID-7 边界 token', () => {
  const worker = loadWorker()
  const frontend = buildFrontend(worker)

  it('三句完整原句在强问号前注入恰好一个 "#7', () => {
    const cases: Array<[string, string[]]> = [
      [
        '“怎么了？”\u2062草薙问岸谷。',
        ['zen3', 'me', 'le', '"', '?', 'cao3', 'ti4', 'wen4', 'an4', 'gu3', '.'],
      ],
      [
        '“什么？”\u2062他问道。',
        ['shen2', 'me', '"', '?', 'ta1', 'wen4', 'dao4', '.'],
      ],
      [
        '“为什么？”\u2062草薙问。',
        ['wei4', 'shen2', 'me', '"', '?', 'cao3', 'ti4', 'wen4', '.'],
      ],
    ]
    for (const [text, expected] of cases) {
      expect(tokenize(worker, frontend, text)).toEqual(expected)
    }
  })

  it('句中用法与双语气词不误插 "#7', () => {
    expect(tokenize(worker, frontend, '“怎么回事？”他说。')).toEqual([
      'zen3', 'me', 'hui2', 'shi4', '?', 'ta1', 'shuo1', '.',
    ])
    expect(tokenize(worker, frontend, '为什么不说话？')).toEqual([
      'wei4', 'shen2', 'me', 'bu4', 'shuo1', 'hua4', '?',
    ])
    expect(tokenize(worker, frontend, '“怎么了呢？”他问。')).toEqual([
      'zen3', 'me', 'le', 'ne', '?', 'ta1', 'wen4', '.',
    ])
  })

  it('词条已带 "#7 时不重复注入', () => {
    const previous = frontend.entries.get('怎么了')
    frontend.entries.set('怎么了', ['zen3', 'me', 'le', '"'])
    try {
      expect(tokenize(worker, frontend, '怎么了？')).toEqual(['zen3', 'me', 'le', '"', '?'])
    } finally {
      if (previous === undefined) frontend.entries.delete('怎么了')
      else frontend.entries.set('怎么了', previous)
    }
  })
})
