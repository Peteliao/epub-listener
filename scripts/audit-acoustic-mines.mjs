#!/usr/bin/env node
// Batch "acoustic mine" sweep: per-character ablation Δms + DP energy.
// Advisory only. It never rewrites production code or pronunciation overlays.
//
//   node scripts/audit-acoustic-mines.mjs \
//     --corpus=public/sample.epub --chapters=3 --limit-sentences=50
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createContext, runInContext } from 'node:vm'
import {
  loadFrontendSpeech, prepareFrontendSpeechText,
} from './lib/frontendSpeech.mjs'
import { loadMatchaAssets, ROOT } from './lib/reading.mjs'
import { createMatchaSynth } from './lib/matchaSynth.mjs'
import { loadCorpus, splitSentences } from './lib/corpus.mjs'

const TOOLS_PATH = join(ROOT, 'public', 'models', 'matcha-icefall-zh-baker', 'tokens.txt')
const WORKER_PATH = join(ROOT, 'public', 'workers', 'sherpa-tts.worker.js')
const VENDOR_PATH = join(ROOT, 'public', 'vendor', 'pinyin-pro.js')
const HAN = /\p{Script=Han}/u
const OOV_PUNCTUATION = /[\p{P}\p{S}\p{Z}\p{C}]/u
const CHAPTER_HEADING =
  /^(?:第[一二三四五六七八九十百零〇\d]+[章节回部篇卷]|序章|番外|chapter\s+\d+)/iu
const NEUTRAL_PARTICLES = new Set(Array.from('的地得了着过们子头上下来去里么吗呢吧'))
const DEMONSTRATIVES = new Set(Array.from('此这那其斯'))
const WEAK_STOP = /^(?:b|p|d|t|g|k|zh|ch|j|q)/
const SONORANT = /^(?:l|r|m|n|f|h|w|y)/
const PRIORITY_CATEGORIES = new Set([
  'nasal-coda+weak-stop', 'long-unpaused-clause', 'neutral-particle',
])
const HIGH_DB = -38
const HIGH_NEGATIVE_MS = -20
const average = (values) => values.reduce((sum, value) => sum + value, 0) / values.length
const NASA_CODA = /ng?[0-5]?$/

function parseArgs(argv) {
  const options = {
    corpus: 'public/sample.epub',
    chapters: 3,
    limitSentences: 50,
    maxChars: 80,
    repeats: 3,
    out: 'scripts/out/acoustic-mines.json',
    jsonl: 'scripts/out/acoustic-mines.jsonl',
    summary: 'scripts/out/acoustic-mines.md',
    help: false,
  }
  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') options.help = true
    else if (arg.startsWith('--corpus=')) options.corpus = arg.slice(9)
    else if (arg.startsWith('--chapters=')) options.chapters = Number(arg.slice(11))
    else if (arg.startsWith('--limit-sentences=')) options.limitSentences = Number(arg.slice(18))
    else if (arg.startsWith('--max-chars=')) options.maxChars = Number(arg.slice(12))
    else if (arg.startsWith('--repeats=')) options.repeats = Number(arg.slice(10))
    else if (arg.startsWith('--out=')) options.out = arg.slice(6)
    else if (arg.startsWith('--jsonl=')) options.jsonl = arg.slice(8)
    else if (arg.startsWith('--summary=')) options.summary = arg.slice(10)
    else throw new Error(`未知参数：${arg}`)
  }
  if (!Number.isInteger(options.chapters) || options.chapters < 1) throw new Error('--chapters 必须是正整数')
  if (!Number.isInteger(options.limitSentences) || options.limitSentences < 1) throw new Error('--limit-sentences 必须是正整数')
  if (!Number.isInteger(options.maxChars) || options.maxChars < 4) throw new Error('--max-chars 必须 >= 4')
  if (!Number.isInteger(options.repeats) || options.repeats < 1) throw new Error('--repeats 必须是正整数')
  return options
}

function selectChapters(text, maxChapters) {
  const lines = String(text).split(/\r?\n/)
  const kept = []
  let chapters = 0
  for (const line of lines) {
    if (CHAPTER_HEADING.test(line.trim())) chapters += 1
    if (chapters > maxChapters) break
    kept.push(line)
  }
  return kept.join('\n')
}

function loadWorker() {
  const denied = (what) => () => { throw new Error(`扫雷脚本不得在 worker 中${what}`) }
  const self = { postMessage: denied('发送消息'), onmessage: () => {} }
  const context = createContext({
    self, importScripts: denied('调用 importScripts'), URL, Error, TextDecoder, TextEncoder,
    Uint8Array, Float32Array, Uint16Array, ArrayBuffer, Math, JSON, Promise,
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
    MATCHA_PUNCTUATION: pick('MATCHA_PUNCTUATION'),
    WORD_JOINER: pick('WORD_JOINER'),
  }
}

function buildFrontend(worker) {
  const lexicon = new Uint8Array(readFileSync(
    join(ROOT, 'public', 'models', 'matcha-icefall-zh-baker', 'lexicon.v3.txt'),
  ))
  const overlay = readFileSync(join(ROOT, 'src', 'core', 'tts', 'polyphones.v1.txt'), 'utf8')
  const patched = worker.patchLexicon(lexicon, overlay)
  return worker.createMatchaFrontend(
    new TextDecoder().decode(patched),
    readFileSync(TOOLS_PATH, 'utf8'),
  )
}

function tokenize(worker, frontend, text) {
  const result = worker.matchaTextToTokens(text, frontend)
  if (!result.supported) throw new Error(`分词失败：${JSON.stringify(text)}`)
  return Array.from(result.tokens)
}

/** Same char→token mapping as the lab scripts, including 2d41474 overrides. */
function mapChars(worker, frontend, text, tokens) {
  const chars = Array.from(text)
  const mapping = []
  let tokenIndex = 0
  let index = 0
  const boundaries = new Set([
    worker.WORD_JOINER, '\u2060', '\u2061', '\u2062', '\u2063',
  ])
  while (index < chars.length) {
    const char = chars[index]
    if (boundaries.has(char)) { index += 1; continue }
    const punct = worker.MATCHA_PUNCTUATION[char]
    if (punct) {
      mapping.push({ char, charIndex: index, span: char, phone: punct, tokenStart: tokenIndex, source: 'punct' })
      tokenIndex += punct.length
      index += 1
      continue
    }
    if (OOV_PUNCTUATION.test(char)) { index += 1; continue }
    let matched = 0
    let reading = null
    for (let length = Math.min(frontend.maxWordLength, chars.length - index); length >= 1; length -= 1) {
      const value = frontend.entries.get(chars.slice(index, index + length).join(''))
      if (value === undefined) continue
      matched = length
      reading = value
      break
    }
    if (!reading) throw new Error(`无法映射 ${JSON.stringify(text)} 第 ${index} 字`)
    let phones = Array.from(reading).filter((phone) => phone !== '"')
    if (matched === 1) {
      const contextual = worker.contextPolyphoneTokens(chars, index, frontend)
      if (contextual) phones = Array.from(contextual)
    }
    if (phones.length !== matched) {
      mapping.push({ char, charIndex: index, span: chars.slice(index, index + matched).join(''), phone: phones[0], tokenStart: tokenIndex, source: 'word' })
      tokenIndex += phones.length
      index += matched
      continue
    }
    for (let offset = 0; offset < matched; offset += 1) {
      mapping.push({
        char: chars[index + offset], charIndex: index + offset,
        span: chars.slice(index, index + matched).join(''), phone: phones[offset],
        tokenStart: tokenIndex + offset, source: 'word',
      })
    }
    tokenIndex += phones.length
    index += matched
  }
  if (tokenIndex !== tokens.length) throw new Error(`token 数不一致：${JSON.stringify(text)}`)
  return mapping
}

/** Energy + ZCR DP segmentation copied from lab-diji.mjs. */
function segmentSyllables(samples, rate, k) {
  const frameMs = 10
  const frame = Math.max(1, Math.round(rate * frameMs / 1000))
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
  let first = -1
  let last = -1
  for (let index = 0; index < windows; index += 1) if (db[index] >= floorDb) { first = index; break }
  for (let index = windows - 1; index >= 0; index -= 1) if (db[index] >= floorDb) { last = index; break }
  if (first < 0) { first = 0; last = Math.max(0, windows - 1) }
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
    for (let d = 1; d <= 15 && index + d < windows; d += 1) nextLoud = Math.max(nextLoud, db[index + d])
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
        const extra = (j === k ? 0 : cut[i]) + 0.9 * ((length - target) / 10) ** 2
        const value = dp[j - 1][prev] + extra
        if (value < dp[j][i]) { dp[j][i] = value; back[j][i] = length }
      }
    }
  }
  let boundaries
  if (dp[k][n] === INF) boundaries = Array.from({ length: k + 1 }, (_, i) => Math.round(n * i / k))
  else {
    boundaries = [n]
    let position = n
    for (let j = k; j >= 1; j -= 1) { position -= back[j][position]; boundaries.unshift(position) }
  }
  const segments = []
  for (let index = 0; index < k; index += 1) {
    const start = from + boundaries[index]
    const end = from + boundaries[index + 1]
    const view = samples.subarray(start * frame, Math.min(samples.length, end * frame))
    let sum = 0
    for (const value of view) sum += value ** 2
    const rms = Math.sqrt(sum / Math.max(1, view.length))
    segments.push({
      startMs: start * frameMs,
      endMs: end * frameMs,
      ms: view.length / rate * 1000,
      db: rms > 0 ? 20 * Math.log10(rms) : -120,
    })
  }
  for (let index = 1; index < segments.length; index += 1) {
    const current = segments[index]
    const previous = segments[index - 1]
    if (current.ms < 100 && current.db < previous.db - 5) current.tailOf = index - 1
  }
  return segments
}

function classify(entry, entries, index, sentence) {
  const char = entry.char
  const phone = entry.phone
  const prev = entries[index - 1]
  const next = entries[index + 1]
  const hanCount = Array.from(sentence).filter((item) => HAN.test(item)).length
  if ((char === '了' || char === '过' || char === '着') && next && DEMONSTRATIVES.has(next.char)) {
    return { id: 'aspect+demonstrative', confidence: 'high' }
  }
  if (prev && NASA_CODA.test(prev.phone ?? '') && WEAK_STOP.test(phone ?? '')) {
    return { id: 'nasal-coda+weak-stop', confidence: 'high' }
  }
  if (NASA_CODA.test(phone ?? '') && next && SONORANT.test(next.phone ?? '')) {
    return { id: 'nasal-coda+sonorant', confidence: 'high' }
  }
  if (/^[a-z]+$/.test(phone ?? '') && NEUTRAL_PARTICLES.has(char)) {
    return { id: 'neutral-particle', confidence: 'review' }
  }
  if (hanCount > 12 && !/[，,、；;：:]/.test(sentence)) {
    return { id: 'long-unpaused-clause', confidence: 'review' }
  }
  return { id: 'other', confidence: 'review' }
}

function renderMarkdown(report) {
  const totals = (report.summary.byCategoryTotals ?? []).map((item) =>
    `| ${item.id} | ${item.count} | ${item.score.toFixed(1)} |`).join('\n')
  const highRows = (report.summary.byCategoryHigh ?? []).map((item) =>
    `| ${item.id} | ${item.count} | ${item.score.toFixed(1)} |`).join('\n')
  const rows = report.summary.byCategory.slice(0, 12).map((item) =>
    `| ${item.id} | ${item.count} | ${item.score.toFixed(1)} | ${item.example} |`).join('\n')
  const ranked = [...report.items].sort((a, b) =>
    (a.confidence === 'high' ? 0 : 1) - (b.confidence === 'high' ? 0 : 1)
      || b.score - a.score)
  const items = ranked.slice(0, 25).map((item) =>
    `| ${item.confidence} | ${item.id} | ${item.char} | ${item.deltaMs.toFixed(1)} | ${item.db.toFixed(1)} | ${item.category.id} | ${item.sentence.slice(0, 60)} |`).join('\n')
  return `# 声学吞音扫雷（advisory）

生成：${report.generatedAt} · 语料：${report.corpus.path} · 扫描 ${report.corpus.sentencesScanned} 句 / ${report.corpus.targetsMeasured} 字

粗筛：消融 Δms < 0，或分段能量 < -40dBFS，或标为前字尾音；再按 ${report.thresholds.repeats ?? 3} 次平均分级。高置信仅限三类优先句型且平均能量 < ${HIGH_DB}dBFS 并伴随显著负消融/重复尾音标记。指标仅作复听筛选，不自动改音。

## 句型类别总计

| 类别 | 命中数 | 风险分 |
|---|---:|---:|
${totals || '| — | 0 | 0 |'}

## 高置信优先类别

| 类别 | 命中数 | 风险分 |
|---|---:|---:|
${highRows || '| — | 0 | 0 |'}

## 高频字/组合

| 类别 | 命中数 | 风险分 | 例句 |
|---|---:|---:|---|
${rows || '| — | 0 | 0 | — |'}

## 高危字句 Top 25

| 分级 | id | 字 | Δms | dBFS | 类别 | 句子 |
|---|---|---|---:|---:|---|---|
${items || '| — | — | — | — | — | — | — |'}
`
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log('用法: node scripts/audit-acoustic-mines.mjs --corpus=public/sample.epub --chapters=3 --limit-sentences=50')
    return
  }
  const corpusPath = resolve(ROOT, options.corpus)
  const corpus = await loadCorpus(corpusPath)
  const scoped = selectChapters(corpus.text, options.chapters)
  const sentences = splitSentences(scoped, 400)
    .filter((sentence) => Array.from(sentence).filter((item) => HAN.test(item)).length >= 3)
    .filter((sentence) => Array.from(sentence).length <= options.maxChars)
    .slice(0, options.limitSentences)

  const worker = loadWorker()
  const frontend = buildFrontend(worker)
  const assets = await loadMatchaAssets()
  const fe = await loadFrontendSpeech()
  const synth = await createMatchaSynth()
  const items = []
  let targetsMeasured = 0

  try {
    for (const [sentenceIndex, sentence] of sentences.entries()) {
      console.log(`[${sentenceIndex + 1}/${sentences.length}] ${sentence.slice(0, 28)}`)
      const stages = prepareFrontendSpeechText(sentence, assets.overlayText, fe)
      const tokens = tokenize(worker, frontend, stages.speechText)
      const mapping = mapChars(worker, frontend, stages.speechText, tokens)
      const entries = mapping.filter((item) => HAN.test(item.char))
      if (entries.length < 3 || entries.length > 80) continue
      const baseline = synth.generate(tokens)
      const rate = baseline.sampleRate || synth.sampleRate
      const enhanced = Float32Array.from(worker.enhancePcm(Float32Array.from(baseline.samples), rate, 1))
      const segments = segmentSyllables(enhanced, rate, entries.length)
      const baseMs = baseline.samples.length / rate * 1000
      const loose = []
      for (const [index, entry] of entries.entries()) {
        const withoutMs = synth.duration(tokens.filter((_, tokenIndex) => tokenIndex !== entry.tokenStart))
        const deltaMs = baseMs - withoutMs
        const segment = segments[index]
        targetsMeasured += 1
        if (!(deltaMs < 0 || segment.db < -40 || segment.tailOf != null)) continue
        const category = classify(entry, entries, index, sentence)
        const chineseWord = entry.span
        const pattern = Array.from(chineseWord).length > 1
          ? `${chineseWord}@${index}`
          : `${entries[index - 1]?.char ?? '^'}${entry.char}${entries[index + 1]?.char ?? '$'}`
        loose.push({
          id: `s${String(sentenceIndex + 1).padStart(3, '0')}-${entry.char}-${index}`,
          sentence, entryIndex: index, tokenStart: entry.tokenStart,
          char: entry.char, word: chineseWord, phone: entry.phone, pattern, category,
          deltas: [deltaMs], dbs: [segment.db], msValues: [segment.ms],
          tails: [segment.tailOf != null],
        })
      }
      // Repeat only loose candidates: enough to separate stable omissions from
      // Matcha's stochastic dB/duration wobble without re-measuring every char.
      for (let repeat = 1; repeat < options.repeats && loose.length; repeat += 1) {
        const repeatBaseline = synth.generate(tokens)
        const repeatRate = repeatBaseline.sampleRate || synth.sampleRate
        const repeatEnhanced = Float32Array.from(
          worker.enhancePcm(Float32Array.from(repeatBaseline.samples), repeatRate, 1),
        )
        const repeatSegments = segmentSyllables(repeatEnhanced, repeatRate, entries.length)
        const repeatBaseMs = repeatBaseline.samples.length / repeatRate * 1000
        for (const candidate of loose) {
          candidate.deltas.push(repeatBaseMs - synth.duration(
            tokens.filter((_, tokenIndex) => tokenIndex !== candidate.tokenStart),
          ))
          const repeatSegment = repeatSegments[candidate.entryIndex]
          candidate.dbs.push(repeatSegment.db)
          candidate.msValues.push(repeatSegment.ms)
          candidate.tails.push(repeatSegment.tailOf != null)
        }
      }
      for (const candidate of loose) {
        const meanDelta = average(candidate.deltas)
        const meanDb = average(candidate.dbs)
        const meanMs = average(candidate.msValues)
        const tailVotes = candidate.tails.filter(Boolean).length
        const significant = meanDelta < HIGH_NEGATIVE_MS
          || tailVotes >= Math.ceil(options.repeats / 2)
        const confidence = PRIORITY_CATEGORIES.has(candidate.category.id)
          && meanDb < HIGH_DB && significant ? 'high' : 'review'
        items.push({
          id: candidate.id,
          sentence: candidate.sentence,
          char: candidate.char,
          word: candidate.word,
          phone: candidate.phone,
          pattern: candidate.pattern,
          category: candidate.category,
          repeats: options.repeats,
          deltaMs: Math.round(meanDelta * 10) / 10,
          deltaSamples: candidate.deltas.map((value) => Math.round(value * 10) / 10),
          ms: Math.round(meanMs * 10) / 10,
          db: Math.round(meanDb * 10) / 10,
          dbSamples: candidate.dbs.map((value) => Math.round(value * 10) / 10),
          tailVotes,
          confidence,
          score: Math.round((Math.abs(Math.min(0, meanDelta))
            + Math.max(0, HIGH_DB - meanDb) + (tailVotes ? 20 : 0)) * 10) / 10,
        })
      }
    }
  } finally {
    synth.free()
  }

  const aggregate = new Map()
  for (const item of items) {
    const key = `${item.category.id}|${item.pattern}|${item.char}`
    const group = aggregate.get(key) ?? {
      id: item.category.id, pattern: item.pattern, char: item.char,
      count: 0, score: 0, example: item.sentence,
    }
    group.count += 1
    group.score += item.score
    aggregate.set(key, group)
  }
  const byCategory = [...aggregate.values()]
    .sort((a, b) => b.count - a.count || b.score - a.score)
  const categoryTotals = new Map()
  for (const item of items) {
    const total = categoryTotals.get(item.category.id) ?? {
      id: item.category.id, count: 0, score: 0, examples: [],
    }
    total.count += 1
    total.score += item.score
    if (total.examples.length < 3) total.examples.push(item.sentence)
    categoryTotals.set(item.category.id, total)
  }
  const byCategoryTotals = [...categoryTotals.values()]
    .sort((a, b) => b.count - a.count || b.score - a.score)
  const highTotals = new Map()
  for (const item of items.filter((entry) => entry.confidence === 'high')) {
    const total = highTotals.get(item.category.id) ?? { id: item.category.id, count: 0, score: 0 }
    total.count += 1
    total.score += item.score
    highTotals.set(item.category.id, total)
  }
  const byCategoryHigh = [...highTotals.values()]
    .sort((a, b) => b.count - a.count || b.score - a.score)
  const report = {
    protocol: 'acoustic-mines-v1',
    generatedAt: new Date().toISOString(),
    policy: { proxyMetricsAdvisory: true, automaticProductionChanges: false, requiresListening: true },
    corpus: {
      path: options.corpus, sections: corpus.sections, chaptersScanned: options.chapters,
      sentencesScanned: sentences.length, targetsMeasured,
    },
    thresholds: {
      deltaMs: 0, db: -40, tailOf: true, repeats: options.repeats,
      highDb: HIGH_DB, highNegativeMs: HIGH_NEGATIVE_MS,
      priorityCategories: [...PRIORITY_CATEGORIES],
    },
    summary: {
      highRiskItems: items.length,
      highConfidenceItems: items.filter((item) => item.confidence === 'high').length,
      byCategoryTotals,
      byCategoryHigh,
      byCategory,
    },
    items,
  }
  for (const file of [options.out, options.jsonl, options.summary]) {
    mkdirSync(dirname(resolve(ROOT, file)), { recursive: true })
  }
  writeFileSync(resolve(ROOT, options.out), `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  writeFileSync(
    resolve(ROOT, options.jsonl),
    `${items.map((item) => JSON.stringify(item)).join('\n')}${items.length ? '\n' : ''}`,
    'utf8',
  )
  writeFileSync(resolve(ROOT, options.summary), renderMarkdown(report), 'utf8')
  console.log(`扫描 ${sentences.length} 句 / ${targetsMeasured} 字，粗筛 ${items.length} 项，高置信 ${report.summary.highConfidenceItems} 项`)
  console.log('高置信类别：')
  for (const group of byCategoryHigh) {
    console.log(`  ${group.id} ×${group.count} score=${group.score.toFixed(1)}`)
  }
  console.log('句型类别总计：')
  for (const group of byCategoryTotals) {
    console.log(`  ${group.id} ×${group.count} score=${group.score.toFixed(1)}`)
  }
  console.log(`报告 ${options.out}`)
  console.log(`清单 ${options.jsonl}`)
  console.log(`摘要 ${options.summary}`)
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error)
  process.exitCode = 1
})
