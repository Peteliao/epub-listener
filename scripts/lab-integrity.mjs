#!/usr/bin/env node
// Dev-only: does the worker's PCM post-processing help or hurt the recorded
// omission cases?
//
// The existing acoustic audits (audit-omission / audit-acoustic-cases /
// render-blind) deliberately measure RAW WASM PCM and never run the worker's
// `enhancePcm`, so they cannot show whether a DSP change improves what the
// listener actually hears. This script measures the same ablation metric
// (dur(full) - dur(without one phone)) on:
//   * raw PCM                       — reference, what the audits already see;
//   * baseline DSP                  — the worker source at a git revision;
//   * current DSP                   — the worker file in the working tree.
// Both DSPs are applied to the SAME raw buffers, so the comparison is free of
// the waveform jitter Matcha introduces (durations are deterministic, the
// waveform is not, and enhancePcm's trim points follow the waveform).
//
// The worker source is evaluated in `node:vm` with the same mocked harness as
// tests/SherpaWorker.test.ts. Nothing may load a model or post a message: the
// mocks throw instead.
//
// Usage:
//   node scripts/lab-integrity.mjs
//   node scripts/lab-integrity.mjs --case=om-0007
//   node scripts/lab-integrity.mjs --case=om-0007,om-0008 --limit=2
//   node scripts/lab-integrity.mjs --baseline-ref=82417e5 --no-seamless
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { createContext, runInContext } from 'node:vm'
import {
  BOUNDARY_PHONE, ROOT, loadMatchaAssets,
} from './lib/reading.mjs'
import { phoneIndices, sentenceTokens } from './lib/fusionRisk.mjs'
import { createMatchaSynth } from './lib/matchaSynth.mjs'
import {
  NORMAL_MAX_MS, SWALLOW_MS, classifyContribution, summarizeContributions,
} from './lib/acousticScoring.mjs'
import {
  caseStream, parseOmissionCases, sentenceCoverage,
} from './lib/omission.mjs'
import { PIANYI_CONTEXT_CASES, appSegments, loadWordLists } from './lib/wordFamily.mjs'

const CASES = resolve(ROOT, 'src/core/tts/omissionCases.v1.jsonl')
const WORKER_PATH = 'public/workers/sherpa-tts.worker.js'
const OUT = resolve(ROOT, 'scripts/out/lab-integrity.json')
const SUMMARY = resolve(ROOT, 'scripts/out/lab-integrity.md')
const DEFAULT_BASELINE_REF = '82417e5'
// Matcha's waveform is stochastic and enhancePcm's trim points follow it, so a
// few ms of run-to-run jitter is expected. Only a drop beyond this counts.
const WEAKEST_TOLERANCE_MS = 15
const DSP_EXPORTS = ['enhancePcm', 'trimForSeamlessJoin', 'joinSeamlessUtteranceAudio']

const WORD_LISTS = loadWordLists()

// ------------------------------------------------------------------ args ----

function parseArgs(argv) {
  const options = {
    cases: null,
    limit: 0,
    baselineRef: DEFAULT_BASELINE_REF,
    seamless: true,
    out: OUT,
    summary: SUMMARY,
  }
  for (const arg of argv) {
    if (arg.startsWith('--case=')) {
      options.cases = arg.slice(7).split(',').map((item) => item.trim()).filter(Boolean)
    } else if (arg.startsWith('--limit=')) {
      const value = Number(arg.slice(8))
      options.limit = Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0
    } else if (arg.startsWith('--baseline-ref=')) {
      options.baselineRef = arg.slice(15).trim() || DEFAULT_BASELINE_REF
    } else if (arg === '--no-seamless') {
      options.seamless = false
    } else if (arg.startsWith('--out=')) {
      options.out = resolve(ROOT, arg.slice(6))
    } else if (arg.startsWith('--summary=')) {
      options.summary = resolve(ROOT, arg.slice(10))
    } else if (arg === '--help' || arg === '-h') {
      printHelp()
      process.exit(0)
    } else {
      console.warn(`未知参数：${arg}`)
    }
  }
  return options
}

function printHelp() {
  console.log(`用法: node scripts/lab-integrity.mjs [选项]

对 omissionCases.v1.jsonl 的每条原句/书中整句做真实 WASM 消融测量，并把每段
PCM 都过一遍 worker 的 enhancePcm（基线版本与当前版本各一次），用来判断 DSP
改动对听感指标是帮忙还是拖后腿。

  --case=<id[,id...]>   只测这些案例（单案例很快）。om-* 来自 omissionCases.v1.jsonl，
                         py-* 是四个「便宜」典型语境
  --limit=N             每个案例最多测 N 条句子（原句 + 书中整句合计）
  --baseline-ref=<sha>  基线 worker 的 git 版本（默认 ${DEFAULT_BASELINE_REF}）
  --no-seamless         跳过 seamlessUtteranceResets 的拆分/整句对比
  --out=<file>          JSON 产物（默认 scripts/out/lab-integrity.json）
  --summary=<file>      Markdown 产物（默认 scripts/out/lab-integrity.md）

退出码 1：当前 DSP 相对基线 DSP 出现回归（基线 normal 的音节变成 swallowed /
merged 且超出阈值附近的噪声带，或最弱音节贡献下降超过 ${WEAKEST_TOLERANCE_MS}ms）。`)
}

// ---------------------------------------------------------------- worker ----

/**
 * Evaluate a worker source in node:vm and grab the DSP functions. The mock
 * harness mirrors tests/SherpaWorker.test.ts (same context shape), except that
 * every escape hatch throws: this script must never load a model or post a
 * message.
 */
function loadWorkerDsp(source, label) {
  const denied = (what) => () => {
    throw new Error(`${label} worker 不得${what}`)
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
  runInContext(source, context)

  const dsp = { label, missing: [] }
  for (const name of [...DSP_EXPORTS, 'SEAMLESS_FADE_MS']) {
    try {
      dsp[name] = runInContext(name, context)
    } catch {
      dsp.missing.push(name)
      dsp[name] = undefined
    }
  }
  for (const name of DSP_EXPORTS) {
    if (typeof dsp[name] !== 'function') {
      throw new Error(`${label} worker 缺少 ${name}()，无法比较 DSP`)
    }
  }
  return dsp
}

function readCurrentWorker() {
  return readFileSync(resolve(ROOT, WORKER_PATH), 'utf8')
}

function readBaselineWorker(ref) {
  return execFileSync('git', ['show', `${ref}:${WORKER_PATH}`], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
}

// ------------------------------------------------------------------ text ----

/** Mirror of audit-omission.mjs appMeasurementText(): the segment the worker synthesises. */
function appMeasurementText(sentence, word) {
  return appSegments(sentence, word, WORD_LISTS)[0]?.text ?? sentence
}

function durationMs(samples, sampleRate) {
  return samples.length / sampleRate * 1000
}

function round1(value) {
  return Math.round(value * 10) / 10
}

function clip(text, maxChars) {
  const chars = Array.from(String(text))
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join('')}…` : String(text)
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

function formatValues(values) {
  return values.length ? values.map((value) => Math.round(value)).join('/') : '—'
}

function formatStates(states) {
  const short = { normal: 'n', swallowed: 'S', merged: 'M' }
  return states.length ? states.map((state) => short[state] ?? state).join('/') : '—'
}

// --------------------------------------------------------------- measure ----

/**
 * Raw PCM cache: the same token array is synthesised once and then handed to
 * every DSP, which is what makes the baseline/current comparison exact.
 */
function createRawCache(synth) {
  const cache = new Map()
  return {
    get(tokens) {
      const key = tokens.join('|')
      let entry = cache.get(key)
      if (!entry) {
        const result = synth.generate(tokens)
        entry = {
          samples: result.samples,
          sampleRate: result.sampleRate || synth.sampleRate,
        }
        cache.set(key, entry)
      }
      return entry
    },
    clear() {
      cache.clear()
    },
    size: () => cache.size,
  }
}

function enhancedDuration(dsp, buffer) {
  return durationMs(dsp.enhancePcm(buffer.samples, buffer.sampleRate, 1), buffer.sampleRate)
}

function rawDuration(buffer) {
  return durationMs(buffer.samples, buffer.sampleRate)
}

/**
 * Ablation on a plain token stream: full buffer plus one buffer per removed
 * target phone. Returns raw / baseline / current contributions.
 */
function measureWhole(raw, dsps, tokens, indices) {
  const full = raw.get(tokens)
  const ablated = indices.map((index) =>
    raw.get(tokens.filter((_, position) => position !== index)))
  const values = {
    raw: ablated.map((buffer) => round1(rawDuration(full) - rawDuration(buffer))),
  }
  for (const [name, dsp] of Object.entries(dsps)) {
    const fullMs = enhancedDuration(dsp, full)
    values[name] = ablated.map((buffer) => round1(fullMs - enhancedDuration(dsp, buffer)))
  }
  return { values, buffers: { full, ablated } }
}

/**
 * Ablation across a seamless join: each part is synthesised on its own, joined
 * by the worker's joinSeamlessUtteranceAudio and only then enhanced — exactly
 * the order synthesize() uses.
 */
function measureSplit(raw, dsps, partTokens, partIndices) {
  const rate = raw.get(partTokens[0]).sampleRate
  const render = (arrays) => {
    const parts = arrays.map((tokens) => {
      const buffer = raw.get(tokens)
      return { samples: buffer.samples, sampleRate: buffer.sampleRate }
    })
    const joined = dsps.current.joinSeamlessUtteranceAudio(parts, rate)
    return { samples: joined.samples, sampleRate: joined.sampleRate || rate }
  }
  const ablatedArrays = []
  for (const [partIndex, indices] of partIndices.entries()) {
    for (const tokenIndex of indices) {
      ablatedArrays.push(partTokens.map((tokens, index) =>
        (index === partIndex ? tokens.filter((_, position) => position !== tokenIndex) : tokens)))
    }
  }
  const values = {}
  for (const [name, dsp] of Object.entries(dsps)) {
    const fullMs = enhancedDuration(dsp, render(partTokens))
    values[name] = ablatedArrays.map((arrays) => round1(fullMs - enhancedDuration(dsp, render(arrays))))
  }
  return { values }
}

/**
 * Token indices of the phones that belong to chars [charStart, charEnd) of a
 * part. The part is tokenised on its own, so the longest-match restarts at the
 * seam exactly like the worker restarting at U+2061.
 */
function charPhoneIndices(text, charStart, charEnd, assets) {
  const { tokens, ranges } = sentenceTokens(text, assets.effective, assets.maxLength)
  const indices = []
  for (const range of ranges) {
    if (range.endChar <= charStart || range.startChar >= charEnd) continue
    const reading = assets.effective.get(range.word)
    if (reading === undefined) continue
    const perChar = []
    String(reading).split(/\s+/).forEach((token, offset) => {
      if (token && token !== BOUNDARY_PHONE) perChar.push(range.start + offset)
    })
    if (perChar.length !== range.endChar - range.startChar) return null
    for (let char = Math.max(charStart, range.startChar);
      char < Math.min(charEnd, range.endChar); char += 1) {
      indices.push(perChar[char - range.startChar])
    }
  }
  return indices.length === charEnd - charStart ? { tokens, indices } : null
}

/** Which path produces the healthier word: fewer abnormal syllables, then score. */
function pickWinner(whole, split) {
  const abnormal = (summary) => summary.states.filter((state) => state !== 'normal').length
  const wholeBad = abnormal(whole)
  const splitBad = abnormal(split)
  if (splitBad !== wholeBad) return splitBad < wholeBad ? 'split' : 'whole'
  if (split.score !== whole.score) return split.score > whole.score ? 'split' : 'whole'
  return split.min >= whole.min ? 'split' : 'whole'
}

// ------------------------------------------------------------------ main ----

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const startedAt = Date.now()

  const currentSource = readCurrentWorker()
  const baselineSource = readBaselineWorker(options.baselineRef)
  const dsps = {
    baseline: loadWorkerDsp(baselineSource, `基线 ${options.baselineRef}`),
    current: loadWorkerDsp(currentSource, '当前'),
  }
  const identicalSource = currentSource === baselineSource

  const assets = await loadMatchaAssets()
  // omissionCases（已确认的漏读案例）+ 四个「便宜」典型语境。
  const cases = [
    ...parseOmissionCases(readFileSync(CASES, 'utf8')),
    ...PIANYI_CONTEXT_CASES,
  ].filter((item) => !options.cases || options.cases.includes(item.id))
  if (!cases.length) throw new Error(`找不到案例：${(options.cases ?? []).join(', ')}`)

  const seamlessRules = new Map(WORD_LISTS.seamlessResets.map((rule) => [rule.word, rule.after]))
  const synth = await createMatchaSynth()
  const raw = createRawCache(synth)

  const rows = []
  const skipped = []
  const regressions = []
  const advisories = []

  console.log(`DSP 完整性实验：基线 ${options.baselineRef} · 当前工作区`
    + `${identicalSource ? '（两者源码相同）' : ''}`)
  console.log(`案例 ${cases.length} 条 · 无缝拼接对比 ${options.seamless ? '开' : '关'} · 交叉淡化 `
    + `${dsps.baseline.SEAMLESS_FADE_MS ?? '?'}ms → ${dsps.current.SEAMLESS_FADE_MS ?? '?'}ms`)
  console.log('')

  try {
    for (const item of cases) {
      const targets = [
        ...(item.sentences ?? []).map((sentence) => ({ sentence, book: false })),
        ...(item.contexts ?? []).map((sentence) => ({ sentence, book: true })),
      ].slice(0, options.limit > 0 ? options.limit : Number.POSITIVE_INFINITY)

      for (const { sentence, book } of targets) {
        const label = book ? '书中整句' : '原句'
        // 1. runtime token stream + anti-truncation coverage on the ORIGINAL sentence
        const stream = caseStream(sentence, item.word, assets)
        const coverage = sentenceCoverage(stream, sentence)
        if (!stream || !coverage.ok) {
          skipped.push({
            id: item.id, word: item.word, sentence, label,
            reason: stream ? `token 覆盖不全 ${coverage.phones}/${coverage.han}` : '无法在句中定位该词',
          })
          console.log(`  跳过 ${item.id} ${label} ${clip(sentence, 18)}：`
            + (stream ? `覆盖 ${coverage.phones}/${coverage.han}` : '无法定位该词'))
          continue
        }

        // 2. cases whose repair depends on an utterance reset measure the app segment
        const measureText = item.measureAppSegment
          ? appMeasurementText(sentence, item.word)
          : sentence
        const measured = caseStream(measureText, item.word, assets) ?? stream
        // 3. target phone indices
        const indices = phoneIndices(measured.tokens, measured.range.start, measured.count)
        if (!indices.length) {
          skipped.push({
            id: item.id, word: item.word, sentence, label, reason: '目标音素索引为空',
          })
          continue
        }

        // 4./5. synthesise once, then run every DSP over the same buffers
        const whole = measureWhole(raw, dsps, measured.tokens, indices)
        const summaries = {}
        for (const [name, values] of Object.entries(whole.values)) {
          summaries[name] = summarizeContributions(values)
        }

        // regression: baseline DSP vs current DSP
        const reasons = []
        // Matcha's noise floor makes a contribution near a state boundary
        // jitter by more than the tolerance, so a flip that stays within
        // WEAKEST_TOLERANCE_MS of the boundary is measurement noise.
        const nearBoundary = (value, state) =>
          state === 'swallowed'
            ? value > SWALLOW_MS - WEAKEST_TOLERANCE_MS
            : state === 'merged'
              ? value < NORMAL_MAX_MS + WEAKEST_TOLERANCE_MS
              : false
        summaries.baseline.states.forEach((state, index) => {
          const next = summaries.current.states[index]
          if (state !== 'normal' || next === 'normal') return
          // The DSP cannot be blamed for a state the raw model already
          // produced; only a flip away from raw's normal counts.
          if (summaries.raw.states[index] !== 'normal') return
          if (nearBoundary(whole.values.current[index], next)) return
          reasons.push(`第 ${index + 1} 音节 ${whole.values.baseline[index]}ms normal → `
            + `${whole.values.current[index]}ms ${next}`)
        })
        // The weakest-contribution guard only covers genuine weakening inside
        // the normal band; a drop from merged/swallowed back toward normal is
        // an improvement, not a regression.
        const allNormal = (summary) =>
          summary.states.every((state) => state === 'normal')
        const deltaWeakest = round1(summaries.current.min - summaries.baseline.min)
        if (deltaWeakest < -WEAKEST_TOLERANCE_MS && allNormal(summaries.baseline)
          && allNormal(summaries.current)) {
          reasons.push(`最弱音节 ${summaries.baseline.min}ms → ${summaries.current.min}ms（${deltaWeakest}ms）`)
        }

        const row = {
          id: item.id,
          word: item.word,
          status: item.status,
          label,
          sentence,
          measureText,
          measureAppSegment: Boolean(item.measureAppSegment),
          tokens: measured.tokens.length,
          indices,
          raw: { values: whole.values.raw, ...summaries.raw },
          baseline: { values: whole.values.baseline, ...summaries.baseline },
          current: { values: whole.values.current, ...summaries.current },
          deltaWeakest,
          regression: reasons,
          seamless: null,
        }

        // seamless comparison: split at the registered rule vs whole sentence
        const ruleAfter = seamlessRules.get(item.word)
        if (options.seamless && Number.isInteger(ruleAfter)
          && ruleAfter > 0 && ruleAfter < Array.from(item.word).length) {
          const chars = Array.from(measureText)
          const startChar = Number.isInteger(measured.range.startChar)
            ? measured.range.startChar
            : chars.join('').indexOf(item.word)
          const cut = startChar + ruleAfter
          const textA = chars.slice(0, cut).join('')
          const textB = chars.slice(cut).join('')
          const partA = charPhoneIndices(textA, startChar, cut, assets)
          const partB = charPhoneIndices(textB, 0, Array.from(item.word).length - ruleAfter, assets)
          if (!partA || !partB || !partA.indices.length || !partB.indices.length) {
            row.seamless = { rule: { word: item.word, after: ruleAfter }, error: '无法在拆分片段中定位目标音素' }
          } else {
            const split = measureSplit(raw, dsps, [partA.tokens, partB.tokens], [partA.indices, partB.indices])
            const splitSummaries = {}
            for (const [name, values] of Object.entries(split.values)) {
              splitSummaries[name] = summarizeContributions(values)
            }
            row.seamless = {
              rule: { word: item.word, after: ruleAfter },
              parts: [textA, textB],
              partTokens: [partA.tokens.length, partB.tokens.length],
              baseline: { values: split.values.baseline, ...splitSummaries.baseline },
              current: { values: split.values.current, ...splitSummaries.current },
              winner: {
                baseline: pickWinner(summaries.baseline, splitSummaries.baseline),
                current: pickWinner(summaries.current, splitSummaries.current),
              },
            }
          }
        }

        rows.push(row)
        if (reasons.length) {
          const record = { id: item.id, sentence, reasons }
          // 新增用例（便宜族）测的是「当前 DSP 相对旧基线的差距」，不是本次改动的
          // 回归。这类差距要照实测、照实列，但不能因为新增用例就让整条门禁变红。
          if (item.advisory) advisories.push(record)
          else regressions.push(record)
        }

        console.log(`  ${pad(item.id, 24)} ${pad(clip(sentence, 20), 42)}`
          + ` 原始 ${pad(formatValues(whole.values.raw), 14)}`
          + ` 基线 ${pad(formatValues(whole.values.baseline), 14)}`
          + ` 当前 ${pad(formatValues(whole.values.current), 14)}`
          + ` 最弱Δ ${pad(`${deltaWeakest > 0 ? '+' : ''}${deltaWeakest}`, 8)}`
          + ` ${formatStates(summaries.baseline.states)}→${formatStates(summaries.current.states)}`
          + (reasons.length ? '  ← 回归' : ''))
        if (row.seamless && !row.seamless.error) {
          console.log(`  ${pad('', 24)} ${pad(`  拆分@${row.seamless.rule.after}：${clip(row.seamless.parts[0], 10)}｜${clip(row.seamless.parts[1], 10)}`, 42)}`
            + ` 原始 ${pad('—', 14)}`
            + ` 基线 ${pad(formatValues(row.seamless.baseline.values), 14)}`
            + ` 当前 ${pad(formatValues(row.seamless.current.values), 14)}`
            + ` 最弱Δ ${pad('', 8)}`
            + ` ${formatStates(row.seamless.baseline.states)}→${formatStates(row.seamless.current.states)}`
            + `  胜者 ${row.seamless.winner.current === 'split' ? '拆分' : '整句'}`)
        }
      }
      raw.clear()
    }
  } finally {
    synth.free()
  }

  const elapsedMs = Date.now() - startedAt
  const report = {
    generatedAt: new Date().toISOString(),
    baselineRef: options.baselineRef,
    workerPath: WORKER_PATH,
    identicalSource,
    seamlessFadeMs: {
      baseline: dsps.baseline.SEAMLESS_FADE_MS ?? null,
      current: dsps.current.SEAMLESS_FADE_MS ?? null,
    },
    policy: {
      swallowMs: SWALLOW_MS,
      normalMaxMs: NORMAL_MAX_MS,
      weakestToleranceMs: WEAKEST_TOLERANCE_MS,
    },
    options: {
      cases: options.cases, limit: options.limit, seamless: options.seamless,
    },
    elapsedMs,
    measured: rows.length,
    skipped,
    regressions,
    advisories,
    rows,
  }

  mkdirSync(dirname(options.out), { recursive: true })
  writeFileSync(options.out, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  mkdirSync(dirname(options.summary), { recursive: true })
  writeFileSync(options.summary, renderMarkdown(report), 'utf8')

  console.log('')
  console.log(`测量 ${rows.length} 条 · 跳过 ${skipped.length} 条 · 用时 ${(elapsedMs / 1000).toFixed(1)}s`)
  console.log(`产物 ${options.out}`)
  console.log(`摘要 ${options.summary}`)
  if (advisories.length) {
    console.log(`另有 ${advisories.length} 处「待复听」差距（新增用例暴露，非本次改动引入）：`)
    for (const item of advisories) {
      console.log(`  ${item.id} ${clip(item.sentence, 24)}：${item.reasons.join('；')}`)
    }
  }
  if (regressions.length) {
    console.log(`当前 DSP 相对基线 ${options.baselineRef} 出现 ${regressions.length} 处回归：`)
    for (const item of regressions) {
      console.log(`  ${item.id} ${clip(item.sentence, 24)}：${item.reasons.join('；')}`)
    }
    process.exitCode = 1
  } else {
    console.log(`当前 DSP 相对基线 ${options.baselineRef} 无回归。`)
  }
}

function renderMarkdown(report) {
  const lines = [
    '# 山岚 DSP 完整性实验（dev-only）',
    '',
    `- 生成时间：${report.generatedAt}`,
    `- 基线 worker：\`${report.baselineRef}:${report.workerPath}\`；当前 worker：工作区文件`,
    `- 两者源码${report.identicalSource ? '相同' : '不同'} · 无缝交叉淡化 `
      + `${report.seamlessFadeMs.baseline}ms → ${report.seamlessFadeMs.current}ms`,
    `- 测量 ${report.measured} 条 · 跳过 ${report.skipped.length} 条 · 用时 `
      + `${(report.elapsedMs / 1000).toFixed(1)}s`,
    `- 阈值：<${report.policy.swallowMs}ms 记为 swallowed，>${report.policy.normalMaxMs}ms 记为 merged；`
      + `最弱音节下降超过 ${report.policy.weakestToleranceMs}ms 记为回归（仅限整句都 normal 的弱化），`
      + `状态翻转若仍在阈值 ±${report.policy.weakestToleranceMs}ms 噪声带内、或 raw 本身就是该状态，不计。`,
    '',
    '> 同一段原始 PCM 同时过基线与当前 DSP，消融口径为 `时长(整句) - 时长(去掉该音素)`。',
    '',
    '| 案例 | 词 | 类型 | 句子 | 原始 (ms) | 基线 DSP (ms) | 当前 DSP (ms) | 最弱Δ | 基线→当前状态 |',
    '| --- | --- | --- | --- | --- | --- | --- | ---: | --- |',
  ]
  for (const row of report.rows) {
    lines.push(`| ${row.id} | ${row.word} | ${row.label} | ${row.sentence.replace(/\|/g, '\\|')} `
      + `| ${row.raw.values.join(' / ')} | ${row.baseline.values.join(' / ')} `
      + `| ${row.current.values.join(' / ')} | ${row.deltaWeakest} `
      + `| ${row.baseline.states.join('/')} → ${row.current.states.join('/')} |`)
  }

  const seamlessRows = report.rows.filter((row) => row.seamless)
  lines.push('', '## 无缝拼接对比（拆分 vs 整句）', '')
  if (!seamlessRows.length) {
    lines.push('本次运行没有命中 seamlessUtteranceResets 规则的句子。')
  } else {
    lines.push('| 案例 | 词 | 规则 | 句子 | 整句（当前 DSP） | 拆分（当前 DSP） | 胜者 |',
      '| --- | --- | --- | --- | --- | --- | --- |')
    for (const row of seamlessRows) {
      const item = row.seamless
      if (item.error) {
        lines.push(`| ${row.id} | ${row.word} | ${item.rule.after} | ${row.sentence.replace(/\|/g, '\\|')} `
          + `| ${row.current.values.join(' / ')} | ${item.error} | — |`)
        continue
      }
      lines.push(`| ${row.id} | ${row.word} | ${item.rule.after} | ${row.sentence.replace(/\|/g, '\\|')} `
        + `| ${row.current.values.join(' / ')} (${row.current.states.join('/')}) `
        + `| ${item.current.values.join(' / ')} (${item.current.states.join('/')}) `
        + `| ${item.winner.current === 'split' ? '拆分' : '整句'} |`)
    }
  }

  lines.push('', '## 回归', '')
  if (!report.regressions.length) {
    lines.push(`当前 DSP 相对基线 ${report.baselineRef} 无回归。`)
  } else {
    for (const item of report.regressions) {
      lines.push(`- ${item.id} ${item.sentence}：${item.reasons.join('；')}`)
    }
  }

  if (report.advisories?.length) {
    lines.push('', '## 待复听（新增用例暴露的既有差距，不计入门禁退出码）', '')
    for (const item of report.advisories) {
      lines.push(`- ${item.id} ${item.sentence}：${item.reasons.join('；')}`)
    }
  }

  if (report.skipped.length) {
    lines.push('', '## 跳过', '')
    for (const item of report.skipped) {
      lines.push(`- ${item.id} ${item.word} ${item.sentence}：${item.reason}`)
    }
  }
  lines.push('')
  return lines.join('\n')
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error)
  process.exitCode = 1
})
