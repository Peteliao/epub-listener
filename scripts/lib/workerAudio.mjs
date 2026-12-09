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
  'TRIM_THRESHOLD',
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
 *
 * Case A = a 30ms leading buffer was added, so the 12ms fade sits on silence.
 * Case B = no leading buffer (short input or speech starting at the sample),
 * so the fade applies directly to the effective speech edge.
 */
export function traceEnhancePcm(input, rate, volume = 1, worker = loadWorkerAudio()) {
  const {
    TRIM_THRESHOLD, TARGET_RMS, MAX_GAIN, LIMIT_KNEE, LIMIT_CEILING,
  } = worker

  let start = 0
  let end = input.length
  while (start < input.length && Math.abs(input[start]) < TRIM_THRESHOLD) start += 1
  while (end > start && Math.abs(input[end - 1]) < TRIM_THRESHOLD) end -= 1
  const detectedStart = start
  const detectedEnd = end
  const fallbackToFullInput = end - start < rate * 0.05

  let addedLeadingBufferMs = 0
  let addedTrailingBufferMs = 0
  if (fallbackToFullInput) {
    start = 0
    end = input.length
  } else {
    const padding = Math.round(rate * 0.03)
    const beforeStart = start
    const beforeEnd = end
    start = Math.max(0, start - padding)
    end = Math.min(input.length, end + padding)
    addedLeadingBufferMs = ((beforeStart - start) / rate) * 1000
    addedTrailingBufferMs = ((end - beforeEnd) / rate) * 1000
  }

  const trimmed = input.subarray(start, end)
  let sumSquares = 0
  let active = 0
  for (let i = 0; i < trimmed.length; i += 1) {
    const value = trimmed[i]
    if (Math.abs(value) < TRIM_THRESHOLD) continue
    sumSquares += value * value
    active += 1
  }
  const rms = active > 0 ? Math.sqrt(sumSquares / active) : 0
  const gain = rms > 1e-4 ? Math.min(MAX_GAIN, TARGET_RMS / rms) : 1
  const output = new Float32Array(trimmed.length)
  const fade = Math.min(Math.round(rate * 0.012), Math.floor(trimmed.length / 2))
  const kneeRange = LIMIT_CEILING - LIMIT_KNEE

  for (let i = 0; i < trimmed.length; i += 1) {
    let value = trimmed[i] * gain * volume
    const magnitude = Math.abs(value)
    if (magnitude > LIMIT_KNEE) {
      const limited =
        LIMIT_KNEE + kneeRange * Math.tanh((magnitude - LIMIT_KNEE) / kneeRange)
      value = value < 0 ? -limited : limited
    }
    if (fade > 0) {
      if (i < fade) value *= i / fade
      const tail = trimmed.length - 1 - i
      if (tail < fade) value *= tail / fade
    }
    output[i] = Math.max(-1, Math.min(1, value))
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

  const trace = {
    case: addedLeadingBufferMs > 0 ? 'A (leading buffer)' : 'B (speech edge)',
    fadeAppliesToSpeechEdge: addedLeadingBufferMs === 0,
    fallbackToFullInput,
    detectedStart,
    detectedEnd,
    removedLeadingSamples: detectedStart,
    removedTrailingSamples: input.length - detectedEnd,
    trimStart: start,
    trimEnd: end,
    addedLeadingBufferMs,
    addedTrailingBufferMs,
    fadeSamples: fade,
    fadeMs: (fade / rate) * 1000,
    activeSamples: active,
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
