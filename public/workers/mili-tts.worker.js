// mili-tts offline worker (module worker).
//
// Runs the Rust/WASM frontend + yomi + the frozen trunk and FiLM voice adapter
// away from the page thread, mirroring the driver protocol used by
// sherpa-tts.worker.js. Audio is returned as raw Float32 PCM at 24 kHz; the
// driver turns it into an AudioBuffer with the usual MediaSession / lock-screen
// pipeline.
//
// mili-tts v0.3.x (zh-en-l1-1) loads one shared trunk plus a small `.film.gguf`
// adapter per voice. Runtime <= 0.1.0 (single self-contained voice GGUF) is
// still accepted as a fallback so an offline install with the previous manifest
// keeps working until its next online refresh.
//
// Message-in : init (files, runtimeFiles, cacheName, lexiconOverlay, model),
//              synth (jobId, text, speed, speakerId, volume, dialogueGapMs…),
//              set-overlay, cancel-job, dispose, dispose-lang
// Message-out: ready, result, error, overlay-updated, disposed
import './mili-token-patch.js'

const SAMPLE_RATE = 24000
const DEFAULT_SEED = 42

let mili = null
let voiceHandle = -1
let legacyRuntime = false
let sampleRate = SAMPLE_RATE
let overlay = null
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
    sampleRate,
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

function speakSentence(instance, symbols, tones, handle, legacy, speakerId, speed) {
  return legacy
    ? instance.speak(symbols, tones, handle, speakerId, speed, 0, DEFAULT_SEED)
    : instance.speak(symbols, tones, handle, speed, 0, DEFAULT_SEED)
}

function disposeState() {
  if (mili) {
    try { mili.free() } catch { /* already released */ }
  }
  mili = null
  voiceHandle = -1
  legacyRuntime = false
  signature = ''
  overlay = null
}

async function handleInit(message) {
  const files = message.files
  const runtimeFiles = message.runtimeFiles
  if (!Array.isArray(files) || !files.length) throw new Error('模型清单为空。')
  if (!Array.isArray(runtimeFiles) || !runtimeFiles.length) throw new Error('模型清单缺少离线运行时。')
  const config = message.model && message.model.config ? message.model.config : {}
  const yomiFile = findFile(files, typeof config.yomi === 'string' ? config.yomi : 'yomi.gguf')
  const trunkFile =
    typeof config.trunk === 'string' ? findFile(files, config.trunk) : null
  const voiceFile = findFile(
    files,
    typeof config.voice === 'string'
      ? config.voice
      : trunkFile
        ? 'suqing.film.gguf'
        : 'suqing.gguf',
  )
  const nextSignature = `${message.packId || ''}|${message.packVersion || ''}|${voiceFile.url}|${yomiFile.url}|${(trunkFile && trunkFile.url) || ''}|${message.runtimeVersion || ''}`
  const nextOverlay = message.lexiconOverlay || ''
  if (mili && signature === nextSignature) {
    // Same pack & voice: only the overlay may have changed (curated table or
    // per-book auto readings). Hot-swap it without touching the runtime.
    overlay = globalThis.MiliTokenPatch.parseOverlay(nextOverlay)
    postReady(message.lang, message.initId, { initMs: 0, warmupMs: 0 })
    return
  }

  disposeState()
  const started = performance.now()
  cancelled = new Set()
  const glueFile = findRuntimeFile(runtimeFiles, /\.js(?:$|\?)/, '脚本')
  const wasmFile = findRuntimeFile(runtimeFiles, /\.wasm(?:$|\?)/, '模块')

  const [glueBytes, wasmBytes, yomiBytes, voiceBytes, trunkBytes] = await Promise.all([
    readCached(message.cacheName, glueFile),
    readCached(message.cacheName, wasmFile),
    readCached(message.cacheName, yomiFile),
    readCached(message.cacheName, voiceFile),
    trunkFile ? readCached(message.cacheName, trunkFile) : Promise.resolve(null),
  ])

  const glueText = new TextDecoder().decode(glueBytes)
  const glueUrl = URL.createObjectURL(new Blob([glueText], { type: 'text/javascript' }))
  let runtime
  try {
    runtime = await import(/* webpackIgnore: true */ glueUrl)
  } finally {
    URL.revokeObjectURL(glueUrl)
  }
  await runtime.default({ module_or_path: wasmBytes })
  const instance = new runtime.Mili()
  instance.load_yomi(yomiBytes)
  const loadReserved = (bytes, method) => {
    const at = runtime.reserve(bytes.length)
    new Uint8Array(runtime.wasm_memory().buffer, at, bytes.length).set(bytes)
    return instance[method]()
  }
  let handle
  let legacy = false
  if (
    trunkBytes &&
    typeof instance.load_trunk === 'function' &&
    typeof instance.load_adapter === 'function'
  ) {
    // v0.3.x: shared zh-en trunk + per-voice FiLM adapter.
    loadReserved(trunkBytes, 'load_trunk')
    handle = loadReserved(voiceBytes, 'load_adapter')
  } else {
    // Legacy single-file voice (v0.1.0 runtime keeps `load_voice`).
    legacy = true
    handle = loadReserved(voiceBytes, 'load_voice')
  }
  const initMs = Math.round(performance.now() - started)

  const warmStarted = performance.now()
  try {
    const warm = speakSentence(
      instance,
      ['<bos>', 'a', '<eos>'],
      new Uint8Array([0, 1, 0]),
      handle,
      legacy,
      0,
      0.98,
    )
    warm.free()
  } catch {
    // Warmup is best-effort; the first real synth will surface any error.
  }
  const warmupMs = Math.round(performance.now() - warmStarted)

  mili = instance
  voiceHandle = handle
  legacyRuntime = legacy
  sampleRate = instance.sample_rate() || SAMPLE_RATE
  overlay = globalThis.MiliTokenPatch.parseOverlay(nextOverlay)
  signature = nextSignature
  postReady(message.lang, message.initId, { initMs, warmupMs })
}

function joinSamples(parts, gaps, total) {
  const extra = gaps.reduce((sum, gap) => sum + gap, 0)
  const output = new Float32Array(total + extra)
  let offset = 0
  for (let index = 0; index < parts.length; index += 1) {
    output.set(parts[index], offset)
    offset += parts[index].length
    if (index < gaps.length) offset += gaps[index]
  }
  return output
}

function synthesizeText(text, message, stopped) {
  const speed = Number.isFinite(message.speed) ? Math.max(0.25, Math.min(4, message.speed)) : 1
  const volume = Number.isFinite(message.volume) ? Math.max(0, Math.min(2, message.volume)) : 1
  const dialogueGapMs = Number.isFinite(message.dialogueGapMs)
    ? Math.max(0, Math.min(2000, message.dialogueGapMs))
    : 60
  const pauseScale = Number.isFinite(message.pauseScale)
    ? Math.max(0.5, Math.min(1.5, message.pauseScale))
    : 1
  // The driver marks independent utterances with U+2060. mili's read() treats
  // it as silent, so split here to keep a real pause at each reset, matching
  // the 120 ms / dialogue-gap behaviour of the other engines.
  const segments = String(text)
    .split('\u2060')
    .map((part) => part.trim())
    .filter(Boolean)
  if (!segments.length) return null

  const parts = []
  const gaps = []
  let tokenCount = 0
  let sentencesCount = 0
  for (let segmentIndex = 0; segmentIndex < segments.length; segmentIndex += 1) {
    if (stopped()) return null
    const segment = segments[segmentIndex]
    const sentences = JSON.parse(mili.read(segment))
    if (!Array.isArray(sentences) || !sentences.length) continue
    let patched = 0
    try {
      patched = globalThis.MiliTokenPatch.applyOverlay(segment, sentences, overlay)
    } catch {
      patched = 0
    }
    for (const sentence of sentences) {
      if (stopped()) return null
      // v0.3.x reports a per-language calibrated speed (zh 0.98 / en 0.92 /
      // cs 0.95); the upstream demo multiplies the user speed by it. Legacy
      // single-voice frontends emitted no default_speed.
      const languageSpeed =
        !legacyRuntime && Number.isFinite(sentence.default_speed) && sentence.default_speed > 0
          ? Math.max(0.25, Math.min(4, speed * sentence.default_speed))
          : speed
      const speech = speakSentence(
        mili,
        sentence.symbols,
        Uint8Array.from(sentence.tones),
        voiceHandle,
        legacyRuntime,
        message.speakerId | 0,
        languageSpeed,
      )
      let audio
      try {
        audio = speech.audio()
      } finally {
        speech.free()
      }
      parts.push(audio)
      tokenCount += sentence.symbols.length
      sentencesCount += 1
    }
    if (segmentIndex < segments.length - 1) {
      gaps.push(Math.round((sampleRate * dialogueGapMs * pauseScale) / 1000))
    }
  }
  if (!parts.length) return null
  const total = parts.reduce((sum, part) => sum + part.length, 0)
  const samples = joinSamples(parts, gaps, total)
  if (volume !== 1) {
    for (let index = 0; index < samples.length; index += 1) samples[index] *= volume
  }
  return { samples, tokenCount, sentences: sentencesCount, parts: sentencesCount }
}

async function handleSynth(message) {
  const stopped = () => cancelled.has(message.jobId)
  try {
    if (stopped()) return
    if (!mili) {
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
        sampleRate,
        synthMs,
        frontend: legacyRuntime ? 'mili-v1' : 'mili-v2',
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
    // Fast path: never queue behind an init/synth that is already running.
    if (mili) {
      try {
        overlay = globalThis.MiliTokenPatch.parseOverlay(message.lexiconOverlay || '')
        self.postMessage({
          type: 'overlay-updated',
          lang: message.lang,
          epoch: message.epoch,
          ok: true,
          nativeStale: false,
        })
      } catch (error) {
        self.postMessage({
          type: 'overlay-updated',
          lang: message.lang,
          epoch: message.epoch,
          ok: false,
          nativeStale: false,
        })
      }
    } else {
      self.postMessage({
        type: 'overlay-updated',
        lang: message.lang,
        epoch: message.epoch,
        ok: false,
        nativeStale: false,
      })
    }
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
