#!/usr/bin/env node
// Dev-only: 「便宜」读音专项排查与对照测试。
//
// 目的有三：
//   1. 只读排查：把 lexicon.v3.txt / polyphones.v1.txt / protectedWords.v1.txt /
//      utteranceResets.v1.txt / seamlessUtteranceResets.v1.txt 里所有含「便宜」的
//      词条连同实际拼音、异常字符（" / U+200B / 中文引号）列清楚。
//   2. 对照测试：同一批句子在四种读音/边界配置下真实 WASM 合成，比较「便」「宜」
//      两个音节的 tokens 序列与时长贡献。
//   3. 盲听包：导出 listen.html，每个句子给出随机顺序的样本，供人工盲听。
//
// 用法:
//   node scripts/lab-pianyi.mjs
//   node scripts/lab-pianyi.mjs --out=scripts/out/lab-pianyi
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createContext, runInContext } from 'node:vm'
import { join, resolve } from 'node:path'
import {
  BOUNDARY_PHONE, ROOT, loadMatchaAssets, maxWordLength, parseOverlay,
} from './lib/reading.mjs'
import { sentenceTokens } from './lib/fusionRisk.mjs'
import { analyzeWindowF0, segmentSyllables } from './lib/syllables.mjs'
import { createMatchaSynth } from './lib/matchaSynth.mjs'
import { writeWav } from './lib/wav.mjs'
import {
  applySeamlessUtteranceResets, applyUtteranceResets, buildRuntimeLexicon,
  loadWordLists, overlayProtectedWords, protectPronunciations,
} from './lib/wordFamily.mjs'

const WORKER_PATH = 'public/workers/sherpa-tts.worker.js'
// Matcha 的波形是随机的：音节切分与 F0 段数都跟着波形走，同一句合成多次会有几十毫秒
// 的漂移。消融时长是确定的，音节切分/F0 取 N 次独立采样的中位数。
const DRAWS = 3
const UTTERANCE_RESET_GAP_MS = 120
const TABLES = [
  { id: 'lexicon', label: 'lexicon.v3.txt（音色包基础词典）', path: 'public/models/matcha-icefall-zh-baker/lexicon.v3.txt' },
  { id: 'polyphones', label: 'polyphones.v1.txt（人工覆盖表）', path: 'src/core/tts/polyphones.v1.txt' },
  { id: 'protected', label: 'protectedWords.v1.txt（整词保护表）', path: 'src/core/tts/protectedWords.v1.txt' },
  { id: 'resets', label: 'utteranceResets.v1.txt（语句重置表）', path: 'src/core/tts/utteranceResets.v1.txt' },
  { id: 'seamless', label: 'seamlessUtteranceResets.v1.txt（无缝拼接表）', path: 'src/core/tts/seamlessUtteranceResets.v1.txt' },
]

// 「便宜」族：便读 pian、宜读轻声。便宜从事 / 便宜施行 / 便宜行事 是文言 bian4
// 义，明确排除。
const PIANYI_FAMILY = new Set([
  '便宜', '占便宜', '小便宜', '捡便宜', '讨便宜', '贪便宜', '便宜货',
  '不便宜', '就便宜', '以便宜', '得便宜', '趁便宜', '大便宜',
])
const PIANYI_EXCLUDED = new Set(['便宜从事', '便宜施行', '便宜行事'])

// 四个典型语境，覆盖裸词与两个三字词、形容词与动词两种用法。
const CONTEXTS = [
  { id: 'c1', label: '裸词·形容词', sentence: '这东西很便宜。', word: '便宜', charOffset: 0 },
  { id: 'c2', label: '裸词·定语', sentence: '买点便宜的衣服。', word: '便宜', charOffset: 0 },
  { id: 'c3', label: '三字词·贪小便宜', sentence: '贪小便宜吃大亏。', word: '小便宜', charOffset: 1 },
  { id: 'c4', label: '三字词·占便宜', sentence: '占便宜没够。', word: '占便宜', charOffset: 1 },
  // 孤立词对照：仓库旧结论（「便宜」单独念，pian2+yi2 融成一段长升调）是在孤立词上
  // 量的。句内长句的韵律与孤立词不同，必须分开量，否则两批数据不能互相引用。
  { id: 'c5', label: '孤立词对照', sentence: '便宜。', word: '便宜', charOffset: 0 },
]

// 四个对照组。prod 是生产默认；noquote / nozwsp 是单因子拆解，用来给差异
// 归因；toned 是用户提出的「去掉 " 与 U+200B 并统一带调 pian2 yi2」。
const VARIANTS = [
  { id: 'prod', label: '生产默认（当前读音 & 边界配置）', quote: 'keep', zwsp: 'keep', yi: 'keep' },
  { id: 'noquote', label: '单因子：去掉「"」静音边界', quote: 'drop', zwsp: 'keep', yi: 'keep' },
  { id: 'nozwsp', label: '单因子：去掉 U+200B 零宽边界', quote: 'keep', zwsp: 'drop', yi: 'keep' },
  { id: 'toned', label: '组合：去「"」+ 去 U+200B + 统一带调 pian2 yi2', quote: 'drop', zwsp: 'drop', yi: 'yi2' },
]

const MARKERS = {
  zwsp: { cp: 0x200b, label: 'U+200B' },
  wordJoiner: { cp: 0x2060, label: 'U+2060' },
  nbsp: { cp: 0x00a0, label: 'U+00A0' },
  bom: { cp: 0xfeff, label: 'U+FEFF' },
}
const CJK_QUOTES = new Set(['\u201c', '\u201d', '\u2018', '\u2019', '\u300c', '\u300d', '\u300e', '\u300f'])
const HAN = /\p{Script=Han}/u

// ------------------------------------------------------------------ args ----

function parseArgs(argv) {
  const options = { out: resolve(ROOT, 'scripts/out/lab-pianyi'), renderOnly: false }
  for (const arg of argv) {
    if (arg.startsWith('--out=')) options.out = resolve(ROOT, arg.slice(6))
    else if (arg === '--render-only') options.renderOnly = true
    else if (arg === '--help' || arg === '-h') {
      console.log('用法: node scripts/lab-pianyi.mjs [--out=<dir>] [--render-only]')
      console.log('  --render-only  只用已有的 report.json 重画 report.md / listen.html（不再合成）')
      process.exit(0)
    } else console.warn('未知参数：' + arg)
  }
  return options
}

// ------------------------------------------------------------- 只读排查 ----

function marksOf(line) {
  const marks = []
  for (const char of line) {
    const cp = char.codePointAt(0)
    if (char === '"') marks.push('ASCII 双引号 U+0022')
    else if (CJK_QUOTES.has(char)) marks.push('中文引号 U+' + cp.toString(16).toUpperCase().padStart(4, '0'))
    else if (char === "'") marks.push('ASCII 单引号 U+0027')
    for (const info of Object.values(MARKERS)) {
      if (cp === info.cp) marks.push(info.label)
    }
  }
  return [...new Set(marks)]
}

function isEntry(line) {
  const trimmed = line.trim()
  return Boolean(trimmed) && !trimmed.startsWith('#')
}

/**
 * 读音行拆成「词 + 音素」。音素里的 " 是 ID-7 静音边界标记，不是读音。
 */
function splitEntry(trimmed) {
  const parts = trimmed.split(/\s+/)
  const word = parts[0]
  const phones = parts.slice(1)
  return { word, phones, hasQuote: phones.includes(BOUNDARY_PHONE) }
}

/** 词条里「宜」对应的音素：便宜族的最后一个音素。 */
function yiPhoneOf(phones) {
  const real = phones.filter((phone) => phone !== BOUNDARY_PHONE)
  return real.length ? real[real.length - 1] : null
}

function scanTables() {
  const tables = []
  for (const table of TABLES) {
    const raw = readFileSync(resolve(ROOT, table.path), 'utf8')
    const lines = raw.split(/\r?\n/)
    const rows = []
    const invisible = []
    lines.forEach((line, index) => {
      const hasBianyi = line.includes('\u4fbf\u5b9c')
      const hasBian = line.includes('\u4fbf')
      const hasYi = line.includes('\u5b9c')
      if (!hasBianyi && !hasBian && !hasYi) return
      const trimmed = line.trim()
      const marks = marksOf(line)
      if (marks.some((mark) => mark.startsWith('U+'))) invisible.push({ line: index + 1, marks })
      const record = {
        line: index + 1,
        kind: !trimmed ? 'blank' : trimmed.startsWith('#') ? 'comment' : 'entry',
        hasBianyi,
        marks,
        text: trimmed,
      }
      if (record.kind === 'entry') {
        const parsed = splitEntry(trimmed)
        record.word = parsed.word
        record.phones = parsed.phones
        record.hasQuote = parsed.hasQuote
        if (hasBianyi) {
          record.yiPhone = yiPhoneOf(parsed.phones)
          record.family = PIANYI_FAMILY.has(parsed.word)
            ? 'family'
            : PIANYI_EXCLUDED.has(parsed.word) ? 'excluded' : 'other'
        }
      }
      rows.push(record)
    })
    tables.push({
      id: table.id,
      label: table.label,
      path: table.path,
      totalLines: lines.length,
      entryRows: rows.filter((row) => row.kind === 'entry'),
      commentRows: rows.filter((row) => row.kind === 'comment'),
      invisibleRows: invisible,
      rows,
    })
  }
  return tables
}

function familyEntries(tables) {
  const out = []
  for (const table of tables) {
    for (const row of table.entryRows) {
      if (!row.hasBianyi) continue
      out.push({
        table: table.id,
        tableLabel: table.label,
        line: row.line,
        word: row.word,
        phones: row.phones,
        reading: row.phones.join(' '),
        yiPhone: row.yiPhone ?? null,
        hasQuote: row.hasQuote,
        marks: row.marks,
        family: row.family ?? null,
      })
    }
  }
  return out
}

// --------------------------------------------------------------- 变体 ----

/**
 * 按变体改写人工覆盖表：
 *   quote=drop  去掉音素里的「"」（ID-7 静音边界）；
 *   yi=yi2      把便宜族整词的「宜」改成带调 yi2。
 */
function transformOverlay(text, variant) {
  return String(text).split(/\r?\n/).map((line) => {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) return line
    const parsed = splitEntry(trimmed)
    let phones = parsed.phones.slice()
    if (variant.quote === 'drop') phones = phones.filter((phone) => phone !== BOUNDARY_PHONE)
    if (variant.yi === 'yi2' && PIANYI_FAMILY.has(parsed.word)) {
      // 「宜」在便宜族里的位置：以「便宜」开头的词（便宜 / 便宜货）在第 1 个字，
      // 以「便宜」结尾的词（占便宜 / 小便宜 / 贪便宜……）在最后一个字。
      // 取错位置会把「便」的 pian2 覆盖掉，所以改写后必须自检。
      const chars = Array.from(parsed.word)
      const real = phones.filter((phone) => phone !== BOUNDARY_PHONE)
      const yiPosition = chars[0] === '便' && chars[1] === '宜' ? 1 : chars.length - 1
      const bianPosition = yiPosition - 1
      if (real.length !== chars.length) {
        throw new Error('便宜族词条音素数与字数不符：' + parsed.word + ' → ' + phones.join(' '))
      }
      if (real[bianPosition] !== 'pian2') {
        throw new Error('便宜族词条「便」不是 pian2：' + parsed.word + ' → ' + phones.join(' '))
      }
      if (real[yiPosition] === 'yi2') {
        // 已经是带调 yi2（便宜货是仓库记录的整词例外，货 的四声打断了两阳平融合）。
        // 「统一带调 pian2 yi2」的目标对它已经成立，保持原样。
      } else if (real[yiPosition] === 'yi') {
        const at = phones.indexOf(real[yiPosition])
        phones[at] = 'yi2'
      } else {
        throw new Error('便宜族词条「宜」既不是无调 yi 也不是 yi2：' + parsed.word + ' → ' + phones.join(' '))
      }
    }
    if (!phones.length) return line
    return parsed.word + ' ' + phones.join(' ')
  }).join('\n')
}

/** 变体下的保护词集合（决定 U+200B 是否触发）。 */
function variantProtectedWords(variant, overlayEntries, lists) {
  const staticWords = variant.zwsp === 'drop'
    ? lists.protectedWords.filter((word) => !PIANYI_FAMILY.has(word))
    : lists.protectedWords
  return overlayProtectedWords(overlayEntries, staticWords)
}

/** 与 worker / pronunciationGuard 一致的运行时文本准备顺序。 */
function prepareRuntimeText(text, protectedWords, lists) {
  const punctuationResets = applyUtteranceResets(text, protectedWords, lists.resetWords)
  return applySeamlessUtteranceResets(
    applyUtteranceResets(
      protectPronunciations(punctuationResets, protectedWords),
      protectedWords,
      lists.resetWords,
    ),
    lists.seamlessResets,
  )
}

/** U+2060 切段，按 worker 的 120ms 间隙拼接。 */
function splitForWorker(text) {
  const parts = String(text)
    .split(new RegExp('[\u2060\u2062\u2063]'))
    .map((part) => part.trim())
    .filter(Boolean)
  return parts.length > 1 ? parts : [String(text)]
}

// --------------------------------------------------------- worker DSP ----

/** 在 node:vm 里取 worker 的 enhancePcm（和 lab-integrity 同一套 mock）。 */
function loadWorkerDsp() {
  const denied = (what) => () => {
    throw new Error('worker 不得' + what)
  }
  const self = {
    postMessage: denied('向外发送消息'),
    onmessage: () => {},
    Module: denied('加载模型'),
    createOfflineTts: denied('创建 TTS 实例'),
    crypto: {
      getRandomValues: (view) => view,
      subtle: { digest: async () => new ArrayBuffer(32) },
    },
  }
  const context = createContext({
    self,
    importScripts: denied(' importScripts'),
    URL,
    Error,
    TextDecoder,
    TextEncoder,
    Uint8Array,
    Float32Array,
    ArrayBuffer,
    performance: { now: () => 0 },
    caches: { open: async () => ({ match: async () => undefined }) },
  })
  runInContext(readFileSync(resolve(ROOT, WORKER_PATH), 'utf8'), context)
  return {
    enhancePcm: runInContext('enhancePcm', context),
    trimForSeamlessJoin: runInContext('trimForSeamlessJoin', context),
  }
}

// --------------------------------------------------------------- 测量 ----

/**
 * 目标词可能落在更长的词典 span 里（例：「便宜」被整词行「便宜的」吸收，
 * 见 polyphones.v1.txt 第十三轮的定语行）。按字符位置定位 span，而不是按词名
 * 精确匹配，否则这类整词行会让目标词「查不到」。
 */
function findTargetRange(ranges, runtimeText, word) {
  const exact = ranges.find((item) => item.word === word)
  if (exact) return exact
  const chars = Array.from(runtimeText)
  const target = Array.from(word)
  for (let index = 0; index + target.length <= chars.length; index += 1) {
    if (!target.every((char, offset) => chars[index + offset] === char)) continue
    const hit = ranges.find((item) => index >= item.startChar && index < item.endChar)
    if (hit) return hit
  }
  return null
}

/** 目标词在 span 词内的字符偏移（span 以目标词开头时为 0）。 */
function rangeOffsetOfWord(range, word) {
  const spanChars = Array.from(range.word)
  const target = Array.from(word)
  for (let offset = 0; offset + target.length <= spanChars.length; offset += 1) {
    if (target.every((char, index) => spanChars[offset + index] === char)) return offset
  }
  return 0
}

/** 词条里每个汉字对应的 token 下标（跳过 " 静音标记）。 */
function phoneTokenIndices(tokens, range) {
  const positions = []
  for (let index = range.start; index < range.end; index += 1) {
    if (tokens[index] === BOUNDARY_PHONE) continue
    positions.push(index)
  }
  return positions
}

function durationMs(samples, sampleRate) {
  return samples.length / sampleRate * 1000
}

function round1(value) {
  return Math.round(value * 10) / 10
}

async function main(options) {
  const startedAt = Date.now()
  mkdirSync(options.out, { recursive: true })
  if (options.renderOnly) {
    const report = JSON.parse(readFileSync(join(options.out, 'report.json'), 'utf8'))
    writeFileSync(join(options.out, 'report.md'), renderMarkdown(report), 'utf8')
    writeFileSync(join(options.out, 'listen.html'), renderHtml(report), 'utf8')
    console.log('已按 report.json 重画：' + join(options.out, 'report.md') + ' / listen.html')
    return
  }
  const wavDir = join(options.out, 'wav')
  mkdirSync(wavDir, { recursive: true })

  const tables = scanTables()
  const family = familyEntries(tables)
  const lists = loadWordLists()
  const assets = await loadMatchaAssets()

  const variants = VARIANTS.map((variant) => {
    const overlayText = transformOverlay(assets.overlayText, variant)
    const runtime = buildRuntimeLexicon({
      lexiconText: assets.lexiconText,
      curatedText: overlayText,
      bookText: '',
    })
    const overlay = parseOverlay(overlayText)
    const protectedWords = variantProtectedWords(variant, runtime.auditMap, lists)
    return {
      ...variant,
      overlayText,
      runtime,
      overlay,
      protectedWords,
      effective: runtime.runtimeMap,
      maxLength: maxWordLength(runtime.runtimeMap),
    }
  })

  const resolution = []
  for (const variant of variants) {
    for (const word of PIANYI_FAMILY) {
      const base = assets.lexicon.get(word) ?? null
      const effective = variant.effective.get(word) ?? null
      resolution.push({
        variant: variant.id,
        word,
        baseLexicon: base,
        effective,
        changed: base !== effective,
        hasQuote: Boolean(effective && effective.split(/\s+/).includes(BOUNDARY_PHONE)),
        yiPhone: effective ? yiPhoneOf(effective.split(/\s+/).filter(Boolean)) : null,
        protected: variant.protectedWords.includes(word),
      })
    }
  }

  const dsp = loadWorkerDsp()
  const synth = await createMatchaSynth({ quiet: true })
  const rows = []
  const unknownTokens = []
  try {
    for (const context of CONTEXTS) {
      for (const variant of variants) {
        const runtimeText = prepareRuntimeText(context.sentence, variant.protectedWords, lists)
        const segments = splitForWorker(runtimeText)
        const { tokens, ranges } = sentenceTokens(runtimeText, variant.effective, variant.maxLength)
        for (const token of tokens) {
          if (!assets.tokens.has(token) && token !== BOUNDARY_PHONE) {
            unknownTokens.push({ context: context.id, variant: variant.id, token })
          }
        }
        const range = findTargetRange(ranges, runtimeText, context.word)
        if (!range) {
          rows.push({
            context: context.id, variant: variant.id, error: '词条未命中：' + context.word,
          })
          continue
        }
        const positions = phoneTokenIndices(tokens, range)
        const spanOffset = rangeOffsetOfWord(range, context.word)
        const bianIndex = positions[spanOffset + context.charOffset] ?? null
        const yiIndex = positions[spanOffset + context.charOffset + 1] ?? null

        const segmentBuffers = segments.map((segment) => {
          const part = sentenceTokens(segment, variant.effective, variant.maxLength).tokens
          return synth.generate(part)
        })
        let raw = segmentBuffers[0]
        if (segmentBuffers.length > 1) {
          const gap = Math.round((raw.sampleRate * UTTERANCE_RESET_GAP_MS) / 1000)
          const total = segmentBuffers.reduce((sum, item) => sum + item.samples.length, 0)
            + gap * (segmentBuffers.length - 1)
          const samples = new Float32Array(total)
          let offset = 0
          for (const item of segmentBuffers) {
            samples.set(item.samples, offset)
            offset += item.samples.length + gap
          }
          raw = { samples, sampleRate: raw.sampleRate }
        }

        const full = synth.generate(tokens)
        const without = (index) => synth.generate(tokens.filter((_, position) => position !== index))
        const fullMs = durationMs(full.samples, full.sampleRate)
        const bianMs = bianIndex === null ? null
          : round1(fullMs - durationMs(without(bianIndex).samples, full.sampleRate))
        const yiMs = yiIndex === null ? null
          : round1(fullMs - durationMs(without(yiIndex).samples, full.sampleRate))
        const enhanced = dsp.enhancePcm(raw.samples, raw.sampleRate, 1)
        const enhancedMs = durationMs(enhanced, raw.sampleRate)

        const file = join(wavDir, context.id + '-' + variant.id + '.wav')
        writeWav(file, enhanced, raw.sampleRate)

        // 音节切分（10ms 能量 + 过零率 DP）与便/宜窗口的 F0。
        // Matcha 的波形随机，同一句合成 DRAWS 次，取中位数：单次采样在低谷位置
        // 可能整体偏移半个音节，中位数后才是可比的量。
        const hanChars = [...runtimeText].filter((char) => HAN.test(char))
        const hanStart = hanChars.join('').indexOf(context.word)
        const syllableCount = hanChars.length
        const bianSyl = hanStart >= 0 ? hanStart + context.charOffset : -1
        const yiSyl = bianSyl + 1
        const draws = []
        for (let draw = 0; draw < DRAWS; draw += 1) {
          const drawSamples = draw === 0
            ? raw.samples
            : synth.generate(tokens).samples
          const drawEnhanced = dsp.enhancePcm(drawSamples, raw.sampleRate, 1)
          const seg = segmentSyllables(drawEnhanced, raw.sampleRate, syllableCount)
          let windowF0 = null
          if (bianSyl >= 0 && seg[bianSyl] && seg[yiSyl]) {
            const from = seg[bianSyl].startMs
            const to = seg[yiSyl].endMs
            windowF0 = analyzeWindowF0(drawEnhanced, raw.sampleRate, from, to)
          }
          const wholeF0 = analyzeWindowF0(
            drawEnhanced, raw.sampleRate, 0, durationMs(drawEnhanced, raw.sampleRate),
          )
          draws.push({ seg, windowF0, wholeF0 })
        }
        const median = (values) => {
          const sorted = values.filter((value) => value !== null && value !== undefined && Number.isFinite(value)).sort((a, b) => a - b)
          if (!sorted.length) return null
          const mid = Math.floor(sorted.length / 2)
          return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
        }
        const syllables = draws[0].seg.map((item, index) => ({
          ms: median(draws.map((draw) => draw.seg[index]?.ms ?? null)),
          db: median(draws.map((draw) => draw.seg[index]?.db ?? null)),
          tailOf: draws[0].seg[index]?.tailOf ?? null,
        }))
        let f0 = null
        if (bianSyl >= 0) {
          const windowF0 = draws.map((draw) => draw.windowF0).filter(Boolean)
          if (windowF0.length) {
            f0 = {
              windowMs: [
                Math.round(median(windowF0.map((item) => item.windowStartMs ?? 0))),
                Math.round(median(windowF0.map((item) => item.windowEndMs ?? 0))),
              ],
              risingRuns: median(windowF0.map((item) => item.risingRuns)),
              risingRunsSamples: windowF0.map((item) => item.risingRuns),
              resets: median(windowF0.map((item) => item.resets)),
              resetsSamples: windowF0.map((item) => item.resets),
              meanF0: median(windowF0.map((item) => item.meanF0)),
              minF0: median(windowF0.map((item) => item.minF0)),
              maxF0: median(windowF0.map((item) => item.maxF0)),
              slopeHzPerSec: median(windowF0.map((item) => item.slopeHzPerSec)),
            }
          }
        }
        // 画 F0 轮廓用：取「便」时长最接近中位数的那次采样，保证曲线与标记自洽。
        const bianDurations = draws
          .map((draw) => draw.seg[bianSyl]?.ms ?? null)
          .filter((value) => value !== null)
        const medianBian = median(bianDurations)
        let plotDraw = draws[0]
        if (bianDurations.length) {
          let bestGap = Infinity
          draws.forEach((draw) => {
            const value = draw.seg[bianSyl]?.ms
            if (value === undefined || value === null) return
            const gap = Math.abs(value - medianBian)
            if (gap < bestGap) { bestGap = gap; plotDraw = draw }
          })
        }
        const plot = {
          contour: plotDraw.wholeF0.contour ?? [],
          totalMs: Math.round(durationMs(draws[0].wholeF0.contour.length
            ? Math.max(...draws[0].wholeF0.contour.map((item) => item.t))
            : 0, 1)),
          bianFromMs: plotDraw.seg[bianSyl] ? Math.round(plotDraw.seg[bianSyl].startMs) : null,
          bianToMs: plotDraw.seg[bianSyl] ? Math.round(plotDraw.seg[bianSyl].endMs) : null,
          yiFromMs: plotDraw.seg[yiSyl] ? Math.round(plotDraw.seg[yiSyl].startMs) : null,
          yiToMs: plotDraw.seg[yiSyl] ? Math.round(plotDraw.seg[yiSyl].endMs) : null,
        }

        rows.push({
          context: context.id,
          label: context.label,
          sentence: context.sentence,
          word: context.word,
          variant: variant.id,
          variantLabel: variant.label,
          runtimeText,
          runtimeTextEscaped: runtimeText
            .replace(/\u200b/g, '<U+200B>')
            .replace(/\u2060/g, '<U+2060>')
            .replace(/\u2061/g, '<U+2061>'),
          segments: segments.length,
          tokens,
          tokenCount: tokens.length,
          reading: variant.effective.get(context.word) ?? null,
          range: { word: range.word, start: range.start, end: range.end },
          bianIndex,
          yiIndex,
          rawMs: round1(fullMs),
          enhancedMs: round1(enhancedMs),
          bianMs,
          yiMs,
          syllableCount,
          draws: DRAWS,
          syllables: syllables.map((item) => ({
            ms: round1(item.ms), db: round1(item.db), tailOf: item.tailOf ?? null,
          })),
          bianSyllableMs: bianSyl >= 0 && syllables[bianSyl] ? round1(syllables[bianSyl].ms) : null,
          yiSyllableMs: yiSyl >= 0 && syllables[yiSyl] ? round1(syllables[yiSyl].ms) : null,
          f0,
          plot,
          wav: 'wav/' + context.id + '-' + variant.id + '.wav',
        })
        console.log('  ' + context.id + ' ' + variant.id.padEnd(9)
          + ' tokens=' + String(tokens.length).padStart(3)
          + ' 原始=' + String(round1(fullMs)).padStart(7) + 'ms'
          + ' 便=' + String(bianMs ?? '—').padStart(7)
          + ' 宜=' + String(yiMs ?? '—').padStart(7)
          + ' ' + JSON.stringify(tokens.join(' ')))
      }
    }
  } finally {
    synth.free()
  }

  // ---- 4. 前端一致性校验 ----
  // 上面用的是审计侧最长匹配镜像（scripts/lib/reading.mjs）。这一段用真实
  // Matcha 前端跑一遍同样的运行时文本：把补丁后的词典写成文件交给 WASM，
  // generateText() 自己分词，再和镜像给出的 token 序列比时长。
  // 两者时长一致 => 前端解析出的就是同一条 token 序列，上面的测量对得上应用。
  const parity = []
  const prodVariant = variants.find((variant) => variant.id === 'prod')
  if (prodVariant) {
    const lexiconPath = join(options.out, 'lexicon-prod.txt')
    writeFileSync(lexiconPath, prodVariant.runtime.patchedText, 'utf8')
    const nativeSynth = await createMatchaSynth({ quiet: true, lexiconPath })
    try {
      for (const context of CONTEXTS) {
        const runtimeText = prepareRuntimeText(context.sentence, prodVariant.protectedWords, lists)
        const mirror = sentenceTokens(runtimeText, prodVariant.effective, prodVariant.maxLength).tokens
        const native = nativeSynth.generateText(runtimeText)
        const viaTokens = nativeSynth.generate(mirror)
        const nativeMs = durationMs(native.samples, native.sampleRate)
        const mirrorMs = durationMs(viaTokens.samples, viaTokens.sampleRate)
        parity.push({
          context: context.id,
          sentence: context.sentence,
          runtimeText,
          mirrorTokens: mirror,
          nativeMs: round1(nativeMs),
          mirrorMs: round1(mirrorMs),
          match: Math.abs(nativeMs - mirrorMs) < 1,
        })
      }
    } finally {
      nativeSynth.free()
    }
  }

  const report = {
    generatedAt: new Date().toISOString(),
    elapsedMs: Date.now() - startedAt,
    worker: WORKER_PATH,
    tables: tables.map((table) => ({
      id: table.id,
      label: table.label,
      path: table.path,
      totalLines: table.totalLines,
      entryRows: table.entryRows,
      commentRows: table.commentRows.map((row) => ({ line: row.line, text: row.text })),
      invisibleRows: table.invisibleRows,
    })),
    familyEntries: family,
    resolution,
    contexts: CONTEXTS,
    variants: variants.map((variant) => ({
      id: variant.id,
      label: variant.label,
      quote: variant.quote,
      zwsp: variant.zwsp,
      yi: variant.yi,
      protectedFamily: variant.protectedWords.filter((word) => PIANYI_FAMILY.has(word)),
    })),
    rows,
    parity,
    unknownTokens: [...new Set(unknownTokens.map((item) => item.token))],
  }
  writeFileSync(join(options.out, 'report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8')
  writeFileSync(join(options.out, 'report.md'), renderMarkdown(report), 'utf8')
  writeFileSync(join(options.out, 'listen.html'), renderHtml(report), 'utf8')
  console.log('')
  console.log('产物 ' + join(options.out, 'report.json'))
  console.log('摘要 ' + join(options.out, 'report.md'))
  console.log('盲听 ' + join(options.out, 'listen.html'))
}

// --------------------------------------------------------------- 渲染 ----

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function renderMarkdown(report) {
  const prod = report.rows.filter((row) => row.variant === 'prod')
  const noquote = report.rows.filter((row) => row.variant === 'noquote')
  const nozwsp = report.rows.filter((row) => row.variant === 'nozwsp')
  const toned = report.rows.filter((row) => row.variant === 'toned')
  const same = (a, b) => Boolean(a && b && a.tokens && b.tokens
    && a.tokens.join(' ') === b.tokens.join(' ')
    && a.bianMs === b.bianMs && a.yiMs === b.yiMs)
  const invisibleTotal = report.tables.reduce((sum, table) => sum + table.invisibleRows.length, 0)
  const quoteRows = report.familyEntries.filter((entry) => entry.hasQuote)
  const c4prod = prod.find((row) => row.context === 'c4')
  const c4noquote = noquote.find((row) => row.context === 'c4')
  const lines = [
    '# 「便宜」读音专项排查与对照测试',
    '',
    '- 生成时间：' + report.generatedAt,
    '- 真实 WASM 用时：' + (report.elapsedMs / 1000).toFixed(1) + 's',
    '',
    '## 〇、直接结论（三个待确认项）',
    '',
    '1. **「宜」的调值按语境分化（2026-12-22 第十四/十五轮）。** 裸词/句末形容词/虚词+裸词/'
      + '三字便宜词（小便宜/捡便宜/讨便宜/贪便宜）读训练过的轻声 `yi`；`便宜的`、`便宜货` '
      + '读带调 `yi2`（两者仍待 f5 raw 核查后定夺）。逐词读音以人工覆盖表为准，下表 prod 行即当前生产配置。',
    '2. **便宜族里只有一处带 `"`（全表共 6 条词首带 `"` 的规则），是刻意写的边界标记，不是脏数据。** '
      + quoteRows.map((entry) => '`polyphones.v1.txt:' + entry.line + '` `' + entry.reading + '`').join('、')
      + '。`"` 是 tokens.txt 的 ID-7 静音 token；句首请求在没有任何语音 token 之前'
      + '只对白名单 4 词（占便宜/地点/空地/地图）剥掉前导 `"`，句中保留；'
      + '经历 与 谢天谢地 不在白名单（去掉后 163/70ms、267/174/70/163ms 会被吞）。',
    '3. **五张表里没有任何 U+200B / U+2060 / 中文引号 / 不换行空格**（全表逐行扫描，'
      + invisibleTotal + ' 行命中）。U+200B 是运行时由 `pronunciationGuard` 插入的：'
      + 'protectedWords.v1.txt 登记的 6 个便宜族词（占便宜/小便宜/捡便宜/讨便宜/贪便宜/便宜货）会触发；'
      + '**裸词「便宜」被 `overlayProtectedWords` 显式排除**，所以不会触发——否则会切断「占便宜」。',
    '',
    '### 四个对照组的实测差异',
    '',
    '- **去掉 U+200B：' + (nozwsp.every((row) => same(row, prod.find((item) => item.context === row.context)))
      ? '四个语境 tokens 与时长完全不变' : '有差异') + '** —— 在这批句子里 U+200B 不是变量。',
    '- **去掉 `"`：c4 占便宜没够。 prod `' + (c4prod?.tokens.join(' ') ?? '—') + '`（便 '
      + (c4prod?.bianMs ?? '—') + 'ms）→ noquote `' + (c4noquote?.tokens.join(' ') ?? '—') + '`（便 '
      + (c4noquote?.bianMs ?? '—') + 'ms）**——句首由豁免规则剥掉前导 `"`，句中仍保留。',
    '- **toned 变体（去掉所有 `"` 与 U+200B 并统一带调 pian2 yi2）与 prod 的差异见下表**：'
      + 'c1/c5 裸词统一带调会拉长整词，c3/c4 已按语境带调。',
    '',
    '| 语境 | 变体 | 便 ms | 宜 ms | 便+宜 合计 ms | 合计 Δ | tokens |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: |',
  ]
  for (const row of prod) {
    const alt = toned.find((item) => item.context === row.context)
    const total = row.bianMs + row.yiMs
    lines.push('| ' + row.context + ' ' + row.sentence + ' | prod（' + row.reading + '）'
      + ' | ' + row.bianMs + ' | ' + row.yiMs + ' | ' + round1(total) + ' | — | ' + row.tokens.length + ' |')
    if (alt) {
      const altTotal = alt.bianMs + alt.yiMs
      const delta = round1(altTotal - total)
      lines.push('| | toned（' + alt.reading + '）'
        + ' | ' + alt.bianMs + ' | ' + alt.yiMs + ' | ' + round1(altTotal) + ' | '
        + (delta >= 0 ? '+' : '') + delta + ' | ' + alt.tokens.length + ' |')
    }
  }
  lines.push('', '## 一、五张表的只读排查', '')
  for (const table of report.tables) {
    lines.push('### ' + table.label + '（' + table.path + '）', '')
    const familyRows = table.entryRows.filter((row) => row.hasBianyi)
    lines.push('- 含「便宜」的有效条目 ' + familyRows.length + ' 条；'
      + '含「便」或「宜」的有效条目 ' + table.entryRows.length + ' 条；'
      + '注释提到「便宜」的 ' + table.commentRows.length + ' 行；'
      + '含不可见字符的行 ' + table.invisibleRows.length + ' 行。')
    if (familyRows.length) {
      lines.push('')
      lines.push('| 行 | 词条 | 实际拼音 | 宜的音素 | 含「"」 | 其它异常 |')
      lines.push('| ---: | --- | --- | --- | :---: | --- |')
      for (const row of familyRows) {
        lines.push('| ' + row.line + ' | ' + row.word + ' | '
          + (row.phones.length ? row.phones.join(' ') : '（保护词，无读音）') + ' | '
          + (row.yiPhone ?? '—') + ' | ' + (row.hasQuote ? '是' : '否') + ' | '
          + (row.marks.filter((mark) => mark !== 'ASCII 双引号 U+0022').join('、') || '—') + ' |')
      }
      lines.push('')
    }
  }
  lines.push('## 二、运行时实际解析（覆盖表覆盖基础词典之后）', '')
  lines.push('| 变体 | 词条 | 基础词典 | 运行时生效 | 宜的音素 | 含「"」 | 触发 U+200B |')
  lines.push('| --- | --- | --- | --- | --- | :---: | :---: |')
  for (const item of report.resolution) {
    lines.push('| ' + item.variant + ' | ' + item.word + ' | '
      + (item.baseLexicon ?? '（无）') + ' | ' + (item.effective ?? '（无）') + ' | '
      + (item.yiPhone ?? '—') + ' | ' + (item.hasQuote ? '是' : '否') + ' | '
      + (item.protected ? '是' : '否') + ' |')
  }
  lines.push('')
  lines.push('## 三、对照测量（真实 WASM；消融口径 = 整句时长 − 去掉该音素后的时长）', '')
  lines.push('| 语境 | 句子 | 变体 | 读音 | tokens | 原始 | 过 DSP | 便 | 宜 |')
  lines.push('| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: |')
  for (const row of report.rows) {
    if (row.error) {
      lines.push('| ' + row.context + ' | — | ' + row.variant + ' | ' + row.error + ' | | | | | |')
      continue
    }
    lines.push('| ' + row.context + ' ' + row.label + ' | ' + row.sentence + ' | ' + row.variant
      + ' | ' + row.reading + ' | ' + row.tokenCount + ' | ' + row.rawMs + 'ms | '
      + row.enhancedMs + 'ms | ' + (row.bianMs ?? '—') + 'ms | ' + (row.yiMs ?? '—') + 'ms |')
  }
  lines.push('')
  lines.push('## 四、音节时长分布与便/宜窗口的 F0', '')
  lines.push('音节窗口来自 10ms 能量 + 过零率 DP（低谷取界、160ms 时长先验），误差约 ±20ms。')
  lines.push('「上行段数」= 便+宜 窗口内 F0 持续上行的 voiced 段数量（受音节长短影响，仅作参考）。')
  lines.push('「F0 回落次数」= 窗口内 F0 上行后掉头的次数：融成一段长升调应为 0，两个独立阳平应有 1 次回落。')
  lines.push('')
  lines.push('| 语境 | 变体 | 音节时长分布 (ms) | 便 | 宜 | 便+宜 窗口 | 上行段数 | F0 回落次数 | F0 均值 | F0 斜率 Hz/s |')
  lines.push('| --- | --- | --- | ---: | ---: | --- | ---: | ---: | ---: | ---: |')
  for (const row of report.rows) {
    if (row.error) continue
    const dist = row.syllables.map((item) => item.ms).join(' / ')
    lines.push('| ' + row.context + ' | ' + row.variant + ' | ' + dist + ' | '
      + (row.bianSyllableMs ?? '—') + ' | ' + (row.yiSyllableMs ?? '—') + ' | '
      + (row.f0 ? row.f0.windowMs.join('–') + 'ms' : '—') + ' | '
      + (row.f0 ? row.f0.risingRuns : '—') + ' | '
      + (row.f0 ? row.f0.resets : '—') + ' | '
      + (row.f0 && row.f0.meanF0 ? row.f0.meanF0.toFixed(1) : '—') + ' | '
      + (row.f0 && row.f0.slopeHzPerSec !== null ? row.f0.slopeHzPerSec.toFixed(1) : '—') + ' |')
  }
  lines.push('')
  lines.push('## 五、前端一致性校验（真实 Matcha 前端 vs 审计镜像）', '')
  lines.push('把补丁后的词典交给 WASM，让真实前端自己分词跑一遍，再与审计镜像给出的 token 序列比时长；')
  lines.push('时长一致即说明前端解析出的就是同一条 token 序列，上面的测量对得上应用真实听到的声音。')
  lines.push('')
  lines.push('| 语境 | 句子 | 真实前端 ms | 镜像 token 合成 ms | 一致 |')
  lines.push('| --- | --- | ---: | ---: | :---: |')
  for (const item of report.parity ?? []) {
    lines.push('| ' + item.context + ' | ' + item.sentence + ' | ' + item.nativeMs + ' | '
      + item.mirrorMs + ' | ' + (item.match ? '是' : '否') + ' |')
  }
  lines.push('')
  lines.push('## 六、tokens 序列与运行时文本', '')
  for (const row of report.rows) {
    if (row.error) continue
    lines.push('- **' + row.context + ' / ' + row.variant + '**（' + row.sentence + '）')
    lines.push('  - 运行时文本：' + row.runtimeTextEscaped)
    lines.push('  - tokens：' + row.tokens.join(' '))
  }
  lines.push('')
  return lines.join('\n')
}

/** F0 轮廓的 SVG：便 / 宜 两个音节用底色标出，便于「看」出声调结构。 */
function renderF0Svg(plot, width = 420, height = 120) {
  const contour = plot?.contour ?? []
  if (contour.length < 2) return ''
  const tMax = Math.max(...contour.map((point) => point.t), 1)
  const freqs = contour.map((point) => point.f0)
  const fMin = Math.min(...freqs) - 10
  const fMax = Math.max(...freqs) + 10
  const x = (t) => 4 + (t / tMax) * (width - 8)
  const y = (f) => height - 18 - ((f - fMin) / Math.max(1, fMax - fMin)) * (height - 30)
  const path = contour.map((point, index) =>
    (index ? 'L' : 'M') + x(point.t).toFixed(1) + ' ' + y(point.f0).toFixed(1)).join(' ')
  const band = (from, to, fill, label) => {
    if (from === null || to === null || from === undefined || to === undefined) return ''
    const left = x(from).toFixed(1)
    const w = Math.max(1, x(to) - x(from)).toFixed(1)
    return '<rect x="' + left + '" y="12" width="' + w + '" height="' + (height - 30)
      + '" fill="' + fill + '"/><text x="' + (x(from) + 2) + '" y="9" font-size="9" fill="' + fill + '">'
      + label + '</text>'
  }
  return '<svg class="f0" viewBox="0 0 ' + width + ' ' + height + '" width="100%" height="' + height + '">'
    + band(plot.bianFromMs, plot.bianToMs, '#c0392b', '便')
    + band(plot.yiFromMs, plot.yiToMs, '#1f6fb2', '宜')
    + '<path d="' + path + '" fill="none" stroke="#333" stroke-width="1.4"/>'
    + '<text x="' + (width - 46) + '" y="' + (height - 4) + '" font-size="9" fill="#8a8272">'
    + Math.round(fMin) + '–' + Math.round(fMax) + ' Hz</text>'
    + '</svg>'
}

/** 盲听页：每个句子的四个样本按确定性洗牌排列，顺序与变体 id 无关。 */
function blindOrder(contextId) {
  const ids = VARIANTS.map((variant) => variant.id)
  let seed = 0
  for (const char of contextId) seed = (seed * 31 + char.codePointAt(0)) % 100000
  const offset = seed % ids.length
  const rotated = ids.slice(offset).concat(ids.slice(0, offset))
  return rotated.map((id, index) => ({ id, label: '样本 ' + String.fromCharCode(65 + index) }))
}

function renderHtml(report) {
  const sections = []
  for (const context of CONTEXTS) {
    const rows = report.rows.filter((row) => row.context === context.id)
    const order = blindOrder(context.id)
    const players = order.map((entry) => {
      const row = rows.find((item) => item.variant === entry.id)
      if (!row || row.error) return ''
      return '<div class="sample">'
        + '<span class="tag">' + entry.label + '</span>'
        + '<audio controls preload="none" src="' + row.wav + '"></audio>'
        + renderF0Svg(row.plot)
        + '<span class="dur">' + row.rawMs + ' ms（原始） / ' + row.enhancedMs + ' ms（过 DSP）</span>'
        + '</div>'
    }).join('')
    const reveal = order.map((entry) => {
      const row = rows.find((item) => item.variant === entry.id)
      if (!row || row.error) return ''
      return '<tr><td>' + entry.label + '</td><td>' + entry.id + '</td><td>' + row.variantLabel
        + '</td><td><code>' + escapeHtml(row.reading ?? '') + '</code></td><td>'
        + escapeHtml(row.tokens.join(' ')) + '</td><td>' + row.rawMs + '</td><td>'
        + (row.bianMs ?? '—') + '</td><td>' + (row.yiMs ?? '—') + '</td></tr>'
    }).join('')
    sections.push(
      '<section>'
      + '<h2>' + escapeHtml(context.label) + ' · ' + escapeHtml(context.sentence) + '</h2>'
      + '<p class="hint">先盲听上面的四个样本，记下你认为「便」「宜」两个音节最清楚的一组；'
      + '揭晓与数据在下方。</p>'
      + '<div class="players">' + players + '</div>'
      + '<details><summary>揭晓（读音 / tokens / 时长）</summary>'
      + '<table><thead><tr><th>样本</th><th>变体</th><th>说明</th><th>读音</th><th>tokens</th>'
      + '<th>原始 ms</th><th>便 ms</th><th>宜 ms</th></tr></thead><tbody>'
      + reveal + '</tbody></table>'
      + '</details>'
      + '</section>',
    )
  }
  const meta = [
    ['生成时间', report.generatedAt],
    ['样本数', String(report.rows.filter((row) => !row.error).length)],
    ['未知 token', report.unknownTokens.length ? report.unknownTokens.join(', ') : '无'],
  ].map(([key, value]) => '<span class="chip"><b>' + key + '</b> ' + escapeHtml(value) + '</span>').join('')

  return '<!doctype html>\n<html lang="zh-CN">\n<head>\n<meta charset="utf-8"/>\n'
    + '<meta name="viewport" content="width=device-width, initial-scale=1"/>\n'
    + '<title>「便宜」读音对照盲听 · 山岚</title>\n<style>\n'
    + '  body { font-family: -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;'
    + ' margin: 24px auto; max-width: 980px; padding: 0 16px; background: #f6f4ef; color: #2b2b2b; }\n'
    + '  h1 { font-size: 22px; }\n'
    + '  h2 { font-size: 17px; margin-top: 34px; border-bottom: 1px solid #d8d2c4; padding-bottom: 6px; }\n'
    + '  .chip { display: inline-block; margin-right: 8px; font-size: 12px; color: #6b6455; }\n'
    + '  .hint { color: #6b6455; font-size: 12px; }\n'
    + '  .players { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin: 10px 0 6px; }\n'
    + '  .sample { background: #fffdf8; border: 1px solid #ddd6c8; border-radius: 10px; padding: 10px 12px; }\n'
    + '  .tag { display: block; font-size: 13px; font-weight: 600; margin-bottom: 6px; }\n'
    + '  .dur { display: block; font-size: 11px; color: #8a8272; margin-top: 4px; }\n'
    + '  svg.f0 { display: block; margin-top: 6px; background: #fffdf8; border: 1px solid #eee7d8; border-radius: 6px; }\n'
    + '  audio { width: 100%; height: 34px; }\n'
    + '  table { width: 100%; border-collapse: collapse; margin-top: 10px; font-size: 12px; }\n'
    + '  th, td { border-bottom: 1px solid #eee7d8; padding: 4px 6px; text-align: left; }\n'
    + '  code { background: #e9e4d8; border-radius: 3px; padding: 0 4px; }\n'
    + '  summary { cursor: pointer; font-size: 13px; color: #7a4a00; }\n'
    + '</style>\n</head>\n<body>\n'
    + '<h1>「便宜」读音对照盲听 · 山岚（Matcha icefall zh-baker）</h1>\n'
    + '<p class="chip">' + meta + '</p>\n'
    + sections.join('\n')
    + '\n</body>\n</html>\n'
}

main(parseArgs(process.argv.slice(2))).catch((error) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : error)
  process.exitCode = 1
})
