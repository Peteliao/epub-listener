// lvdou-tts offline worker (classic worker, no imports).
//
// Runs 绿豆 TTS (lvdou-tts by di404) fully in the browser: a 49 KB dictionary-backed
// pinyin G2P WASM model turns Hanzi into tone-numbered pinyin, then the 89 KB LVD2 model
// plans durations/pitch and renders 24 kHz speech. Audio is returned as raw
// Float32 PCM, mirroring the protocol used by the sherpa and mili workers.
//
// Message-in : init (files, runtimeFiles, cacheName, model),
//              synth (jobId, text, speed, volume, dialogueGapMs, pauseScale),
//              cancel-job, dispose, dispose-lang
// Message-out: ready, result, error, disposed
//
// The synthesis core is adapted from the upstream web/js/engine.js (MIT,
// Copyright (c) 2026-2027 di404, https://github.com/di404/lvdou-tts). Model
// weights and the G2P model are non-commercial; see
// public/models/lvdou-zh-89kb/NOTICE and public/lvdou/NOTICE.md.

const SAMPLE_RATE = 24000
const HOP = 256
const SENTENCE_GAP_SEC = 0.18
const DEFAULT_SEED = 1

const encoder = new TextEncoder()
const decoder = new TextDecoder()

let tts = null
let g2p = null
let signature = ''
let cancelled = new Set()
let jobLangs = new Map()
let chain = Promise.resolve()

function errorMessage(error) {
  if (error instanceof Error && error.message) return error.message
  return String(error)
}

function postError(lang, jobId, error, code = 'synth-failed', initId) {
  self.postMessage({
    type: 'error',
    lang,
    initId,
    jobId,
    code,
    message: errorMessage(error),
    stack: error instanceof Error ? error.stack ?? null : null,
  })
}

function postReady(lang, initId, metrics) {
  self.postMessage({
    type: 'ready',
    lang,
    initId,
    sampleRate: SAMPLE_RATE,
    numSpeakers: 1,
    initMs: metrics.initMs,
    warmupMs: metrics.warmupMs,
    heapBytes: 0,
  })
}

async function readCached(cacheName, file) {
  const cache = await caches.open(cacheName)
  const segments = Array.isArray(file.parts) && file.parts.length ? file.parts : [file]
  const buffers = []
  let total = 0
  for (const segment of segments) {
    // Runtime files live in the shared runtime cache (shusheng-tts-runtime-*)
    // while pack files live in the per-pack model cache; a global lookup finds
    // either one by its absolute URL.
    const response = (await cache.match(segment.url)) ?? (await caches.match(segment.url))
    if (!response) throw new Error(`离线模型文件缺失：${segment.name}`)
    const buffer = new Uint8Array(await response.arrayBuffer())
    if (buffer.byteLength !== segment.bytes) {
      throw new Error(`离线模型文件不完整：${segment.name}`)
    }
    buffers.push(buffer)
    total += buffer.byteLength
  }
  if (buffers.length === 1) return buffers[0]
  const merged = new Uint8Array(total)
  let offset = 0
  for (const buffer of buffers) {
    merged.set(buffer, offset)
    offset += buffer.byteLength
  }
  return merged
}

function findFile(files, name) {
  const file = files.find((item) => item.name === name)
  if (!file) throw new Error(`模型清单缺少 ${name}`)
  return file
}

function findRuntimeFile(files, pattern, label) {
  const file = files.find((item) => pattern.test(item.name) || pattern.test(item.url))
  if (!file) throw new Error(`模型清单缺少运行时${label}`)
  return file
}

/* ---------- 绿豆引擎核心（改编自上游 web/js/engine.js） ---------- */

function sentences(text) {
  return text.match(/[^\n。！？!?]+[。！？!?]*/g) || []
}

function passText(ex, text) {
  ex.wasm_reset()
  const bytes = encoder.encode(text)
  const ptr = ex.wasm_alloc(bytes.length + 1)
  if (!ptr) throw new Error('离线音色内存不足。')
  const mem = new Uint8Array(ex.memory.buffer)
  mem.set(bytes, ptr)
  mem[ptr + bytes.length] = 0
  return ptr
}

function readingOf(text) {
  const lines = []
  for (const sentence of sentences(text)) {
    const length = g2p.g2p_convert(passText(g2p, sentence))
    const line =
      length > 0
        ? decoder.decode(new Uint8Array(g2p.memory.buffer, g2p.g2p_out_ptr(), length)).trim()
        : ''
    if (/[a-z]/i.test(line)) lines.push(line)
  }
  return lines.join('\n')
}

// 两路声音（声带 h、气流 n）相加，再把说话部分的音量调到同样大小。
function mixdown(h, n) {
  const y = new Float32Array(h.length)
  for (let i = 0; i < y.length; i += 1) y[i] = h[i] + n[i]
  const levels = []
  let max = 0
  for (let i = 0; i + HOP <= y.length; i += HOP) {
    let sum = 0
    for (let j = i; j < i + HOP; j += 1) sum += y[j] * y[j]
    const level = sum / HOP
    levels.push(level)
    if (level > max) max = level
  }
  const active = levels.filter((value) => value > max * 0.01)
  const rms = Math.sqrt(
    active.reduce((total, value) => total + value, 0) / Math.max(1, active.length),
  )
  const gain = rms > 1e-5 ? 0.17 / rms : 0
  for (let i = 0; i < y.length; i += 1) y[i] = Math.tanh(y[i] * gain)
  return y
}

function synthesizeReading(reading, speed) {
  const py = reading.trim()
  if (!py) return null
  const length = tts.tts_plan(passText(tts, py), speed)
  if (!length) return null
  if (!tts.tts_pitch()) return null
  const count = tts.tts_render(DEFAULT_SEED)
  if (!count) return null
  const buffer = tts.memory.buffer
  const voiced = new Float32Array(buffer, tts.tts_ptr(7), count).slice()
  const noise = new Float32Array(buffer, tts.tts_ptr(8), count).slice()
  return mixdown(voiced, noise)
}

function synthesizeText(text, message, stopped) {
  const speed = Number.isFinite(message.speed)
    ? Math.max(0.25, Math.min(4, message.speed))
    : 1
  const volume = Number.isFinite(message.volume)
    ? Math.max(0, Math.min(2, message.volume))
    : 1
  const dialogueGapMs = Number.isFinite(message.dialogueGapMs)
    ? Math.max(0, Math.min(2000, message.dialogueGapMs))
    : 60
  const pauseScale = Number.isFinite(message.pauseScale)
    ? Math.max(0.5, Math.min(1.5, message.pauseScale))
    : 1
  const sentenceGap = Math.round(SAMPLE_RATE * SENTENCE_GAP_SEC * pauseScale)
  const dialogueGap = Math.round((SAMPLE_RATE * dialogueGapMs * pauseScale) / 1000)
  // The driver marks independent utterances with U+2060; split there so the
  // reset keeps a real pause instead of being swallowed as an unknown char.
  const segments = String(text ?? '')
    .split('\u2060')
    .map((part) => part.trim())
    .filter(Boolean)
  if (!segments.length) return null

  const parts = []
  const gaps = []
  let pendingGap = 0
  let tokenCount = 0
  for (let segmentIndex = 0; segmentIndex < segments.length; segmentIndex += 1) {
    if (stopped()) return null
    const reading = readingOf(segments[segmentIndex])
    const lines = sentences(reading).filter((line) => /[a-z]/i.test(line))
    let produced = false
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      if (stopped()) return null
      const pcm = synthesizeReading(lines[lineIndex], speed)
      if (!pcm || !pcm.length) continue
      if (parts.length) gaps.push(pendingGap)
      parts.push(pcm)
      tokenCount += (lines[lineIndex].match(/[A-Za-zü:]+[1-5]/g) || []).length
      produced = true
      pendingGap = lineIndex === lines.length - 1 ? 0 : sentenceGap
    }
    if (produced) {
      pendingGap = segmentIndex === segments.length - 1 ? 0 : dialogueGap
    }
  }

  if (!parts.length) {
    // Punctuation-only or otherwise unpronounceable text: a short pause keeps
    // playback moving instead of failing the sentence.
    return {
      samples: new Float32Array(Math.round(SAMPLE_RATE * 0.12)),
      tokenCount: 0,
      parts: 0,
    }
  }

  const extra = gaps.reduce((sum, gap) => sum + gap, 0)
  const total = parts.reduce((sum, part) => sum + part.length, 0) + extra
  const samples = new Float32Array(total)
  let offset = 0
  for (let index = 0; index < parts.length; index += 1) {
    samples.set(parts[index], offset)
    offset += parts[index].length
    if (index < gaps.length) offset += gaps[index]
  }
  if (volume !== 1) {
    for (let index = 0; index < samples.length; index += 1) samples[index] *= volume
  }
  return { samples, tokenCount, parts: parts.length }
}

/* ---------- 生命周期与协议 ---------- */

function disposeState() {
  tts = null
  g2p = null
  signature = ''
}

async function loadEngine(wasmBytes, modelBytes, name, loadExport) {
  const { instance } = await WebAssembly.instantiate(wasmBytes, {})
  const exports = instance.exports
  exports.wasm_reset_all()
  const ptr = exports.wasm_alloc(modelBytes.length)
  if (!ptr) throw new Error(`模型加载失败：${name}`)
  new Uint8Array(exports.memory.buffer, ptr, modelBytes.length).set(modelBytes)
  if (!exports[loadExport](ptr, modelBytes.length)) {
    throw new Error(`模型加载失败：${name}`)
  }
  return exports
}

async function handleInit(message) {
  const files = message.files
  const runtimeFiles = message.runtimeFiles
  if (!Array.isArray(files) || !files.length) throw new Error('模型清单为空。')
  if (!Array.isArray(runtimeFiles) || !runtimeFiles.length) {
    throw new Error('模型清单缺少离线运行时。')
  }
  const config = message.model && message.model.config ? message.model.config : {}
  const modelFile = findFile(
    files,
    typeof config.model === 'string' ? config.model : 'lvdou.lvd',
  )
  const g2pFile = findFile(
    files,
    typeof config.g2p === 'string' ? config.g2p : 'g2p-dict.zg2u',
  )
  const ttsRuntime = findRuntimeFile(runtimeFiles, /lvdou\.wasm(?:$|\?)/, '语音模块')
  const g2pRuntime = findRuntimeFile(runtimeFiles, /g2p\.wasm(?:$|\?)/, '拼音模块')
  const nextSignature = [
    message.packId || '',
    message.packVersion || '',
    modelFile.url,
    g2pFile.url,
    message.runtimeVersion || '',
  ].join('|')
  if (tts && g2p && signature === nextSignature) {
    postReady(message.lang, message.initId, { initMs: 0, warmupMs: 0 })
    return
  }

  disposeState()
  const started = performance.now()
  cancelled = new Set()
  const [ttsWasmBytes, g2pWasmBytes, modelBytes, g2pBytes] = await Promise.all([
    readCached(message.cacheName, ttsRuntime),
    readCached(message.cacheName, g2pRuntime),
    readCached(message.cacheName, modelFile),
    readCached(message.cacheName, g2pFile),
  ])
  const nextTts = await loadEngine(ttsWasmBytes, modelBytes, modelFile.name, 'tts_load')
  const nextG2p = await loadEngine(g2pWasmBytes, g2pBytes, g2pFile.name, 'g2p_load')
  const initMs = Math.round(performance.now() - started)

  tts = nextTts
  g2p = nextG2p
  const warmStarted = performance.now()
  try {
    synthesizeReading('ni2 hao3', 1)
  } catch {
    // Warmup is best-effort; the first real synth will surface any error.
  }
  const warmupMs = Math.round(performance.now() - warmStarted)
  signature = nextSignature
  postReady(message.lang, message.initId, { initMs, warmupMs })
}

async function handleSynth(message) {
  const stopped = () => cancelled.has(message.jobId)
  try {
    if (stopped()) return
    if (!tts || !g2p) {
      postError(message.lang, message.jobId, new Error('离线音色尚未初始化。'), 'not-ready')
      return
    }
    const started = performance.now()
    const result = synthesizeText(message.text, message, stopped)
    if (stopped() || !result) return
    const synthMs = Math.round(performance.now() - started)
    self.postMessage(
      {
        type: 'result',
        lang: message.lang,
        epoch: message.epoch,
        jobId: message.jobId,
        samples: result.samples.buffer,
        sampleRate: SAMPLE_RATE,
        synthMs,
        frontend: 'lvdou-g2p',
        tokenCount: result.tokenCount,
        parts: result.parts,
      },
      [result.samples.buffer],
    )
  } catch (error) {
    if (stopped()) return
    postError(message.lang, message.jobId, error)
  } finally {
    cancelled.delete(message.jobId)
    jobLangs.delete(message.jobId)
  }
}

function handleDispose(lang) {
  if (lang) {
    for (const [jobId, jobLang] of jobLangs) {
      if (jobLang === lang) cancelled.add(jobId)
    }
    return
  }
  for (const jobId of jobLangs.keys()) cancelled.add(jobId)
  jobLangs.clear()
  disposeState()
  self.postMessage({ type: 'disposed' })
}

self.onmessage = (event) => {
  const message = event.data
  if (!message || typeof message !== 'object') return

  if (message.type === 'cancel-job') {
    cancelled.add(message.jobId)
    return
  }
  if (message.type === 'dispose-lang') {
    handleDispose(message.lang)
    return
  }
  if (message.type === 'dispose') {
    chain = chain.then(() => handleDispose(null)).catch(() => undefined)
    return
  }
  if (message.type === 'set-overlay') {
    // 绿豆自带 G2P 模型，不读取应用的读音覆盖表。
    self.postMessage({
      type: 'overlay-updated',
      lang: message.lang,
      epoch: message.epoch,
      ok: false,
      nativeStale: false,
    })
    return
  }

  if (message.type === 'synth' && message.jobId) {
    jobLangs.set(message.jobId, message.lang)
  }

  chain = chain
    .then(() => {
      if (message.type === 'init') return handleInit(message)
      if (message.type === 'synth') return handleSynth(message)
      return undefined
    })
    .catch((error) => {
      if (message.type === 'init') {
        disposeState()
        postError(message.lang, null, error, 'init-failed', message.initId)
      } else if (message.type === 'synth') {
        postError(message.lang, message.jobId, error)
      }
    })
}
