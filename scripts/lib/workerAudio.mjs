// Dev-only: run the SHIPPED worker's audio functions in Node.
//
// The DSP numbers are deliberately not copied into the lab. The worker is a
// classic script with no exports, so we execute the checked-in source in a vm
// and hand back the real functions. If the worker changes, the lab changes
// with it; `traceEnhancePcm` additionally proves its logged numbers match the
// worker's output sample for sample.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import vm from 'node:vm'
import { ROOT } from './reading.mjs'

export const WORKER_PATH = resolve(
  ROOT,
  'public',
  'workers',
  'sherpa-tts.worker.js',
)

const EXPORTS = [
  'utteranceSegments',
  'trimForSeamlessJoin',
  'joinSegmentedAudio',
  'createMatchaFrontend',
  'matchaTextToTokens',
  'patchLexicon',
  'enhancePcm',
  'UTTERANCE_RESET',
  'SEAMLESS_UTTERANCE_RESET',
  'UTTERANCE_RESET_GAP_MS',
  'SEAMLESS_FADE_MS',
  'SEAMLESS_TRIM_RATIO',
  'SEAMLESS_TRIM_FLOOR',
  'SEAMLESS_TRIM_MARGIN_MS',
  'TRIM_THRESHOLD',
  'SILENCE_WINDOW_MS',
  'ZERO_LEAD_MS',
  'ZERO_TAIL_MS',
  'TAIL_RETAIN_MS',
  'FADE_MS',
  'TARGET_RMS',
  'MAX_GAIN',
  'LIMIT_KNEE',
  'LIMIT_CEILING',
]

let cached = null

export function loadWorkerAudio() {
  if (cached) return cached
  const source = readFileSync(WORKER_PATH, 'utf8')
  const messages = []
  const context = {
    console,
    performance,
    TextDecoder,
    TextEncoder,
    self: {
      postMessage: (message) => messages.push(message),
      close: () => undefined,
      onmessage: null,
    },
  }
  vm.createContext(context)
  vm.runInContext(
    `${source}\n;globalThis.__lab = { ${EXPORTS.join(', ')} }`,
    context,
    { filename: WORKER_PATH },
  )
  const probe = context.__lab
  const missing = EXPORTS.filter((name) => probe[name] === undefined)
  if (missing.length) {
    throw new Error(`worker 缺少导出：${missing.join(', ')}`)
  }
  cached = { ...probe, source, messages, path: WORKER_PATH }
  return cached
}

/**
 * Runs the exact enhancePcm arithmetic with instrumentation, and refuses to
 * report numbers unless the samples match the shipped worker bit for bit.
 * The worker's own constants are used, so DSP changes cannot silently drift
 * away from the logged numbers.
 */
export function traceEnhancePcm(input, rate, volume = 1, worker = loadWorkerAudio()) {
  const {
    TRIM_THRESHOLD, SILENCE_WINDOW_MS, ZERO_LEAD_MS, ZERO_TAIL_MS,
    TAIL_RETAIN_MS, FADE_MS, TARGET_RMS, MAX_GAIN, LIMIT_KNEE, LIMIT_CEILING,
  } = worker

  const window = Math.max(1, Math.round((rate * SILENCE_WINDOW_MS) / 1000))
  const activity = new Int32Array(input.length + 1)
  for (let i = 0; i < input.length; i += 1) {
    activity[i + 1] = activity[i] + (Math.abs(input[i]) >= TRIM_THRESHOLD ? 1 : 0)
  }
  const hasSpeech = (from, to) =>
    activity[Math.min(to, input.length)] - activity[Math.max(0, from)] > 0

  let start = 0
  while (start < input.length && !hasSpeech(start, start + window)) start += 1
  let end = input.length
  while (end > start && !hasSpeech(Math.max(start, end - window), end)) end -= 1

  const leading = Math.round((rate * ZERO_LEAD_MS) / 1000)
  const trailing = Math.round((rate * ZERO_TAIL_MS) / 1000)
  const retain = Math.round((rate * TAIL_RETAIN_MS) / 1000)
  const coreEnd = Math.min(input.length, end + retain)
  const core = input.subarray(start, coreEnd)
  const output = new Float32Array(leading + core.length + trailing)
  output.set(core, leading)

  let sumSquares = 0
  let active = 0
  for (let i = 0; i < core.length; i += 1) {
    const value = core[i]
    if (Math.abs(value) < TRIM_THRESHOLD) continue
    sumSquares += value * value
    active += 1
  }
  const rms = active > 0 ? Math.sqrt(sumSquares / active) : 0
  const gain = rms > 1e-4 ? Math.min(MAX_GAIN, TARGET_RMS / rms) : 1
  const kneeRange = LIMIT_CEILING - LIMIT_KNEE
  let limitedSamples = 0

  for (let i = 0; i < core.length; i += 1) {
    let value = core[i] * gain * volume
    const magnitude = Math.abs(value)
    if (magnitude > LIMIT_KNEE) {
      limitedSamples += 1
      const softened =
        LIMIT_KNEE + kneeRange * Math.tanh((magnitude - LIMIT_KNEE) / kneeRange)
      value = value < 0 ? -softened : softened
    }
    output[leading + i] = Math.max(-1, Math.min(1, value))
  }

  const fadeIn = Math.min(Math.round((rate * FADE_MS) / 1000), leading)
  const fadeOut = Math.min(Math.round((rate * FADE_MS) / 1000), trailing)
  for (let i = 0; i < fadeIn; i += 1) output[leading - fadeIn + i] *= i / fadeIn
  for (let i = 0; i < fadeOut; i += 1) {
    output[leading + core.length + i] *= 1 - i / fadeOut
  }

  const reference = worker.enhancePcm(input, rate, volume)
  if (reference.length !== output.length) {
    throw new Error('诊断镜像与 worker enhancePcm 的输出长度不一致')
  }
  for (let i = 0; i < output.length; i += 1) {
    if (reference[i] !== output[i]) {
      throw new Error(`诊断镜像与 worker enhancePcm 在第 ${i} 个样本上不一致`)
    }
  }

  const speechStartOut = leading
  const speechEndOut = leading + core.length
  const trace = {
    case: 'A (true zero padding)',
    fadeAppliesToSpeechEdge: false,
    fallbackToFullInput: false,
    detectedStart: start,
    detectedEnd: end,
    removedLeadingSamples: start,
    removedTrailingSamples: input.length - end,
    trimStart: start,
    trimEnd: coreEnd,
    retainedTailSamples: coreEnd - end,
    addedLeadingBufferMs: (leading / rate) * 1000,
    addedTrailingBufferMs: (trailing / rate) * 1000,
    zeroLeadSamples: leading,
    zeroTailSamples: trailing,
    fadeSamples: fadeIn,
    fadeMs: (fadeIn / rate) * 1000,
    fadeInEnd: speechStartOut,
    fadeOutStart: speechEndOut,
    speechStartOut,
    speechEndOut,
    activeSamples: active,
    limitedSamples,
    rms,
    gain,
    inputSamples: input.length,
    outputSamples: output.length,
  }
  return { samples: output, trace }
}

/** Exact trim offsets from the worker's subarray view; no second implementation. */
export function seamlessTrimOffsets(original, trimmed) {
  const from = (trimmed.byteOffset - original.byteOffset) / 4
  return { from, to: from + trimmed.length }
}
