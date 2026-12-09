#!/usr/bin/env node
// Dev-only forensic comparison for the swallowed 「递」 in 「他把书递给了我。」
// and 「把饼递给笹垣。」.
//
// Produces, for each sentence, five candidates with RAW and ENHANCED audio:
//   A  current production chain (normalize -> phrasing -> guard -> worker G2P)
//   B1 light punctuation boundary  (comma token before 递)
//   B2 silent boundary token       (quote token, tokens.txt id 7, before 递)
//   C  word-boundary utterance split (他把书 | 递给了我) joined with a ~25ms gap
//   D  speed 0.92 reference        (model duration sensitivity)
//
// Also prints the exact stage strings, the worker's real token stream (same
// node:vm frontend the shipped worker builds), the trained non-Han tokens, and
// a syllable-level DP segmentation of raw/enhanced PCM (duration + RMS).
//
// Outputs (gitignored): scripts/out/lab-diji.json, scripts/out/lab-diji/index.html + *.wav
// Page assets live under scripts/out so they never enter the deployed public/.
// This is the 2026-12-09 evidence generator for the chosen plan C; variant A is
// the pre-C baseline (U+2061 is skipped by the G2P tokenizer, so its token
// stream is unchanged by the production rule).
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createContext, runInContext } from 'node:vm'
import { loadFrontendSpeech, prepareFrontendSpeechText } from './lib/frontendSpeech.mjs'
import { loadMatchaAssets, ROOT } from './lib/reading.mjs'
import { createMatchaSynth } from './lib/matchaSynth.mjs'

const WORKER_PATH = join(ROOT, 'public', 'workers', 'sherpa-tts.worker.js')
const VENDOR_PATH = join(ROOT, 'public', 'vendor', 'pinyin-pro.js')
const PAGE_DIR = join(ROOT, 'scripts', 'out', 'lab-diji')
const JSON_OUT = join(ROOT, 'scripts', 'out', 'lab-diji.json')
const SENTENCES = [
  { id: 's1', text: '他把书递给了我。', chars: ['他', '把', '书', '递', '给', '了', '我'] },
  { id: 's2', text: '把饼递给笹垣。', chars: ['把', '饼', '递', '给', '笹', '垣'] },
]

// ---------------------------------------------------------------- worker ----

function loadWorker() {
  const denied = (what) => () => {
    throw new Error(`分析脚本不得在 worker 中${what}`)
  }
  const self = { postMessage: denied('发送消息'), onmessage: () => {} }
  const context = createContext({
    self,
    importScripts: denied('调用 importScripts'),
    URL, Error, TextDecoder, TextEncoder,
    Uint8Array, Float32Array, Uint16Array, ArrayBuffer,
    Math, JSON, Promise,
    performance: { now: () => 0 },
    caches: { open: async () => ({ match: async () => undefined }) },
  })
  runInContext(readFileSync(WORKER_PATH, 'utf8'), context)
  runInContext(readFileSync(VENDOR_PATH, 'utf8'), context)
  self.pinyinPro = runInContext('pinyinPro', context)

  const pick = (name) => runInContext(name, context)
  return {
    createMatchaFrontend: pick('createMatchaFrontend'),
    matchaTextToTokens: pick('matchaTextToTokens'),
    contextPolyphoneTokens: pick('contextPolyphoneTokens'),
    patchLexicon: pick('patchLexicon'),
    enhancePcm: pick('enhancePcm'),
    trimForSeamlessJoin: pick('trimForSeamlessJoin'),
    MATCHA_PUNCTUATION: pick('MATCHA_PUNCTUATION'),
    WORD_JOINER: pick('WORD_JOINER'),
  }
}

function buildFrontend(worker) {
  const lexiconBytes = new Uint8Array(readFileSync(
    join(ROOT, 'public', 'models', 'matcha-icefall-zh-baker', 'lexicon.v3.txt'),
  ))
  const overlayText = readFileSync(
    join(ROOT, 'src', 'core', 'tts', 'polyphones.v1.txt'), 'utf8',
  )
  const patched = worker.patchLexicon(lexiconBytes, overlayText)
  const lexiconText = new TextDecoder().decode(patched)
  const tokensText = readFileSync(
    join(ROOT, 'public', 'models', 'matcha-icefall-zh-baker', 'tokens.txt'), 'utf8',
  )
  return worker.createMatchaFrontend(lexiconText, tokensText)
}

function tokenize(worker, frontend, text) {
  const result = worker.matchaTextToTokens(text, frontend)
  if (!result.supported) {
    throw new Error(`分词失败（${result.reason} @ ${result.index}）：${JSON.stringify(text)}`)
  }
  return Array.from(result.tokens)
}

/**
 * char -> token mapping that mirrors the worker's appendRange. The context
 * polyphone override only rewrites single-character readings (same phone
 * count), so span boundaries are identical to the worker's.
 */
function mapChars(worker, frontend, text, tokens) {
  const chars = Array.from(text)
  const mapping = []
  let tokenIndex = 0
  let index = 0
  const boundaries = new Set([worker.WORD_JOINER, '\u2060', '\u2061'])
  while (index < chars.length) {
    const char = chars[index]
    if (boundaries.has(char)) {
      index += 1
      continue
    }
    const punctuation = worker.MATCHA_PUNCTUATION[char]
    if (punctuation) {
      mapping.push({
        char, charIndex: index, span: char, phones: punctuation,
        tokenStart: tokenIndex, tokenEnd: tokenIndex + punctuation.length, source: 'punct',
      })
      tokenIndex += punctuation.length
      index += 1
      continue
    }
    let matched = 0
    let reading = null
    for (let length = Math.min(frontend.maxWordLength, chars.length - index);
      length >= 1; length -= 1) {
      const candidate = chars.slice(index, index + length).join('')
      const value = frontend.entries.get(candidate)
      if (value === undefined) continue
      matched = length
      reading = value
      break
    }
    if (!reading) {
      throw new Error(`无法在 ${JSON.stringify(text)} 中映射第 ${index} 个字符`)
    }
    const phones = Array.from(reading)
    // Lexicon rows may append the silent boundary token (id 7) after the
    // reading, e.g. 笹垣 "ti4 yuan2 \"". It is not a syllable.
    const corePhones = phones.filter((phone) => phone !== '"')
    const extras = phones.length - corePhones.length
    if (corePhones.length !== matched) {
      mapping.push({
        char, charIndex: index, span: chars.slice(index, index + matched).join(''),
        phones, tokenStart: tokenIndex, tokenEnd: tokenIndex + phones.length, source: 'word',
      })
      index += matched
      tokenIndex += phones.length
      continue
    }
    for (let offset = 0; offset < matched; offset += 1) {
      mapping.push({
        char: chars[index + offset],
        charIndex: index + offset,
        span: chars.slice(index, index + matched).join(''),
        phones: [corePhones[offset]],
        tokenStart: tokenIndex + offset,
        tokenEnd: tokenIndex + offset + 1 + (offset === matched - 1 ? extras : 0),
        source: 'word',
      })
    }
    index += matched
    tokenIndex += phones.length
  }
  if (tokenIndex !== tokens.length) {
    throw new Error(`字符映射 token 数 ${tokenIndex} ≠ worker ${tokens.length}：${JSON.stringify(text)}`)
  }
  return mapping
}

// ------------------------------------------------------------------ DSP ----

function writeWav(path, samples) {
  const count = samples.length
  const buffer = Buffer.alloc(44 + count * 2)
  buffer.write('RIFF', 0)
  buffer.writeUInt32LE(36 + count * 2, 4)
  buffer.write('WAVE', 8)
  buffer.write('fmt ', 12)
  buffer.writeUInt32LE(16, 16)
  buffer.writeUInt16LE(1, 20)
  buffer.writeUInt16LE(1, 22)
  buffer.writeUInt32LE(22050, 24)
  buffer.writeUInt32LE(22050 * 2, 28)
  buffer.writeUInt16LE(2, 32)
  buffer.writeUInt16LE(16, 34)
  buffer.write('data', 36)
  buffer.writeUInt32LE(count * 2, 40)
  for (let index = 0; index < count; index += 1) {
    const value = Math.max(-1, Math.min(1, samples[index]))
    buffer.writeInt16LE(Math.round(value < 0 ? value * 0x8000 : value * 0x7fff), 44 + index * 2)
  }
  writeFileSync(path, buffer)
}

function toFloat(samples) {
  return Float32Array.from(samples)
}

/**
 * Energy + zero-crossing DP segmentation of `k` syllables.
 *
 * A boundary must sit at a low-energy dip (or inside a pause shorter than
 * 150ms), gets a discount when speech bursts right after it (fricative/stop
 * onset) and pays a penalty for deviating from the typical 160ms syllable.
 * That reproduces the dip structure verified by hand on the 10ms envelope:
 * 书/递 and 递/给 are bounded by -46dB and -62dB valleys. Co-articulated
 * pairs (s1 了/我) still split inside one voiced stretch, so a segment that is
 * both short and much quieter than its neighbour is flagged `tailOf`.
 */
function segmentSyllables(samples, rate, k, options = {}) {
  const frameMs = options.frameMs ?? 10
  const frame = Math.max(1, Math.round(rate * frameMs / 1000))
  const offsetSamples = options.range?.[0] ?? 0
  const endSamples = options.range?.[1] ?? samples.length
  const offsetMs = (offsetSamples / rate) * 1000
  const view = samples.subarray(offsetSamples, endSamples)
  const windows = Math.floor(view.length / frame)
  const db = new Float64Array(windows)
  const zcr = new Float64Array(windows)
  for (let index = 0; index < windows; index += 1) {
    let sum = 0
    let crossings = 0
    const offset = index * frame
    for (let i = 0; i < frame; i += 1) {
      const value = view[offset + i] ?? 0
      sum += value * value
      if (i > 0 && (value >= 0) !== ((view[offset + i - 1] ?? 0) >= 0)) crossings += 1
    }
    const rms = Math.sqrt(sum / frame)
    db[index] = rms > 0 ? Math.max(-80, 20 * Math.log10(rms)) : -80
    zcr[index] = crossings / frame
  }
  const floorDb = options.floorDb ?? -46
  let first = -1
  let last = -1
  for (let index = 0; index < windows; index += 1) if (db[index] >= floorDb) { first = index; break }
  for (let index = windows - 1; index >= 0; index -= 1) if (db[index] >= floorDb) { last = index; break }
  if (first < 0) {
    first = 0
    last = Math.max(0, windows - 1)
  }
  const from = Math.max(0, first - 1)
  const to = Math.min(windows, last + 2)
  const n = to - from
  const millisPerFrame = frameMs
  const minDur = Math.max(6, Math.round(60 / millisPerFrame))
  const maxDur = Math.round(700 / millisPerFrame)
  const target = Math.round(160 / millisPerFrame)
  const lambda = options.lambda ?? 0.9
  const jumpWeight = options.jumpWeight ?? 22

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
    cut[position] = db[index] - jumpWeight * Math.max(0, jump)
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
        const extra = (j === k ? 0 : cut[i])
          + lambda * ((length - target) / 10) ** 2
        const value = dp[j - 1][prev] + extra
        if (value < dp[j][i]) {
          dp[j][i] = value
          back[j][i] = length
        }
      }
    }
  }
  let boundaries
  if (dp[k][n] === INF) {
    boundaries = []
    for (let index = 0; index <= k; index += 1) boundaries.push(Math.round((n * index) / k))
  } else {
    boundaries = [n]
    let position = n
    for (let j = k; j >= 1; j -= 1) {
      position -= back[j][position]
      boundaries.unshift(position)
    }
  }

  const segments = []
  for (let index = 0; index < k; index += 1) {
    const startWindow = from + boundaries[index]
    const endWindow = from + boundaries[index + 1]
    const startSample = startWindow * frame
    const endSample = Math.min(view.length, endWindow * frame)
    let sum = 0
    let segPeak = 0
    for (let i = startSample; i < endSample; i += 1) {
      sum += view[i] ** 2
      const magnitude = Math.abs(view[i])
      if (magnitude > segPeak) segPeak = magnitude
    }
    const count = Math.max(1, endSample - startSample)
    const segRms = Math.sqrt(sum / count)
    segments.push({
      startSample: offsetSamples + startSample,
      endSample: offsetSamples + endSample,
      startMs: offsetMs + startWindow * millisPerFrame,
      endMs: offsetMs + endWindow * millisPerFrame,
      ms: (count / rate) * 1000,
      rms: segRms,
      db: segRms > 0 ? 20 * Math.log10(segRms) : -120,
      peak: segPeak,
    })
  }
  for (let index = 1; index < segments.length; index += 1) {
    const current = segments[index]
    const previous = segments[index - 1]
    if (current.ms < 100 && current.db < previous.db - 5) current.tailOf = index - 1
  }
  return segments
}

/** Longest internal silence (>=100ms) that has speech on both sides. */
function findInternalPause(samples, rate) {
  const frame = Math.round(rate * 0.01)
  const windows = Math.floor(samples.length / frame)
  const db = new Float64Array(windows)
  for (let index = 0; index < windows; index += 1) {
    let sum = 0
    for (let i = 0; i < frame; i += 1) sum += (samples[index * frame + i] ?? 0) ** 2
    const rms = Math.sqrt(sum / frame)
    db[index] = rms > 0 ? Math.max(-80, 20 * Math.log10(rms)) : -80
  }
  const floorDb = -46
  let best = null
  let runStart = -1
  for (let index = 0; index <= windows; index += 1) {
    const silent = index < windows && db[index] < floorDb
    if (silent) {
      if (runStart < 0) runStart = index
      continue
    }
    if (runStart >= 0) {
      const frames = index - runStart
      const startMs = runStart * 10
      const endMs = index * 10
      const valid = frames >= 10 && startMs > 300 && endMs < (samples.length / rate) * 1000 - 200
      if (valid && (!best || frames > best.frames)) best = { frames, startMs, endMs }
      runStart = -1
    }
  }
  return best
}

/**
 * Segment `chars` with explicit phrase ranges when the audio contains a
 * synthesised pause (comma) or a hard part join. Boundaries are never placed
 * inside a long silence: the pause belongs to the phrase that precedes it.
 */
function segmentSyllablesByPlan(samples, rate, chars, plan) {
  let ranges = null
  if (plan?.ranges) {
    ranges = plan.ranges
  } else if (plan?.pauseSplit) {
    const pause = findInternalPause(samples, rate)
    if (pause) {
      const splitIndex = chars.indexOf('递')
      ranges = [
        { range: [0, Math.round(pause.startMs * rate / 1000)], k: splitIndex },
        { range: [Math.round(pause.endMs * rate / 1000), samples.length], k: chars.length - splitIndex },
      ]
    }
  }
  if (!ranges) return segmentSyllables(samples, rate, chars.length)
  const segments = []
  for (const range of ranges) {
    segments.push(...segmentSyllables(samples, rate, range.k, { range: range.range }))
  }
  for (let index = 1; index < segments.length; index += 1) {
    const current = segments[index]
    const previous = segments[index - 1]
    if (current.ms < 100 && current.db < previous.db - 5) current.tailOf = index - 1
  }
  return segments
}

/** Trim a part to speech with a tight margin, then fade the margins. */
function tightTrim(samples, rate, headMs = 8, tailMs = 8) {
  const frame = Math.max(1, Math.round(rate * 0.005))
  const windows = Math.floor(samples.length / frame)
  const rms = []
  let peak = 0
  for (let index = 0; index < windows; index += 1) {
    let sum = 0
    for (let i = 0; i < frame; i += 1) sum += samples[index * frame + i] ** 2
    const value = Math.sqrt(sum / frame)
    rms.push(value)
    if (value > peak) peak = value
  }
  const floor = Math.min(peak * 0.004, 0.0012)
  let first = -1
  let last = -1
  for (let index = 0; index < windows; index += 1) {
    if (rms[index] < floor) continue
    if (first < 0) first = index
    last = index
  }
  if (first < 0) return samples
  const from = Math.max(0, first * frame - Math.round(rate * headMs / 1000))
  const to = Math.min(samples.length, (last + 1) * frame + Math.round(rate * tailMs / 1000))
  const out = samples.slice(from, to)
  const fade = Math.round(rate * 0.004)
  for (let i = 0; i < Math.min(fade, out.length); i += 1) {
    out[i] *= i / fade
    out[out.length - 1 - i] *= i / fade
  }
  return out
}

function joinWithGap(parts, rate, gapMs) {
  const gap = Math.round(rate * gapMs / 1000)
  const total = parts.reduce((sum, part) => sum + part.length, 0) + gap * (parts.length - 1)
  const out = new Float32Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length + gap
  }
  return out
}

// ----------------------------------------------------------------- text ----

function escapeMarkers(text) {
  return JSON.stringify(text)
    .replace(/\\u200b/g, '\\u200b{词界}')
    .replace(/\\u2060/g, '\\u2060{重置}')
    .replace(/\\u2061/g, '\\u2061{无缝}')
}

function parseTokenIds(tokensText) {
  const ids = new Map()
  const trained = []
  for (const line of String(tokensText).split(/\r?\n/)) {
    const match = /^(\S+)\s+(\d+)\s*$/.exec(line)
    if (!match) continue
    ids.set(match[1], Number(match[2]))
    if (!/^[a-z]+[0-5]?$/.test(match[1])) {
      trained.push({ token: match[1], id: Number(match[2]) })
    }
  }
  return { ids, trained }
}

function displayWidth(text) {
  let width = 0
  for (const char of String(text)) {
    width += /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]/u
      .test(char) ? 2 : 1
  }
  return width
}

function pad(text, width) {
  const value = String(text)
  return value + ' '.repeat(Math.max(0, width - displayWidth(value)))
}

function round1(value) {
  return Math.round(value * 10) / 10
}

// ----------------------------------------------------------------- main ----

async function main() {
  const worker = loadWorker()
  const frontend = buildFrontend(worker)
  const assets = await loadMatchaAssets()
  const tokensText = readFileSync(
    join(ROOT, 'public', 'models', 'matcha-icefall-zh-baker', 'tokens.txt'), 'utf8',
  )
  const { ids: tokenIds, trained } = parseTokenIds(tokensText)
  const overlayWords = new Set(
    String(assets.overlayText).split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'))
      .map((line) => line.split(/\s+/)[0]),
  )

  const fe = await loadFrontendSpeech()
  mkdirSync(PAGE_DIR, { recursive: true })
  const report = { generatedAt: new Date().toISOString(), sentences: [], trainedTokens: trained }

  console.log('== 训练过的非汉字 token（tokens.txt）==')
  for (const item of trained) {
    console.log(`  id ${String(item.id).padStart(4)}  ${JSON.stringify(item.token)}`)
  }
  console.log('')
  console.log('== 词表相关条目 ==')
  for (const word of ['他', '把', '书', '递', '给', '了', '我', '饼', '笹', '垣', '递给', '笹垣']) {
    const base = assets.lexicon.get(word)
    const effective = assets.effective.get(word)
    if (base === undefined && effective === undefined) continue
    const tag = overlayWords.has(word) ? '叠加' : '基础'
    console.log(`  ${pad(word, 4)} ${pad(tag, 4)} ${JSON.stringify(effective ?? base)}`
      + (base !== effective ? `  （词典原值 ${JSON.stringify(base)}）` : ''))
  }
  console.log('')

  const synth = await createMatchaSynth()

  try {
    for (const sentence of SENTENCES) {
      console.log(`===== ${sentence.text} =====`)
      const stages = prepareFrontendSpeechText(sentence.text, assets.overlayText, fe)
      console.log(`normalizeSpeechText : ${escapeMarkers(stages.normalizedText)}`)
      console.log(`planSpeechPhrasing  : ${escapeMarkers(stages.plannedText)}`)
      console.log(`preparePronunciation: ${escapeMarkers(stages.speechText)}`)
      const speechChars = Array.from(stages.speechText)
      const markerPositions = []
      speechChars.forEach((char, index) => {
        if (char === '\u200b') markerPositions.push(`${index}(书|${speechChars[index + 1] ?? '空'})`)
      })
      console.log(`U+200B 位置(字符下标) : ${markerPositions.length ? markerPositions.join(', ') : '无'}`)

      const tokensA = tokenize(worker, frontend, stages.speechText)
      const mapping = mapChars(worker, frontend, stages.speechText, tokensA)
      console.log('tokens(A):')
      mapping.forEach((item, position) => {
        const span = Array.from(item.span).length > 1 ? `词[${item.span}]` : '单字'
        const source = overlayWords.has(item.span) ? '叠加词条' : '词典'
        console.log(`  ${String(position).padStart(2)}  ${pad(item.char, 2)} ${pad(span, 8)}`
          + ` token#${String(item.tokenStart).padStart(2)}  ${pad(item.phones[0], 6)}`
          + ` id ${String(tokenIds.get(item.phones[0]) ?? '?').padStart(4)}  ${source}`)
      })
      // 了 的 C3 上下文消歧明细
      const leIndex = speechChars.indexOf('了')
      if (leIndex >= 0) {
        const contextual = worker.contextPolyphoneTokens(speechChars, leIndex, frontend)
        console.log(`  C3 上下文消歧：了 → ${JSON.stringify(contextual)}（词典基础读音 `
          + `${JSON.stringify(frontend.entries.get('了'))}）`)
      }
      console.log('')

      // candidate token streams
      const variants = []
      variants.push({
        key: 'A', label: 'A · C 方案前基线', note: 'C 之前的 token 流（U+2061 被分词器跳过，等效未拆分）',
        tokens: tokensA, mapping, text: stages.speechText,
      })
      const commaIndex = Array.from(sentence.text).indexOf('递')
      const chars = Array.from(sentence.text)
      const commaText = [...chars.slice(0, commaIndex), '，', ...chars.slice(commaIndex)].join('')
      variants.push({
        key: 'B1', label: 'B1 · 轻停顿（逗号）', note: '在「书/饼」和「递」之间插入逗号 token（训练标点）',
        tokens: tokenize(worker, frontend, commaText),
        text: commaText,
        pauseSplit: true,
      })
      const insertAfterChar = commaIndex - 1
      const insertAt = mapping.find((item) => item.charIndex === insertAfterChar)?.tokenEnd
      if (!Number.isInteger(insertAt)) throw new Error('B2 插入点定位失败')
      variants.push({
        key: 'B2', label: 'B2 · 静默边界 token', note: '在「书/饼」后插入 tokens.txt id 7 的 " 边界 token',
        tokens: [...tokensA.slice(0, insertAt), '"', ...tokensA.slice(insertAt)],
        text: stages.speechText.replace('\u200b', '\u200b"'),
      })
      const splitPoints = Array.from(sentence.text).slice(0, commaIndex).join('')
      const splitRest = Array.from(sentence.text).slice(commaIndex).join('')
      variants.push({
        key: 'C', label: 'C · 词界外分段拼接', note: '两段独立合成：' + splitPoints + ' | ' + splitRest
          + '，各留 8ms 余量 + 10ms 零静音气口（实测约 26ms）',
        parts: [splitPoints, splitRest],
        tokens: null,
        text: `${splitPoints} | ${splitRest}`,
      })
      variants.push({
        key: 'D', label: 'D · 降速参考 speed=0.92', note: '同一 token 流，speed 0.92（仅听感参考，不是修复方案）',
        tokens: tokensA, speed: 0.92, text: stages.speechText,
      })

      const results = []
      for (const variant of variants) {
        let rawSamples
        let tokenCount
        if (variant.parts) {
          const partsRaw = variant.parts.map((text) =>
            toFloat(synth.generate(tokenize(worker, frontend, text)).samples))
          const trimmed = partsRaw.map((part) => tightTrim(part, synth.sampleRate))
          rawSamples = joinWithGap(trimmed, synth.sampleRate, 10)
          tokenCount = variant.parts
            .map((text) => tokenize(worker, frontend, text).length).reduce((a, b) => a + b, 0)
        } else {
          const generated = synth.generate(variant.tokens, variant.speed ? { speed: variant.speed } : {})
          rawSamples = toFloat(generated.samples)
          tokenCount = variant.tokens.length
        }
        const enhanced = toFloat(
          worker.enhancePcm(rawSamples, synth.sampleRate, 1),
        )
        const base = `${sentence.id}-${variant.key}`
        const rawFile = `${base}-raw.wav`
        const enhFile = `${base}-enh.wav`
        writeWav(join(PAGE_DIR, rawFile), rawSamples)
        writeWav(join(PAGE_DIR, enhFile), enhanced)

        const sylRaw = segmentSyllablesByPlan(
          rawSamples, synth.sampleRate, sentence.chars,
          variant.pauseSplit ? { pauseSplit: true } : null,
        )
        const sylEnh = segmentSyllablesByPlan(
          enhanced, synth.sampleRate, sentence.chars,
          variant.pauseSplit ? { pauseSplit: true } : null,
        )
        const perChar = sentence.chars.map((char, index) => ({
          char,
          raw: {
            window: [Math.round(sylRaw[index].startMs), Math.round(sylRaw[index].endMs)],
            ms: round1(sylRaw[index].ms), db: round1(sylRaw[index].db),
            peak: round1(sylRaw[index].peak * 1000) / 1000,
            tailOf: sylRaw[index].tailOf ?? null,
          },
          enh: {
            window: [Math.round(sylEnh[index].startMs), Math.round(sylEnh[index].endMs)],
            ms: round1(sylEnh[index].ms), db: round1(sylEnh[index].db),
            peak: round1(sylEnh[index].peak * 1000) / 1000,
            tailOf: sylEnh[index].tailOf ?? null,
          },
        }))
        const diIndex = sentence.chars.indexOf('递')
        results.push({
          key: variant.key,
          label: variant.label,
          note: variant.note,
          tokenCount,
          speed: variant.speed ?? 1,
          files: { raw: rawFile, enhanced: enhFile },
          durationMs: { raw: round1(rawSamples.length / synth.sampleRate * 1000), enhanced: round1(enhanced.length / synth.sampleRate * 1000) },
          perChar,
          di: { raw: perChar[diIndex].raw, enh: perChar[diIndex].enh },
        })

        console.log(`  ${pad(variant.label, 26)} tokens ${String(tokenCount).padStart(2)}`
          + ` · 总长 raw ${round1(rawSamples.length / synth.sampleRate * 1000)}ms / enh ${round1(enhanced.length / synth.sampleRate * 1000)}ms`)
        console.log(`    ${pad('字', 4)} ${pad('raw 窗口 ms', 14)} ${pad('raw ms', 8)} ${pad('raw dB', 8)} ${pad('enh 窗口 ms', 14)} ${pad('enh ms', 8)} ${pad('enh dB', 8)}`)
        perChar.forEach((item) => {
          const tail = item.raw.tailOf != null || item.enh.tailOf != null ? '  ⚠疑为前字尾音' : ''
          console.log(`    ${pad(item.char, 4)} ${pad(`${item.raw.window[0]}–${item.raw.window[1]}`, 14)}`
            + ` ${pad(item.raw.ms, 8)} ${pad(item.raw.db, 8)}`
            + ` ${pad(`${item.enh.window[0]}–${item.enh.window[1]}`, 14)}`
            + ` ${pad(item.enh.ms, 8)} ${pad(item.enh.db, 8)}`
            + (item.char === '递' ? `   ← 递${tail}` : tail))
        })
        console.log('')
      }

      // ablation cross-check for 递 on the A token stream (raw and enhanced)
      const diMap = mapping.find((item) => item.char === '递')
      const ablation = {}
      if (diMap) {
        const full = synth.generate(tokensA)
        const without = synth.generate(
          tokensA.filter((_, index) => index !== diMap.tokenStart),
        )
        const fullMs = full.samples.length / synth.sampleRate * 1000
        const withoutMs = without.samples.length / synth.sampleRate * 1000
        const fullEnh = worker.enhancePcm(toFloat(full.samples), synth.sampleRate, 1).length / synth.sampleRate * 1000
        const withoutEnh = worker.enhancePcm(toFloat(without.samples), synth.sampleRate, 1).length / synth.sampleRate * 1000
        ablation.rawMs = round1(fullMs - withoutMs)
        ablation.enhancedMs = round1(fullEnh - withoutEnh)
        console.log(`  消融校验（A）：递 raw ${ablation.rawMs}ms / enhanced ${ablation.enhancedMs}ms`)
        console.log('')
      }

      report.sentences.push({
        id: sentence.id,
        text: sentence.text,
        stages: {
          normalized: stages.normalizedText,
          planned: stages.plannedText,
          speech: stages.speechText,
        },
        tokens: tokensA,
        charMapping: mapping.map((item) => ({
          char: item.char, span: item.span, phone: item.phones[0],
          tokenId: tokenIds.get(item.phones[0]) ?? null,
        })),
        ablation,
        variants: results,
      })
    }
  } finally {
    synth.free()
  }

  writeFileSync(JSON_OUT, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  writeFileSync(join(PAGE_DIR, 'index.html'), renderPage(report), 'utf8')
  console.log(`JSON: ${JSON_OUT}`)
  console.log(`试听页: ${join(PAGE_DIR, 'index.html')}`)
  console.log('直接用浏览器打开该 index.html（不在 public/，开发服务器不提供）。')
}

// ----------------------------------------------------------------- page ----

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function markerText(text) {
  return escapeHtml(String(text)
    .replace(/\u200b/g, '⟦词界⟧')
    .replace(/\u2060/g, '⟦重置⟧')
    .replace(/\u2061/g, '⟦无缝⟧'))
}

function renderVariant(sentence, variant) {
  const rows = variant.perChar.map((item) => {
    const flagged = item.raw.tailOf != null || item.enh.tailOf != null
    return `
      <tr${item.char === '递' ? ' class="di"' : ''}>
        <td>${escapeHtml(item.char)}${flagged ? ' <span class="warn" title="能量与上一字连续，切分仅示意">⚠</span>' : ''}</td>
        <td>${item.raw.window[0]}–${item.raw.window[1]}</td>
        <td>${item.raw.ms}</td><td>${item.raw.db}</td>
        <td>${item.enh.window[0]}–${item.enh.window[1]}</td>
        <td>${item.enh.ms}</td><td>${item.enh.db}</td>
      </tr>`
  }).join('')
  const flagged = variant.perChar.some((item) => item.raw.tailOf != null || item.enh.tailOf != null)
  return `
    <div class="card">
      <h3>${escapeHtml(variant.label)}</h3>
      <p class="note">${escapeHtml(variant.note)} · tokens ${variant.tokenCount} · speed ${variant.speed}
        · 总长 raw ${variant.durationMs.raw}ms / enhanced ${variant.durationMs.enhanced}ms
        · 递 raw ${variant.di.raw.window[0]}–${variant.di.raw.window[1]}ms (${variant.di.raw.ms}ms, ${variant.di.raw.db}dB)</p>
      <div class="players">
        <div><span>raw（模型原始 PCM）</span><audio controls preload="none" src="${variant.files.raw}"></audio></div>
        <div><span>enhanced（worker DSP 后，实际听到的）</span><audio controls preload="none" src="${variant.files.enhanced}"></audio></div>
      </div>
      <table>
        <thead><tr><th>字</th><th>raw 窗口 ms</th><th>raw ms</th><th>raw dBFS</th><th>enh 窗口 ms</th><th>enh ms</th><th>enh dBFS</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
      ${flagged ? '<p class="warn">⚠ 该字与前一字处于同一段连续浊音，DP 只能给出估计边界；当作「前字尾音」读更准确。</p>' : ''}
    </div>`
}

function renderPage(report) {
  const sections = report.sentences.map((sentence) => `
    <section>
      <h2>${escapeHtml(sentence.text)}</h2>
      <p class="chain">
        <strong>normalizeSpeechText</strong> → ${markerText(sentence.stages.normalized)}<br/>
        <strong>planSpeechPhrasing</strong> → ${markerText(sentence.stages.planned)}<br/>
        <strong>preparePronunciationText</strong> → ${markerText(sentence.stages.speech)}<br/>
        <strong>worker tokens</strong> → ${sentence.tokens.map((token) => `<code>${escapeHtml(token)}</code>`).join(' ')}
        <br/><strong>字幕象映射</strong> ${sentence.charMapping.map((item) => `${escapeHtml(item.char)}=${escapeHtml(item.phone)}(${item.tokenId ?? '?'})`).join(' · ')}
        ${sentence.ablation.rawMs !== undefined
          ? `<br/><strong>消融校验（A）</strong> 递 raw ${sentence.ablation.rawMs}ms / enhanced ${sentence.ablation.enhancedMs}ms`
          : ''}
      </p>
      ${sentence.variants.map((variant) => renderVariant(sentence, variant)).join('')}
    </section>`).join('')

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>「递」吞音专项对比 · 山岚</title>
<style>
  body { font-family: -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif; margin: 24px auto; max-width: 980px; padding: 0 16px; background: #f6f4ef; color: #2b2b2b; }
  h1 { font-size: 22px; }
  h2 { font-size: 18px; margin-top: 36px; border-bottom: 1px solid #d8d2c4; padding-bottom: 6px; }
  .chain { border: 1px solid #d8d2c4; border-radius: 8px; padding: 10px 12px; line-height: 1.8; font-size: 13px; }
  code { background: #e9e4d8; border-radius: 3px; padding: 0 4px; }
  .card { background: #fffdf8; border: 1px solid #ddd6c8; border-radius: 10px; padding: 12px 14px; margin: 14px 0; }
  .card h3 { margin: 0 0 4px; font-size: 15px; }
  .note { color: #6b6455; font-size: 12px; margin: 0 0 10px; }
  .players { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
  .players span { display: block; font-size: 12px; color: #6b6455; margin-bottom: 4px; }
  audio { width: 100%; height: 34px; }
  table { width: 100%; border-collapse: collapse; margin-top: 10px; font-size: 13px; }
  th, td { border-bottom: 1px solid #eee7d8; padding: 4px 6px; text-align: right; }
  th:first-child, td:first-child { text-align: left; }
  tr.di td { background: #fff3d6; font-weight: 600; }
  .warn { color: #a35300; font-size: 12px; margin: 6px 0 0; }
  .meta { color: #6b6455; font-size: 12px; }
</style>
</head>
<body>
<h1>「递」吞音专项对比 · 山岚（Matcha icefall zh-baker）</h1>
<p class="meta">生成于 ${escapeHtml(report.generatedAt)} · 22.05 kHz · speed 默认 1.0 · 每段 raw 与 enhanced 均为完整整句音频。
音节窗口来自 10ms 能量 + 过零率动态规划切分（低谷取界、160ms 时长先验），「递」两侧是 -46/-62 dB 深谷，误差约 ±20ms；「了/我」等协同发音对只能示意切分。</p>
<p class="meta">训练过的非汉字 token：${report.trainedTokens.map((item) => `<code>${escapeHtml(item.token)}</code>#${item.id}`).join(' · ')}</p>
${sections}
</body>
</html>
`
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error)
  process.exitCode = 1
})
