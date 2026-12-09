#!/usr/bin/env node
// Dev-only: Shanlan Audio Integrity Lab.
//
// Exports raw / joined / enhanced PCM for the six needs-listening omission
// cases, using the SHIPPED text and audio chain end to end:
//   preparePronunciationText -> matchaTextToTokens -> real Matcha WASM
//   -> joinSegmentedAudio -> enhancePcm
// No DSP value is changed here: trim/fade/enhance functions come straight from
// public/workers/sherpa-tts.worker.js via scripts/lib/workerAudio.mjs.
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import { ROOT, loadMatchaAssets } from './lib/reading.mjs'
import { parseOmissionCases } from './lib/omission.mjs'
import { createMatchaSynth } from './lib/matchaSynth.mjs'
import { loadFrontendSpeech } from './lib/frontendSpeech.mjs'
import { writeWav } from './lib/wav.mjs'
import {
  loadWorkerAudio,
  seamlessTrimOffsets,
  traceEnhancePcm,
} from './lib/workerAudio.mjs'

const CASES = resolve(ROOT, 'src/core/tts/omissionCases.v1.jsonl')
const OVERLAY = resolve(ROOT, 'src/core/tts/polyphones.v1.txt')
const DEFAULT_OUT = resolve(ROOT, 'scripts/out/integrity')
// Control group: no U+200B/U+2060/U+2061, no boundary quote, no curated
// overlay. The shipped base lexicon already has full-tone readings.
const VANILLA_IDS = new Set(['om-0002', 'om-0007', 'om-0009', 'om-0010'])

function parseArgs(argv) {
  const options = { out: DEFAULT_OUT, caseId: null, help: false }
  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') options.help = true
    else if (arg.startsWith('--out=')) {
      options.out = resolve(ROOT, arg.slice(6))
    } else if (arg.startsWith('--case=')) {
      options.caseId = arg.slice(7)
    } else {
      throw new Error(`未知参数：${arg}`)
    }
  }
  return options
}

function help() {
  console.log(`用法: npm run lab:integrity [-- --out=<目录>] [--case=om-0007]

针对 omissionCases.v1.jsonl 的 6 条 needs-listening 案例，复用生产链路导出：
  raw-segment-XX.wav   每段独立 WASM 原始 PCM（未裁剪、未拼接、未增强）
  raw-vanilla.wav       om-0002/0007/0009/0010 的裸原声对照：基础词典整句直出，
                        无 U+200B/U+2060/U+2061、无引号边界、无后处理
  joined.wav           分段裁剪 + 20ms 交叉淡化 / 120ms 静音连接之后
  enhanced.wav         当前 enhancePcm() 之后的最终 PCM
并打印 token 序列、裁剪样本数、增益、30ms 缓冲、12ms 淡入、20ms 交叉淡化等日志。
默认输出：scripts/out/integrity/，同时写入 report.json。

DSP 参数一个都不改；本脚本只做诊断，不写回任何规则或词表。`)
}

const ms = (samples, rate) => (samples / rate) * 1000
const shown = (text) => JSON.stringify(
  String(text)
    .replace(/\u200b/g, '␣')
    .replace(/\u2060/g, '⟠')
    .replace(/\u2061/g, '⟡'),
)

/** Same grouping as joinSegmentedAudio, so logs describe only real seams. */
function seamlessGroups(segments) {
  if (!segments || segments.length < 2) return []
  const seamlessOnly = segments.every((segment) => segment.joinBefore !== 'gap')
  const groups = []
  let current = [0]
  for (let index = 1; index < segments.length; index += 1) {
    if (segments[index].joinBefore === 'seamless') current.push(index)
    else {
      groups.push(current)
      current = [index]
    }
  }
  groups.push(current)
  return seamlessOnly ? [groups.flat()] : groups
}

/** One WASM run, shared by cases whose prepared text is identical. */
async function render(prepared, frontend, synth, worker) {
  const resetSegments = worker.utteranceSegments(prepared, true)
  const segments = resetSegments
    ?? [{ text: prepared, joinBefore: null }]
  const rendered = []
  const parts = []

  for (const [index, segment] of segments.entries()) {
    const converted = worker.matchaTextToTokens(segment.text, frontend, {
      allowEmpty: Boolean(resetSegments),
    })
    if (!converted.supported) {
      throw new Error(
        `第 ${index + 1} 段 G2P 失败：${converted.reason} @ ${converted.index}`,
      )
    }
    const started = Date.now()
    const result = synth.generate(converted.tokens, { speed: 1, silenceScale: 1 })
    const part = {
      segment,
      tokens: converted.tokens,
      tokenCount: converted.tokens.length,
      synthMs: Date.now() - started,
      samples: result.samples,
      sampleRate: result.sampleRate,
      durationMs: ms(result.samples.length, result.sampleRate),
    }
    rendered.push(part)
    parts.push(part)
  }

  const rate = rendered[0].sampleRate
  const joined = resetSegments
    ? worker.joinSegmentedAudio(rendered, rate, resetSegments)
    : rendered[0]
  const enhanced = traceEnhancePcm(joined.samples, rate, 1, worker)

  // Repeat the worker's exact trim to report from/to without a second algorithm.
  const trims = []
  const crossfades = []
  for (const group of seamlessGroups(resetSegments)) {
    if (group.length < 2) continue
    const prepared = group.map((index) =>
      worker.trimForSeamlessJoin(rendered[index].samples, rate))
    const fadeSamples = Math.min(
      Math.round((rate * worker.SEAMLESS_FADE_MS) / 1000),
      Math.floor(Math.min(...prepared.map((item) => item.length)) / 2),
    )
    crossfades.push({
      segments: group.map((index) => index + 1),
      samples: fadeSamples,
      ms: ms(fadeSamples, rate),
    })
    group.forEach((index, position) => {
      const { from, to } = seamlessTrimOffsets(
        rendered[index].samples, prepared[position])
      trims.push({
        index: index + 1,
        joinBefore: segments[index].joinBefore,
        inputSamples: rendered[index].samples.length,
        trimmedSamples: prepared[position].length,
        from,
        to,
        removedLeadingSamples: from,
        removedTrailingSamples: rendered[index].samples.length - to,
        ratio: worker.SEAMLESS_TRIM_RATIO,
        floor: worker.SEAMLESS_TRIM_FLOOR,
        frameMs: 10,
        marginMs: worker.SEAMLESS_TRIM_MARGIN_MS,
      })
    })
  }

  return {
    segments: parts.map((part) => ({
      index: parts.indexOf(part) + 1,
      text: part.segment.text,
      joinBefore: part.segment.joinBefore,
      tokens: part.tokens,
      tokenCount: part.tokenCount,
      synthMs: part.synthMs,
      samples: part.samples,
      sampleCount: part.samples.length,
      sampleRate: part.sampleRate,
      durationMs: part.durationMs,
    })),
    trims,
    rate,
    joined,
    crossfades,
    crossfadeMs: crossfades[0]?.ms ?? 0,
    crossfadeSamples: crossfades[0]?.samples ?? 0,
    gapMs: resetSegments?.some((segment) => segment.joinBefore === 'gap')
      ? worker.UTTERANCE_RESET_GAP_MS
      : 0,
    enhanced: enhanced.samples,
    enhanceTrace: enhanced.trace,
  }
}

/**
 * Control synthesis: the untouched feedback sentence with the base lexicon
 * only. Token-direct generation ignores the WASM-side lexicon, so the same
 * synth instance is safe to reuse; the JS front end is the only difference.
 */
function renderVanilla(text, frontend, synth, worker) {
  const converted = worker.matchaTextToTokens(text, frontend)
  if (!converted.supported) {
    throw new Error(`裸原声对照 G2P 失败：${converted.reason} @ ${converted.index}`)
  }
  const started = Date.now()
  const result = synth.generate(converted.tokens, { speed: 1, silenceScale: 1 })
  return {
    text,
    tokens: converted.tokens,
    tokenCount: converted.tokens.length,
    samples: result.samples,
    sampleRate: result.sampleRate,
    durationMs: ms(result.samples.length, result.sampleRate),
    synthMs: Date.now() - started,
  }
}

function printCase(record) {
  console.log(`\n=== ${record.id} · ${record.word} / ${record.char} ===`)
  console.log(`原始文本      : ${shown(record.originalText)}`)
  console.log(`实际处理文本  : ${shown(record.preparedText)}`)
  if (record.vanilla) {
    console.log(`raw-vanilla   : ${record.vanilla.tokenCount} tokens / ${record.vanilla.durationMs.toFixed(1)}ms / WASM ${record.vanilla.synthMs}ms -> ${record.vanilla.file}`)
    console.log(`    tokens : ${record.vanilla.tokens.join(' ')}`)
  }
  if (record.sharedSynthesisWith) {
    console.log(`复用合成      : ${record.sharedSynthesisWith}`)
  }
  for (const segment of record.segments) {
    console.log(`  segment-${String(segment.index).padStart(2, '0')} [${segment.joinBefore ?? 'single'}] ${shown(segment.text)}`)
    console.log(`    tokens (${segment.tokenCount}) : ${segment.tokens.join(' ')}`)
    console.log(`    raw ${segment.sampleCount.toLocaleString()} samples / ${segment.durationMs.toFixed(1)}ms / WASM ${segment.synthMs}ms -> ${segment.file}`)
  }
  for (const trim of record.trims) {
    console.log(`  seam trim #${trim.index}: ${trim.inputSamples} -> ${trim.trimmedSamples} samples; from=${trim.from} to=${trim.to}; 首删 ${trim.removedLeadingSamples} / 尾删 ${trim.removedTrailingSamples} samples; RMS 阈值=min(峰值×${trim.ratio}, ${trim.floor}) (${trim.frameMs}ms 帧, ${trim.marginMs}ms 余量)`)
  }
  console.log(`joined        : ${record.joinedSamples} samples / ${record.joinedMs.toFixed(1)}ms; crossfade ${record.crossfadeSamples} samples (${record.crossfadeMs.toFixed(1)}ms); gap ${record.gapMs}ms -> ${record.joinedFile}`)
  const trace = record.enhanceTrace
  console.log(`enhancePcm    : ${record.enhancedSamples} samples -> ${record.enhancedFile}`)
  console.log(`  情况 ${trace.case}; fadeAppliesToSpeechEdge=${trace.fadeAppliesToSpeechEdge}; fallbackToFullInput=${trace.fallbackToFullInput}`)
  console.log(`  阈值裁剪: 首删 ${trace.removedLeadingSamples} / 尾删 ${trace.removedTrailingSamples} samples; 自然尾韵保留 ${trace.retainedTailSamples} samples`)
  console.log(`  真零垫片: 前置 ${trace.addedLeadingBufferMs.toFixed(2)}ms / 后置 ${trace.addedTrailingBufferMs.toFixed(2)}ms; fadeInEnd=${trace.fadeInEnd} <= speechStart=${trace.speechStartOut}; fadeOutStart=${trace.fadeOutStart} >= speechEnd=${trace.speechEndOut}`)
  console.log(`  ${trace.fadeMs.toFixed(2)}ms fade: ${trace.fadeSamples} samples; RMS=${trace.rms.toFixed(6)} gain=${trace.gain.toFixed(4)} active=${trace.activeSamples} limiterHits=${trace.limitedSamples}`)
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) return help()

  const cases = parseOmissionCases(await readFile(CASES, 'utf8'))
    .filter((item) => item.status === 'needs-listening')
    .filter((item) => !options.caseId || item.id === options.caseId)
  if (!cases.length) throw new Error('没有匹配的 needs-listening 案例')

  const overlayText = await readFile(OVERLAY, 'utf8')
  const assets = await loadMatchaAssets(overlayText)
  const frontend = await loadFrontendSpeech()
  const protectedWords = frontend.overlayProtectedWords(overlayText)
  const worker = loadWorkerAudio()

  await mkdir(options.out, { recursive: true })
  const patchedPath = resolve(options.out, `.patched-${basename(assets.pack.model.config.lexicon)}`)
  const patched = Buffer.from(
    worker.patchLexicon(new TextEncoder().encode(assets.lexiconText), overlayText),
  )
  await writeFile(patchedPath, patched)
  const patchedText = new TextDecoder().decode(patched)
  const matchaFrontend = worker.createMatchaFrontend(patchedText, assets.tokensText)
  if (!matchaFrontend) throw new Error('生产词典前端构建失败')

  const vanillaPath = resolve(options.out, `.vanilla-${basename(assets.pack.model.config.lexicon)}`)
  await writeFile(vanillaPath, assets.lexiconText)
  const vanillaFrontend = worker.createMatchaFrontend(assets.lexiconText, assets.tokensText)
  if (!vanillaFrontend) throw new Error('基础词典前端构建失败')

  const synth = await createMatchaSynth({ lexiconPath: patchedPath })
  const report = {
    generatedAt: new Date().toISOString(),
    worker: worker.path,
    overlayHash: frontend.version.sources['src/core/tts/polyphones.v1.txt'],
    caseCount: cases.length,
    cases: [],
  }

  try {
    const cache = new Map()
    for (const item of cases) {
      const originalText = item.contexts?.[0] ?? item.sentences[0]
      const preparedText = frontend.preparePronunciationText(
        originalText,
        protectedWords,
      )
      let written = cache.get(preparedText)
      try {
        const dir = resolve(options.out, item.id)
        await mkdir(dir, { recursive: true })
        if (!written) {
          const rendered = await render(
            preparedText, matchaFrontend, synth, worker,
          )
          const files = []
          for (const segment of rendered.segments) {
            const file = resolve(
              dir,
              `raw-segment-${String(segment.index).padStart(2, '0')}.wav`,
            )
            writeWav(file, segment.samples, rendered.rate)
            files.push(file)
          }
          const joinedFile = resolve(dir, 'joined.wav')
          const enhancedFile = resolve(dir, 'enhanced.wav')
          writeWav(joinedFile, rendered.joined.samples, rendered.rate)
          writeWav(enhancedFile, rendered.enhanced, rendered.rate)
          written = { files, joinedFile, enhancedFile, rendered, sharedBy: [] }
          cache.set(preparedText, written)
        } else {
          // 同一段输入（om-0011/0012）只合成一次，复制 WAV 给每个案例。
          for (const file of written.files) {
            await copyFile(file, resolve(dir, basename(file)))
          }
          await copyFile(
            written.joinedFile, resolve(dir, basename(written.joinedFile)))
          await copyFile(
            written.enhancedFile, resolve(dir, basename(written.enhancedFile)))
        }
        written.sharedBy.push(item.id)

        let vanilla = null
        if (VANILLA_IDS.has(item.id)) {
          const control = renderVanilla(
            originalText, vanillaFrontend, synth, worker,
          )
          const vanillaFile = resolve(dir, 'raw-vanilla.wav')
          writeWav(vanillaFile, control.samples, control.sampleRate)
          vanilla = {
            text: control.text,
            tokens: control.tokens,
            tokenCount: control.tokenCount,
            samples: control.samples.length,
            durationMs: control.durationMs,
            synthMs: control.synthMs,
            file: vanillaFile,
          }
        }

        const { rendered } = written
        const files = written.files.map((file) => resolve(dir, basename(file)))
        const record = {
          id: item.id,
          word: item.word,
          char: item.char,
          originalText,
          preparedText,
          vanilla,
          sharedSynthesisWith: written.sharedBy.length > 1
            ? written.sharedBy[0]
            : null,
          segments: rendered.segments.map(
            ({ samples: _samples, ...rest }, index) => ({
              ...rest,
              file: files[index],
            }),
          ),
          trims: rendered.trims,
          joinedSamples: rendered.joined.samples.length,
          joinedMs: ms(rendered.joined.samples.length, rendered.rate),
          crossfades: rendered.crossfades,
          crossfadeSamples: rendered.crossfadeSamples,
          crossfadeMs: rendered.crossfadeMs,
          gapMs: rendered.gapMs,
          enhancedSamples: rendered.enhanced.length,
          enhanceTrace: rendered.enhanceTrace,
          joinedFile: resolve(dir, 'joined.wav'),
          enhancedFile: resolve(dir, 'enhanced.wav'),
        }
        report.cases.push(record)
        printCase(record)
      } catch (error) {
        report.cases.push({
          id: item.id,
          word: item.word,
          originalText,
          preparedText,
          error: error instanceof Error ? error.message : String(error),
        })
        console.error(`\n=== ${item.id} 失败：${report.cases.at(-1).error}`)
        process.exitCode = 1
      }
    }
  } finally {
    synth.free()
  }

  const reportPath = resolve(options.out, 'report.json')
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`)
  console.log(`\n报告: ${reportPath}`)
  console.log(`WAV : ${options.out}`)
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack : error)
  process.exitCode = 1
})
