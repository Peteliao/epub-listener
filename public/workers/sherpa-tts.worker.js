/* Classic worker: Sherpa-onnx TTS runtime is loaded with importScripts and
   expects the Emscripten glue to publish `Module` and `createOfflineTts`
   on the global scope.

   One Worker hosts up to two TTS instances (Chinese and English) inside the
   same WASM module, so loading a second language does not allocate a second
   512 MB heap. Each language keeps its own MEMFS directory to avoid model,
   token, and lexicon collisions. */

'use strict'

const MODEL_CONFIG_KEYS = {
  vits: 'offlineTtsVitsModelConfig',
  matcha: 'offlineTtsMatchaModelConfig',
  kokoro: 'offlineTtsKokoroModelConfig',
}

const RUNTIME_ROOT = '/models'
const LANGS = ['zh', 'en']
// Releasing the MEMFS copies keeps only the ORT sessions resident, which is
// where the model weights actually live after init. Flip this off if a runtime
// turns out to read model files lazily.
const RELEASE_MODEL_FILES = true

let runtime = null
let runtimePromise = null
let lastRuntimeError = ''
let initChain = Promise.resolve()
const cancelledJobs = new Set()

function createSlot(lang) {
  return {
    lang,
    dir: `${RUNTIME_ROOT}/${lang}`,
    tts: null,
    sampleRate: 0,
    numSpeakers: 0,
    speakerId: 0,
    ready: false,
    initializing: false,
    modelType: '',
    files: [],
    releasedModelBytes: 0,
    oovWords: null,
    frontend: null,
    // E1: keep the unpatched lexicon + init descriptor so set-overlay can
    // rebuild the JS frontend in ~0.2s instead of reloading the whole runtime.
    baseLexiconText: '',
    initData: null,
    nativeStale: false,
  }
}

const slots = {
  zh: createSlot('zh'),
  en: createSlot('en'),
}

// U+2060 starts a fresh utterance with a 120ms pause; U+2061 is a registered
// word-internal fusion seam joined with a 6–8ms equal-power crossfade.
// U+2062 marks a dialogue/strong-terminal boundary: also a fresh utterance,
// but joined with a shorter, configurable natural pause (40–80ms).
// U+2063 marks a long-clause micro-gap: fixed 35ms, independent of dialogue.
const UTTERANCE_RESET = '\u2060'
const SEAMLESS_UTTERANCE_RESET = '\u2061'
const DIALOGUE_RESET = '\u2062'
const LONG_CLAUSE_RESET = '\u2063'
const UTTERANCE_RESET_GAP_MS = 120
const DEFAULT_DIALOGUE_GAP_MS = 60
const MIN_DIALOGUE_GAP_MS = 40
const MAX_DIALOGUE_GAP_MS = 80
const LONG_CLAUSE_GAP_MS = 35
const SEAMLESS_FADE_MS = 7
const WORD_JOINER = '\u200b'
const MATCHA_FRONTEND_VERSION = 'matcha-g2p-v1'
const MATCHA_NATIVE_FRONTEND = 'native'
const MAX_TOKENS_PER_REQUEST = 8192

// These are the punctuation symbols the Baker frontend actually emits. In
// particular, Chinese commas/enumeration marks/colons all become the comma
// token; semicolons are consumed as sentence boundaries without a token, and
// an ellipsis is three periods. Quotes, em dashes and other OOV punctuation are
// dropped, while uncovered Han/Latin/number text is never silently discarded.
const MATCHA_PUNCTUATION = {
  '，': ',', ',': ',', '、': ',', '：': ',', ':': ',',
  '。': '.', '.': '.', '．': '.', '！': '!', '!': '!', '？': '?', '?': '?',
  '…': '...',
}
// A short question/exclamation ending in [怎么/什么/这么/那么/为什么] with an
// optional particle loses its neutral syllable when the next token is the
// punctuation. Insert the trained ID-7 silence boundary before that token.
const SHORT_QUESTION_PUNCTUATION = /[？?！!]/u
const SHORT_QUESTION_PHRASE =
  /(?:怎么|什么|这么|那么|为什么)(?:了|呢|啊|呀)?$/u
const OOV_PUNCTUATION = /[\p{P}\p{S}\p{Z}\p{C}]/u

// 句首豁免名单：这些词的词首静音边界在请求开头会让首音节被模型压掉
// （占便宜没够。的「占」127.7ms → 220.6ms）。与 scripts/lib/reading.mjs 的
// REQUEST_START_BOUNDARY_EXEMPT 一一对应，改动必须同时改两处。
// 经历 与 谢天谢地 刻意不在名单里：真实 WASM 实测句首去掉前导 " 后第二/第三
// 音节会被吞（经历 163/70ms vs 198/105ms；谢天谢地 267/174/70/163ms），
// 见 npm run audit:omission 的 om-0004 / om-0008。
const REQUEST_START_BOUNDARY_EXEMPT = new Set([
  '占便宜', '地点', '空地', '地图',
])
const UNSUPPORTED_TEXT = /[\p{Script=Han}\p{L}\p{N}\p{M}]/u
const HAN_CHAR = /^\p{Script=Han}$/u

// A2 runtime degradation: base lexicon rows can carry a phone the Baker model
// never trained (A1 keeps these out of shipped data, but a reader must not lose
// the whole offline session to one bad row or one out-of-GB2312 character).
// These aliases map a known model-gap reading onto the closest trained phone.
// Only applied as a last resort by fallbackHanTokens, never to a valid row.
const PHONE_ALIASES = new Map([
  // All six GB2312 phones the Baker model has no token for.
  ['shei2', 'shui2'], ['zhei4', 'zhe4'], ['tei1', 'te4'],
  ['hng', 'heng1'], ['ng2', 'en2'], ['ng3', 'en3'], ['ng4', 'en4'],
])

// A3: digit-by-digit readings, so a residual Arabic numeral does not force the
// whole sentence to native fallback. The application frontend normally expands
// numbers first (normalizeSpeechText); this is the Worker-side safety net for
// text that reached here unexpanded. All tokens exist in tokens.txt.
// 'ling2' (trained/toned), not the untrained toneless 'ling' — a toneless
// phone produces a strange or silent syllable on this model.
const DIGIT_PHONES = ['ling2', 'yi1', 'er4', 'san1', 'si4', 'wu3', 'liu4', 'qi1', 'ba1', 'jiu3']
// Characters that appear in real books but carry no pinyin-pro reading.
// Leave empty until a reading is confirmed by hand: guessing a phone here
// would trade a skipped character for a wrong one. Unlisted characters fall
// through to the sentence-level "skip this character" degradation below.
const RARE_HAN_READINGS = new Map([])
// A rejected toneless reading may have a single hand-verified toned form that
// the model can speak (er -> er2). Never guess a tone for an arbitrary phone.
const TONED_FALLBACKS = new Map([['er', 'er2']])

// Neutral phones the Baker model was actually trained on. Mirrors
// src/core/tts/trainedNeutrals.v1.txt — keep both lists in sync. A toneless
// token that exists in tokens.txt but is absent here produces a strange or
// silent syllable, so contextual rewrites and pinyin fallbacks must reject it
// (B3 point 4: this used to let 不 → bu slip through).
const TRAINED_NEUTRAL_PHONES = new Set([
  'ba', 'bo', 'da', 'de', 'er', 'huo', 'jia', 'la', 'le', 'li',
  'ma', 'me', 'men', 'ne', 'shang', 'shi', 'tou', 'yi', 'zhe', 'zi',
])

function utteranceParts(text, enabled) {
  if (!enabled) return null
  const parts = String(text)
    .split(new RegExp(`[${UTTERANCE_RESET}${DIALOGUE_RESET}${LONG_CLAUSE_RESET}]`))
    .map((part) => part.trim()).filter(Boolean)
  return parts.length > 1 ? parts : null
}

function utteranceSegments(text, enabled) {
  const source = String(text)
  if (!enabled || (!source.includes(UTTERANCE_RESET)
    && !source.includes(DIALOGUE_RESET)
    && !source.includes(LONG_CLAUSE_RESET)
    && !source.includes(SEAMLESS_UTTERANCE_RESET))) return null
  const segments = []
  let start = 0
  let joinBefore = null
  for (let index = 0; index < source.length; index += 1) {
    const sentinel = source[index]
    if (sentinel !== UTTERANCE_RESET
      && sentinel !== DIALOGUE_RESET
      && sentinel !== LONG_CLAUSE_RESET
      && sentinel !== SEAMLESS_UTTERANCE_RESET) continue
    const part = source.slice(start, index).trim()
    if (part) segments.push({ text: part, joinBefore: segments.length ? joinBefore : null })
    joinBefore = sentinel === UTTERANCE_RESET ? 'gap'
      : sentinel === DIALOGUE_RESET ? 'dialogue'
        : sentinel === LONG_CLAUSE_RESET ? 'clause' : 'seamless'
    start = index + 1
  }
  const part = source.slice(start).trim()
  if (part) segments.push({ text: part, joinBefore: segments.length ? joinBefore : null })
  return segments.length > 1 ? segments : null
}

function joinUtteranceAudio(results, sampleRate, gapMs) {
  const gap = Math.max(0, Math.round((sampleRate * gapMs) / 1000))
  const total = results.reduce((sum, item) => sum + item.samples.length, 0)
    + gap * Math.max(0, results.length - 1)
  const samples = new Float32Array(total)
  let offset = 0
  for (const item of results) {
    samples.set(item.samples, offset)
    offset += item.samples.length + gap
  }
  return { samples, sampleRate }
}

function trimForSeamlessJoin(samples, sampleRate) {
  const frame = Math.max(1, Math.round(sampleRate * 0.01))
  const count = Math.floor(samples.length / frame)
  const rms = new Float32Array(count)
  let peak = 0
  for (let index = 0; index < count; index += 1) {
    let sum = 0
    const offset = index * frame
    for (let i = 0; i < frame; i += 1) sum += samples[offset + i] ** 2
    const value = Math.sqrt(sum / frame)
    rms[index] = value
    if (value > peak) peak = value
  }
  if (!count || peak < 1e-6) return samples
  // A record-relative floor still trims quiet consonants on loud words, and 2%
  // of peak erased the decay tail of 垣. Keep a very low absolute floor as well.
  const floor = Math.min(peak * 0.004, 0.0012)
  let first = -1
  let last = -1
  for (let index = 0; index < count; index += 1) {
    if (rms[index] < floor) continue
    if (first < 0) first = index
    last = index
  }
  if (first < 0) return samples
  const margin = Math.round(sampleRate * 0.03)
  const from = Math.max(0, first * frame - margin)
  const to = Math.min(samples.length, (last + 1) * frame + margin)
  return samples.subarray(from, to)
}

function joinSeamlessUtteranceAudio(results, sampleRate, fadeMs = SEAMLESS_FADE_MS) {
  const prepared = results.map((item) => trimForSeamlessJoin(item.samples, sampleRate))
    .filter((samples) => samples.length > 0)
  if (!prepared.length) return { samples: new Float32Array(0), sampleRate }
  if (prepared.length === 1) return { samples: prepared[0], sampleRate }
  const fade = Math.min(
    Math.max(0, Math.round(sampleRate * fadeMs / 1000)),
    Math.floor(Math.min(...prepared.map((samples) => samples.length)) / 2),
  )
  const total = prepared.reduce((sum, samples) => sum + samples.length, 0)
    - fade * (prepared.length - 1)
  const samples = new Float32Array(total)
  let offset = 0
  prepared.forEach((part, index) => {
    if (index === 0) {
      samples.set(part, 0)
      offset = part.length
      return
    }
    const overlapStart = offset - fade
    for (let i = 0; i < fade; i += 1) {
      const t = fade <= 1 ? 1 : i / (fade - 1)
      samples[overlapStart + i] = samples[overlapStart + i] * Math.cos(t * Math.PI / 2)
        + part[i] * Math.sin(t * Math.PI / 2)
    }
    samples.set(part.subarray(fade), offset)
    offset += part.length - fade
  })
  return { samples, sampleRate }
}

// D1: scale the three Worker join gaps by the pause preset and speech rate.
// Mirrors scaledWorkerGapMs() in src/core/text/pauseBudget.ts — keep in sync.
// At scale=1 and rate=1 every gap is byte-identical to the original constants.
function scaleGapMs(baseMs, scale, rate, bounds) {
  const preference = Math.min(1.5, Math.max(0.5, scale || 1))
  const speechRate = Math.min(2, Math.max(0.5, rate || 1))
  const rateScale = speechRate === 1 ? 1 : Math.sqrt(speechRate)
  const scaled = (baseMs * preference) / rateScale
  return Math.round(Math.min(bounds?.max ?? Infinity, Math.max(bounds?.min ?? 0, scaled)))
}

function joinSegmentedAudio(results, sampleRate, segments, dialogueGapMs = DEFAULT_DIALOGUE_GAP_MS, pauseScale = 1, rate = 1) {
  const gapMs = scaleGapMs(
    Math.min(
      MAX_DIALOGUE_GAP_MS,
      Math.max(MIN_DIALOGUE_GAP_MS, Number(dialogueGapMs) || DEFAULT_DIALOGUE_GAP_MS),
    ),
    pauseScale, rate,
  )
  const utteranceMs = scaleGapMs(UTTERANCE_RESET_GAP_MS, pauseScale, rate)
  const clauseMs = scaleGapMs(LONG_CLAUSE_GAP_MS, pauseScale, rate)
  const groups = []
  let current = { items: [results[0]], gapBefore: 0 }
  for (let index = 1; index < results.length; index += 1) {
    const joinBefore = segments[index].joinBefore
    if (joinBefore === 'seamless') current.items.push(results[index])
    else {
      groups.push(current)
      current = {
        items: [results[index]],
        gapBefore: joinBefore === 'dialogue' ? gapMs
          : joinBefore === 'clause' ? clauseMs
            : utteranceMs,
      }
    }
  }
  groups.push(current)
  const joined = groups.map((group) => group.items.length === 1
    ? group.items[0]
    : joinSeamlessUtteranceAudio(group.items, sampleRate))
  if (!groups.some((group) => group.gapBefore > 0)) {
    return joinSeamlessUtteranceAudio(joined, sampleRate)
  }
  const gapSamples = (group) => Math.round(sampleRate * group.gapBefore / 1000)
  const total = joined.reduce((sum, item) => sum + item.samples.length, 0)
    + groups.slice(1).reduce((sum, group) => sum + gapSamples(group), 0)
  const samples = new Float32Array(total)
  let offset = 0
  joined.forEach((item, index) => {
    if (index > 0) offset += gapSamples(groups[index])
    samples.set(item.samples, offset)
    offset += item.samples.length
  })
  return { samples, sampleRate }
}

// The published runtime is built for Node and unconditionally imports
// `path` inside its MEMFS layer. Workers need a small POSIX shim instead.
const posixPath = {
  isAbsolute(path) {
    return typeof path === 'string' && path.length > 0 && path.charAt(0) === '/'
  },
  normalize(path) {
    let value = String(path)
    if (!value) return '.'
    const absolute = value.charCodeAt(0) === 47
    const trailing = value.charCodeAt(value.length - 1) === 47
    const segments = value.split('/')
    const output = []
    for (const segment of segments) {
      if (!segment || segment === '.') continue
      if (segment === '..') {
        if (output.length > 0 && output[output.length - 1] !== '..') output.pop()
        else if (!absolute) output.push('..')
      } else {
        output.push(segment)
      }
    }
    let result = output.join('/')
    if (!result && !absolute) result = '.'
    if (result && trailing && result !== '/') result += '/'
    return (absolute ? '/' : '') + result
  },
  dirname(path) {
    const value = String(path)
    if (!value) return '.'
    const normalized = posixPath.normalize(value)
    if (normalized === '/') return '/'
    const index = normalized.lastIndexOf('/')
    if (index < 0) return '.'
    if (index === 0) return '/'
    return normalized.slice(0, index)
  },
  basename(path) {
    const value = String(path).replace(/\/+$/, '')
    const index = value.lastIndexOf('/')
    return index < 0 ? value : value.slice(index + 1)
  },
  join(...parts) {
    return posixPath.normalize(parts.filter(Boolean).join('/'))
  },
  join2(left, right) {
    return posixPath.join(left, right)
  },
  resolve(...parts) {
    let output = ''
    for (let i = parts.length - 1; i >= 0; i -= 1) {
      if (!parts[i]) continue
      output = `${parts[i]}/${output}`
      if (String(parts[i]).startsWith('/')) break
    }
    return posixPath.normalize(output.startsWith('/') ? output : `/${output}`)
  },
  relative(from, to) {
    const fromParts = posixPath.normalize(from).split('/').filter(Boolean)
    const toParts = posixPath.normalize(to).split('/').filter(Boolean)
    let shared = 0
    while (
      shared < fromParts.length &&
      shared < toParts.length &&
      fromParts[shared] === toParts[shared]
    ) {
      shared += 1
    }
    const up = new Array(fromParts.length - shared).fill('..')
    return up.concat(toParts.slice(shared)).join('/')
  },
}

posixPath.posix = posixPath
posixPath.sep = '/'

self.require = (id) => {
  if (id === 'path') return posixPath
  if (id === 'crypto') {
    return {
      randomFillSync(view) {
        self.crypto.getRandomValues(view)
        return view
      },
    }
  }
  throw new Error(`Unsupported runtime module in worker: ${id}`)
}

function post(message, transfer) {
  self.postMessage(message, transfer || [])
}

function normalizeLang(value) {
  return value === 'en' ? 'en' : 'zh'
}

self.onmessage = (event) => {
  const data = event.data
  if (!data || typeof data !== 'object') return

  if (data.type === 'init') {
    // Serialise initialisation: both languages share one WASM module, and
    // writing large files while another instance boots would interleave.
    const task = () => init(data)
    initChain = initChain.then(task, task).catch(() => undefined)
  } else if (data.type === 'synth') {
    void synthesize(data)
  } else if (data.type === 'set-overlay') {
    void updateOverlay(data)
  } else if (data.type === 'cancel-job') {
    // Queued behind a running synthesis is fine: when the job is finally
    // dequeued, synthesize() skips it instead of burning a second of CPU.
    if (typeof data.jobId === 'string') {
      cancelledJobs.add(data.jobId)
      if (cancelledJobs.size > 32) {
        const oldest = cancelledJobs.values().next().value
        if (oldest !== undefined) cancelledJobs.delete(oldest)
      }
    }
  } else if (data.type === 'probe') {
    // Diagnostics-only: lets a lab harness confirm that the ONNX copies were
    // released from MEMFS while synthesis still works.
    const lang = normalizeLang(data.lang)
    const slot = slots[lang]
    const fs = runtime?.FS
    const memfs = memfsStats(fs, slot.dir)
    post({
      type: 'probe-result',
      lang,
      files: slot.files.map((name) => ({
        name,
        exists: Boolean(fs?.analyzePath(`${slot.dir}/${name}`)?.exists),
      })),
      releasedModelBytes: slot.releasedModelBytes,
      heapBytes: runtime?.HEAPF32 ? runtime.HEAPF32.byteLength : 0,
      memfsFiles: memfs.files,
      memfsBytes: memfs.bytes,
    })
  } else if (data.type === 'dispose-lang') {
    const lang = normalizeLang(data.lang)
    disposeSlot(slots[lang])
    post({ type: 'disposed', lang })
  } else if (data.type === 'dispose') {
    dispose()
  }
}

async function loadRuntime(data) {
  if (runtime) return runtime
  if (!runtimePromise) {
    runtimePromise = (async () => {
      importScripts(data.glueUrl, data.apiUrl)

      const factory = self.Module
      if (
        typeof factory !== 'function' ||
        typeof self.createOfflineTts !== 'function'
      ) {
        throw new Error('TTS runtime did not expose its factory.')
      }

      return await factory({
        locateFile: () => data.wasmUrl,
        print: () => {},
        printErr: (text) => {
          lastRuntimeError = String(text).slice(0, 500)
        },
      })
    })().catch((error) => {
      runtimePromise = null
      throw error
    })
  }
  runtime = await runtimePromise
  return runtime
}

async function init(data) {
  const lang = normalizeLang(data.lang)
  const slot = slots[lang]

  if (slot.ready) {
    postReady(slot, 0, 0)
    return
  }
  if (slot.initializing) return
  slot.initializing = true

  try {
    const module = await loadRuntime(data)
    const fs = module.FS
    if (!fs) throw new Error('TTS runtime did not expose a filesystem.')
    ensureDir(fs, RUNTIME_ROOT)
    ensureDir(fs, slot.dir)

    await writeModelFiles(fs, data, slot)
    // E1: retain a shallow copy of the init descriptor for later set-overlay.
    slot.initData = { ...data }

    const startedAt = performance.now()
    const instance = self.createOfflineTts(module, buildTtsConfig(data, slot.dir))
    if (!instance || !instance.handle) {
      throw new Error('TTS instance could not be created.')
    }

    slot.tts = instance
    slot.sampleRate = instance.sampleRate || data.sampleRate || 0
    slot.numSpeakers = instance.numSpeakers || 1
    slot.speakerId = normalizeSpeaker(data.speakerId, slot.numSpeakers)
    slot.modelType =
      typeof data.model?.type === 'string' ? data.model.type : ''
    slot.files = (Array.isArray(data.files) ? data.files : [])
      .map((file) => file?.name)
      .filter((name) => typeof name === 'string')
    if (lang === 'en') slot.oovWords = buildOovWords(fs, data, slot.dir)
    if (lang === 'zh' && slot.modelType === 'matcha') {
      // Read back what writeModelFiles actually put in MEMFS, including the
      // lexicon overlay. The default frontend must never diverge from the
      // native instance's effective lexicon/token inventory.
      slot.frontend = buildMatchaFrontend(fs, data, slot.dir)
    }

    const warmupStart = performance.now()
    let warmedUp = false
    try {
      instance.generate({
        text:
          typeof data.model?.warmupText === 'string'
            ? data.model.warmupText
            : '你好。',
        sid: slot.speakerId,
        speed: 1,
      })
      warmedUp = true
    } catch {
      // A failed warmup is reported when the first real sentence is requested.
    }
    // createOfflineTts() loads both ONNX sessions into memory, and the warmup
    // exercises the vocoder once. Dropping the MEMFS copies afterwards frees
    // about 129MB for 山岚; the small lexicon/FST files stay as a safety margin
    // and are rewritten from Cache on a later re-init anyway.
    if (warmedUp && RELEASE_MODEL_FILES) releaseModelFiles(fs, slot)
    slot.releasedModelBytes = (Array.isArray(data.files) ? data.files : [])
      .filter(
        (file) =>
          warmedUp && RELEASE_MODEL_FILES && /\.onnx$/i.test(file?.name ?? ''),
      )
      .reduce((sum, file) => sum + (Number(file.bytes) || 0), 0)

    slot.ready = true
    slot.initializing = false
    post({
      type: 'ready',
      lang,
      sampleRate: slot.sampleRate,
      numSpeakers: slot.numSpeakers,
      initMs: Math.round(warmupStart - startedAt),
      warmupMs: Math.round(performance.now() - warmupStart),
      heapBytes: module.HEAPF32 ? module.HEAPF32.byteLength : 0,
      releasedModelBytes: slot.releasedModelBytes,
      speakerId: slot.speakerId,
    })
  } catch (error) {
    slot.initializing = false
    cleanupSlot(slot)
    post({
      type: 'error',
      lang,
      code: 'init-failed',
      message: `${error instanceof Error ? error.message : String(error)}${
        lastRuntimeError ? ` · ${lastRuntimeError}` : ''
      }`,
      stack: error instanceof Error ? error.stack : null,
    })
  }
}

// Kristin's base lexicon maps the article "a" to the letter name /eɪ/ and has
// no entries for two letter names. Patch them in memory so the downloaded
// pack keeps matching its manifest hash.
const ENGLISH_LEXICON_PATCH = [
  'a || ə',
  'ef || ˈ ɛ f',
  'aitch || ˈ e ɪ t ʃ',
].join('\n')

function ensureDir(fs, dir) {
  try {
    fs.mkdir(dir)
  } catch {
    // Already present after a retry.
  }
}

async function readVerifiedFile(cache, file) {
  const response = await cache.match(file.url)
  if (!response) {
    throw new Error(`离线音色文件 ${file.name} 缺失，请重新下载音色包。`)
  }

  let buffer
  try {
    buffer = await response.arrayBuffer()
  } catch {
    throw new Error(`无法读取离线音色文件 ${file.name}，请重新下载音色包。`)
  }
  if (buffer.byteLength !== file.bytes) {
    throw new Error(`离线音色文件 ${file.name} 大小不符，请重新下载音色包。`)
  }

  const digest = await sha256Hex(buffer)
  if (digest !== file.sha256.toLowerCase()) {
    throw new Error(`离线音色文件 ${file.name} 校验失败，请重新下载音色包。`)
  }
  return buffer
}

async function writeModelFiles(fs, data, slot) {
  const dir = slot.dir
  if (!Array.isArray(data.files) || data.files.length === 0) {
    throw new Error('离线音色文件清单为空。')
  }
  if (typeof data.cacheName !== 'string' || !data.cacheName) {
    throw new Error('离线音色缓存信息缺失。')
  }
  if (typeof caches === 'undefined') {
    throw new Error('当前浏览器无法读取离线音色缓存。')
  }

  const cache = await caches.open(data.cacheName)
  for (const file of data.files) {
    if (
      !file ||
      typeof file.name !== 'string' ||
      typeof file.url !== 'string' ||
      typeof file.bytes !== 'number' ||
      typeof file.sha256 !== 'string'
    ) {
      throw new Error('离线音色文件清单格式不正确。')
    }

    const parts = Array.isArray(file.parts) && file.parts.length ? file.parts : [file]
    let buffer
    if (parts.length === 1) {
      buffer = await readVerifiedFile(cache, file)
    } else {
      const merged = new Uint8Array(file.bytes)
      let offset = 0
      for (const part of parts) {
        const partBuffer = await readVerifiedFile(cache, part)
        merged.set(new Uint8Array(partBuffer), offset)
        offset += partBuffer.byteLength
      }
      if (offset !== file.bytes) {
        throw new Error(`离线音色文件 ${file.name} 大小不符，请重新下载音色包。`)
      }
      const digest = await sha256Hex(merged)
      if (digest !== file.sha256.toLowerCase()) {
        throw new Error(`离线音色文件 ${file.name} 校验失败，请重新下载音色包。`)
      }
      buffer = merged.buffer
    }

    const lexiconName =
      typeof data.model?.config?.lexicon === 'string'
        ? data.model.config.lexicon
        : ''
    const matchaPatch =
      data.model?.type === 'matcha' &&
      file.name === lexiconName &&
      typeof data.lexiconOverlay === 'string'
    const englishPatch = data.lang === 'en' && file.name === lexiconName

    let content = new Uint8Array(buffer)
    if (matchaPatch) {
      // E1: keep the unpatched lexicon so set-overlay can re-patch + rebuild
      // the frontend without re-initialising the whole WASM runtime.
      slot.baseLexiconText = new TextDecoder().decode(buffer).replace(/^\uFEFF/, '')
      content = patchLexicon(buffer, data.lexiconOverlay)
    } else if (englishPatch) {
      content = patchLexicon(buffer, ENGLISH_LEXICON_PATCH)
    }
    fs.writeFile(`${dir}/${file.name}`, content)
  }
}

// Matcha assigns its space-format lexicon into a map, so the last line for a
// word wins. Overrides only take effect after the original lines for those
// words are removed; appending them at the end then pins the intended reading.
function patchLexicon(buffer, overlay) {
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  const original = decoder.decode(buffer).replace(/^\uFEFF/, '')
  const overlayLines = String(overlay)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
  if (overlayLines.length === 0) return new Uint8Array(buffer)

  const overlayWords = new Set(
    overlayLines.map((line) => line.split(/\s+/)[0]),
  )
  const kept = original
    .split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trim()
      return trimmed && !overlayWords.has(trimmed.split(/\s+/)[0])
    })
  return encoder.encode(`${kept.join('\n')}\n${overlayLines.join('\n')}\n`)
}

async function sha256Hex(buffer) {
  if (!self.crypto?.subtle) {
    throw new Error('当前环境无法校验离线音色文件。')
  }
  const digest = await self.crypto.subtle.digest('SHA-256', buffer)
  let hex = ''
  for (const byte of new Uint8Array(digest)) {
    hex += byte.toString(16).padStart(2, '0')
  }
  return hex
}

function buildTtsConfig(data, dir) {
  const type = data.model?.type
  const configKey = MODEL_CONFIG_KEYS[type]
  if (!configKey) {
    throw new Error(`不支持的离线音色类型：${type || '未知'}。`)
  }
  if (!data.model.config || typeof data.model.config !== 'object') {
    throw new Error('离线音色模型配置缺失。')
  }

  const fileNames = new Set(
    (Array.isArray(data.files) ? data.files : []).map((file) => file.name),
  )
  const modelConfig = {}
  for (const [field, value] of Object.entries(data.model.config)) {
    if (Array.isArray(value)) {
      modelConfig[field] = value
        .map((item) => resolveModelValue(item, fileNames, dir))
        .join(',')
    } else {
      modelConfig[field] = resolveModelValue(value, fileNames, dir)
    }
  }

  const ruleFsts = Array.isArray(data.model.ruleFsts) ? data.model.ruleFsts : []
  const ruleFstPaths = ruleFsts.map((name) => {
    if (!fileNames.has(name)) {
      throw new Error(`规则文件 ${name} 不在音色包中。`)
    }
    return `${dir}/${name}`
  })

  return {
    offlineTtsModelConfig: {
      [configKey]: modelConfig,
      numThreads: 1,
      debug: 0,
      provider: 'cpu',
    },
    ruleFsts: ruleFstPaths.join(','),
    ruleFars: '',
    // The app already splits text into sentence-sized utterances, so let each
    // utterance reach the model in one piece instead of being cut again every
    // 20 words. Natural punctuation pauses survive at the default scale.
    maxNumSentences: 20,
    silenceScale: 1,
  }
}

function resolveModelValue(value, fileNames, dir) {
  if (typeof value === 'string' && fileNames.has(value)) {
    return `${dir}/${value}`
  }
  return value
}

function normalizeSpeaker(value, count) {
  const requested = Number.isFinite(value) ? Math.trunc(value) : 0
  const max = Math.max(0, (count || 1) - 1)
  return Math.min(Math.max(0, requested), max)
}

function buildOovWords(fs, data, dir) {
  const name = data.model?.config?.lexicon
  if (typeof name !== 'string') return null
  try {
    const text = new TextDecoder().decode(fs.readFile(`${dir}/${name}`))
    const words = new Set()
    for (const line of text.split('\n')) {
      if (!line || line.startsWith('#')) continue
      const separator = line.indexOf('||')
      if (separator < 0) continue
      const word = line.slice(0, separator).trim().toLowerCase()
      if (word && !word.includes(' ')) words.add(word)
    }
    return words
  } catch {
    // Without the word list the model still reads known words; it only skips
    // unknown ones as before.
    return null
  }
}

function buildMatchaFrontend(fs, data, dir) {
  const tokensName = data.model?.config?.tokens
  if (typeof tokensName !== 'string' || !tokensName) return null
  try {
    const tokensText = new TextDecoder().decode(fs.readFile(`${dir}/${tokensName}`))
    const lexiconName = data.model?.config?.lexicon
    let lexiconText = ''
    if (typeof lexiconName === 'string' && lexiconName) {
      try {
        // This is the patched MEMFS file, not the unpatched pack asset.
        lexiconText = new TextDecoder().decode(fs.readFile(`${dir}/${lexiconName}`))
      } catch {
        // Explicit tokens can still be validated. Text requests will conservatively
        // fall back to native because there are no usable lexicon entries.
      }
    }
    return createMatchaFrontend(lexiconText, tokensText)
  } catch {
    // A missing token inventory must not prevent the native model from
    // initializing; text requests report a conservative native fallback.
    return null
  }
}

/** Pure, deliberately small Matcha application frontend (no jieba/FST/number rules). */
function createMatchaFrontend(lexiconText, tokensText) {
  const tokens = new Set()
  for (const line of String(tokensText).replace(/^\uFEFF/, '').split(/\r?\n/)) {
    // tokens.txt is "symbol id". Its first Baker row has an empty symbol (id 0);
    // trimming before parsing would invent a valid token named "0".
    const match = /^(\S+)\s+(\d+)\s*$/.exec(line)
    if (!match) continue
    const id = Number(match[2])
    if (Number.isSafeInteger(id) && id >= 0) tokens.add(match[1])
  }
  if (tokens.size === 0) return null

  const entries = new Map()
  for (const line of String(lexiconText).replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const fields = line.trim().split(/\s+/)
    if (fields.length < 2 || !fields[0] || line.trim().startsWith('#')) continue
    const [word, ...phones] = fields
    // Matcha's map uses the last row. Keep invalid rows as explicit holes so a
    // bad overlay cannot silently fall through to shorter/base readings.
    entries.delete(word)
    entries.set(word, phones.every((phone) => tokens.has(phone)) ? phones : null)
  }
  let maxWordLength = 0
  for (const word of entries.keys()) {
    maxWordLength = Math.max(maxWordLength, Array.from(word).length)
  }
  return { tokens, entries, maxWordLength }
}

/**
 * Last-resort reading for a Han character the runtime lexicon does not cover.
 * pinyin-pro resolves the character from its context, but only readings that
 * exist as model tokens are accepted; anything else stays uncovered so the
 * caller can still fall back to the system voice.
 */
const PINYIN_PRO_URL = '../vendor/pinyin-pro.js'
const FALLBACK_CONTEXT_CHARS = 6
let pinyinToolkitLoaded = false

function pinyinToolkit() {
  if (self.pinyinPro && typeof self.pinyinPro.pinyin === 'function') return self.pinyinPro
  if (typeof importScripts !== 'function' || pinyinToolkitLoaded) return null
  pinyinToolkitLoaded = true
  try {
    const base = self.location && self.location.href
      ? new URL(PINYIN_PRO_URL, self.location.href).href
      : PINYIN_PRO_URL
    importScripts(base)
  } catch {
    return null
  }
  return self.pinyinPro && typeof self.pinyinPro.pinyin === 'function' ? self.pinyinPro : null
}

function whitelistedReading(reading, frontend, strict = false) {
  if (!reading || typeof reading !== 'string') return null
  // Neutral tones come back as base+0, while the model's token table stores
  // them without the number.
  for (const candidate of [reading, reading.replace(/0$/, '')]) {
    if (!frontend.tokens.has(candidate)) continue
    // A toneless phone is only speakable when the acoustic model trained it.
    // Toned readings (1-4) are always fine.
    if (strict && !/[1-4]$/.test(candidate)
      && !TRAINED_NEUTRAL_PHONES.has(String(candidate).toLowerCase())) {
      continue
    }
    return [candidate]
  }
  return null
}

function safeReading(reading, frontend, strict = true) {
  const direct = whitelistedReading(reading, frontend, strict)
  if (direct) return direct
  const toned = TONED_FALLBACKS.get(String(reading ?? '').toLowerCase())
  return toned ? whitelistedReading(toned, frontend, strict) : null
}

// U+200B is a word-boundary protection barrier: it must stay a hard boundary
// for lexicon longest-match and request segmentation, but it is NOT a semantic
// boundary — the text before/after it is still the same sentence. U+2060 (new
// utterance) and U+2061 (seamless join) DO open a fresh contextual unit.
// U+2062/U+2063 are acoustic breaths only, transparent to both.
const LOOKUP_HARD_BOUNDARIES = new Set([
  WORD_JOINER, UTTERANCE_RESET, SEAMLESS_UTTERANCE_RESET,
])
const CONTEXT_HARD_BOUNDARIES = new Set([
  UTTERANCE_RESET, SEAMLESS_UTTERANCE_RESET,
])
const SOFT_BOUNDARIES = new Set([DIALOGUE_RESET, LONG_CLAUSE_RESET])

function contextWindow(chars, index) {
  const left = []
  for (let cursor = index - 1; cursor >= 0 && left.length < FALLBACK_CONTEXT_CHARS; cursor -= 1) {
    const char = chars[cursor]
    if (CONTEXT_HARD_BOUNDARIES.has(char)) break
    // U+200B is a lexicon barrier, not a semantic one: read through it but
    // never put it into the string handed to pinyin-pro.
    if (char === WORD_JOINER || SOFT_BOUNDARIES.has(char)) continue
    left.unshift(char)
  }
  const right = []
  for (let cursor = index + 1; cursor < chars.length && right.length < FALLBACK_CONTEXT_CHARS; cursor += 1) {
    const char = chars[cursor]
    if (CONTEXT_HARD_BOUNDARIES.has(char)) break
    if (char === WORD_JOINER || SOFT_BOUNDARIES.has(char)) continue
    right.push(char)
  }
  return { text: [...left, chars[index], ...right].join(''), target: left.length }
}

function logicalWordCandidates(chars, index, maxLength) {
  const candidates = []
  let cursor = index
  while (cursor < chars.length && candidates.length < maxLength) {
    const char = chars[cursor]
    if (LOOKUP_HARD_BOUNDARIES.has(char)) break
    if (SOFT_BOUNDARIES.has(char)) {
      cursor += 1
      continue
    }
    candidates.push({ char, end: cursor + 1 })
    cursor += 1
  }
  return candidates
}

// A2: every candidate reading the model can actually speak. pinyin-pro can
// return several readings for one Han character; try them all before giving
// up, then alias known model-gap phones, then a hand-verified rare-char table.
// Returning [] means "the character is Han but nothing speakable was found",
// which the caller may degrade at sentence level; null means "not applicable".
function fallbackHanTokens(chars, index, frontend, alternatives = null) {
  const char = chars[index]
  if (!HAN_CHAR.test(char)) return null
  const candidates = []
  const addReading = (reading) => {
    if (!reading || reading === char) return
    // Strict mode: a toneless token that exists but was never trained produces
    // a strange/silent syllable. If a hand-verified toned form exists, use it.
    const direct = safeReading(reading, frontend, true)
    if (direct) {
      for (const phone of direct) if (!candidates.includes(phone)) candidates.push(phone)
      return
    }
    // Reading came back toned but the model's token differs (e.g. shei2 -> shui2).
    const aliased = PHONE_ALIASES.get(String(reading).toLowerCase())
    if (aliased && frontend.tokens.has(aliased) && !candidates.includes(aliased)) {
      candidates.push(aliased)
    }
  }
  const rare = RARE_HAN_READINGS.get(char)
  if (rare) for (const phone of rare) {
    if (frontend.tokens.has(phone) && !candidates.includes(phone)) candidates.push(phone)
  }
  const toolkit = pinyinToolkit()
  if (toolkit) {
    const window = contextWindow(chars, index)
    try {
      const readings = toolkit.pinyin(window.text, {
        type: 'array',
        toneType: 'num',
        v: true,
        multiple: true,
      })
      const atTarget = readings && readings[window.target]
      if (Array.isArray(atTarget)) {
        for (const reading of atTarget) addReading(reading)
      } else {
        addReading(atTarget)
      }
    } catch {
      // Fall through to the rare-char candidates gathered above.
    }
  }
  if (!candidates.length) return null
  // One Han character must never emit several syllables. Extra readings are
  // reported as diagnostics but never spoken.
  if (alternatives) for (const phone of candidates.slice(1)) alternatives.push(phone)
  return [candidates[0]]
}

// The model lexicon stores one base reading per character, so a compound it
// does not know always falls back to that single reading (行 xing2 in 银行行长,
// 重 zhong4 in 重庆). pinyin-pro resolves these from the surrounding text, and
// a reading is only used when the model has a token for it. 地 stays out on
// purpose: the book overlay knows adverbial 地 better than pinyin-pro.
// Keep byte-identical to CONTEXT_POLYPHONES derived from
// src/core/tts/contextPolyphones.ts (地 is handled by nounDeReading()).
const CONTEXT_POLYPHONES = new Set(Array.from('了着得长重行乐处还发觉为好数调降盛一不咳应露单差转藏空相背种中会将难舍兴落几看塞度鲜当传分曲挑剥宁都参量作干薄间弹散解卷似'))

// Three-insurance adverbial 地: never a bare pinyin-pro override. Mirrored in
// scripts/lib/workerG2p.mjs; keep both copies byte-for-byte in policy.
const PLACE_NOUN_SUFFIXES = new Set([
  '营地', '发地', '基地', '场地', '驻地', '圣地', '盆地', '坡地', '湿地', '沙地',
  '草地', '雪地', '荒地', '空地', '土地', '山地', '高地', '耕地', '田地', '宅基地',
  '根据地', '目的地', '原地', '当地', '实地',
])
const DE_BLOCKING_PREFIXES = new Set(['的', '之', '这', '那', '哪', '某', '一', '半', '满', '遍'])
const DE_VERB_HEADS = new Set(Array.from(
  '说问叫喊笑哭叹走跑跳冲看望盯摇点站坐躺跪扑挥拍抓拉推抱指转抬低皱睁闭骂吼道答回向往把从交',
))
const NAME_SURNAMES = new Set(['盖', '朴', '繁', '洗', '任', '华', '纪', '宁', '曾'])
const BLOCKED_AFTER_LAO = new Set(['化', '旧', '练', '实', '年', '婆', '公', '妈'])

function isBlockedNameEntityWord(word, chars, end) {
  const body = Array.from(word)
  return body.length === 2 && body[1] === '老'
    && NAME_SURNAMES.has(body[0])
    && BLOCKED_AFTER_LAO.has(chars[end] ?? '')
}

// B1: a standalone 地 defaults to the particle reading `de` from the lexicon,
// and the old adverbialDeReading branch below was dead (pinyin-pro returns di4
// for every 地 in this Worker, so its `contextReading !== 'de'` guard never
// fired). Only flip to the noun reading in HIGH-PRECISION contexts where 地 is
// unambiguously a noun; everything else keeps `de` so adverbial 地 is safe.
const DE_NOUN_FOLLOWERS = new Set(Array.from('上下里面方中边带界势形点步'))
const DE_NOUN_PREFIXES = new Set(Array.from('之扫种落占荒天田整工山本空驻基阵盆'))
const DE_ANCIENT_STATES = new Set(Array.from('鲁晋秦卫赵'))

// B1 fix: an adverbial stem before 地 (悄悄/慢慢/勇敢地/坚定地/温柔地 …) means
// 地 is a particle even when the next char is a noun-follower like 上/下/面.
// Mirrors DE_COMMON_STEMS + DE_SINGLE_CHAR_STEMS in bookLexicon.ts; keep in sync.
const DE_ADVERBIAL_STEMS = new Set([
  // single-character adverbial stems (猛/忽/倏/霍/蓦/突/怎/恁 …).
  ...Array.from('猛啪忽倏霍蓦突怎恁'),
  // 2-char adverbs and adjectives.
  '剧烈', '拼命', '小心', '平静', '详细', '耐心', '本能', '艰难', '吃力', '认真',
  '突兀', '缓慢', '清脆', '痛苦', '呆滞', '局促', '迟钝', '狰狞', '默契', '整齐',
  '无力', '残破', '笨拙', '坚定', '犹豫', '兴奋', '疲惫', '温柔', '愤怒', '惊讶',
  '疑惑', '尴尬', '无奈', '轻松', '沉重', '迅速', '果断', '从容', '熟练', '仔细',
  '马虎', '随意', '刻意', '故意', '连忙', '赶忙', '立即', '马上', '立刻', '徐徐',
  '冉冉', '翩翩', '风霜', '悄悄', '慢慢', '勇敢', '优雅',
  // 3-char adjectives (ABB / AAB).
  '奇迹般', '孤零零', '硬邦邦', '颤巍巍', '扑簌簌', '慢吞吞', '湿漉漉', '黑压压',
  '亮晶晶', '绿油油', '红彤彤', '白茫茫', '金灿灿', '沉甸甸', '轻飘飘', '热腾腾',
  '冷冰冰', '急匆匆', '懒洋洋', '气冲冲', '兴冲冲', '笑眯眯', '醉醺醺', '毛茸茸',
  '雾蒙蒙', '水汪汪', '光秃秃', '脏兮兮', '香喷喷',
  // 4-char idioms.
  '小心翼翼', '生机勃勃', '气喘吁吁', '严丝合缝', '不厌其烦', '无精打采',
  '声嘶力竭', '紧锣密鼓', '欢天喜地', '乱七八糟', '不知所措', '毫不犹豫',
  '情不自禁', '不由自主', '专心致志', '聚精会神', '全神贯注', '漫不经心',
  '若无其事', '若有所思', '意味深长', '语重心长', '兴高采烈', '心平气和',
  '目不转睛', '屏息凝神', '蹑手蹑脚', '慢条斯理', '有条不紊', '从容不迫',
  '镇定自若', '手忙脚乱', '惊慌失措', '狼狈不堪', '筋疲力尽', '精疲力竭',
  '汗流浃背', '泪流满面', '热泪盈眶', '咬牙切齿', '勃然大怒', '暴跳如雷',
  '心满意足', '如释重负', '恍然大悟', '茅塞顿开', '目瞪口呆', '面面相觑',
  '异口同声', '不约而同', '煞有介事', '旁若无人', '目中无人', '自得其乐',
  '悠然自得', '怡然自得', '心安理得', '理直气壮', '义正词严', '苦口婆心',
  '循循善诱', '孜孜不倦', '锲而不舍', '持之以恒', '坚持不懈', '全心全意',
  '竭尽全力', '不遗余力', '费尽心机', '绞尽脑汁', '冥思苦想', '左思右想',
  '胡思乱想', '异想天开', '想入非非', '心不在焉', '三心二意', '一心一意',
  '半信半疑', '深信不疑', '毫无疑问', '不可否认', '不言而喻', '显而易见',
  '理所当然', '顺理成章', '水到渠成', '瓜熟蒂落', '一气呵成', '一鼓作气',
  '一蹴而就', '一劳永逸', '一举两得', '一箭双雕', '一石二鸟', '事半功倍',
  '事倍功半', '适得其反', '弄巧成拙', '画蛇添足', '多此一举', '锦上添花',
  '雪中送炭', '雨后春笋', '层出不穷', '络绎不绝', '川流不息', '人山人海',
  '门庭若市', '车水马龙', '鸦雀无声', '万籁俱寂', '寂静无声', '悄无声息',
  '轻手轻脚', '大步流星', '健步如飞', '风驰电掣', '电光石火', '瞬息万变',
  '变化多端', '五花八门', '各式各样', '各种各样', '形形色色', '林林总总',
])
// B1 fix: right-side two-char verbs / non-noun phrases that start with a
// noun-follower char but are NOT nouns — 面对/点头/上楼/方便 … — must not flip
// 地 to di4 (勇敢地面对, 坚定地点头, 悄悄地上楼 …).
const DE_NOUN_PHRASE_BLOCKLIST = new Set([
  '面对', '面向', '面露', '点头', '步入', '步出', '带来', '带着', '带领',
  '上楼', '上去', '上来', '下楼', '下去', '下来', '方便', '方向', '方式',
])

function isAdverbialStemBefore(chars, index) {
  // U+200B is a lexicon boundary inserted by the protection guard (e.g. the
  // curated `地点` row), not a semantic one. Skip it so "坚定\u200b地点头" still
  // sees 坚定 as the adverbial stem and keeps 地 as `de`.
  let end = index
  let one = ''
  while (end > 0) {
    one = chars[end - 1] ?? ''
    if (one === WORD_JOINER) { end -= 1; continue }
    break
  }
  if (!one) return false
  let cursor = end - 1
  let twoBefore = ''
  while (cursor > 0) {
    const ch = chars[cursor - 1] ?? ''
    if (ch === WORD_JOINER) { cursor -= 1; continue }
    twoBefore = ch
    break
  }
  const two = twoBefore + one
  // Reduplicated adverb (悄悄/慢慢/轻轻/渐渐地 …).
  if (one === twoBefore && one) return true
  // Curated single- and multi-character adverbial stems.
  if (DE_ADVERBIAL_STEMS.has(one) || DE_ADVERBIAL_STEMS.has(two)) return true
  return false
}

// U+200B only protects the lexicon match; the Han characters around it are
// still adjacent in the sentence. Skip it when looking for the noun/particle
// neighbours of 地 (the adverbial-stem helper already does the same).
function adjacentChar(chars, index, step) {
  let cursor = index + step
  while (cursor >= 0 && cursor < chars.length && chars[cursor] === WORD_JOINER) {
    cursor += step
  }
  return chars[cursor] ?? ''
}

function nounDeReading(chars, index, frontend) {
  if (chars[index] !== '地' || !frontend.tokens.has('di4')) return null
  const previous = adjacentChar(chars, index, -1)
  const next = adjacentChar(chars, index, 1)
  const nextTwo = next + adjacentChar(chars, index, 2)
  // 鲁地 / 晋地 / 秦地 … — ancient state names + 地: highest-precision noun.
  if (DE_ANCIENT_STATES.has(previous)) return ['di4']
  // 之地 / 种地 / 占地 … — high-precision noun prefix set.
  if (DE_NOUN_PREFIXES.has(previous)) return ['di4']
  // Enumeration: 天、地、人.
  if (previous === '、' || next === '、') return ['di4']
  // B1 fix: an adverbial stem before 地 makes it a particle, never di4 — even
  // when the next char is a noun-follower (慢慢地走 → de, 勇敢地面对 → de).
  if (isAdverbialStemBefore(chars, index)) return null
  // B1 fix: exclude right-side two-char verbs / non-noun phrases (面对/点头/
  // 上楼/方便 …) that begin with a noun-follower char.
  if (DE_NOUN_PHRASE_BLOCKLIST.has(nextTwo)) return null
  // 地上 / 地里 / 地面 … — high-precision single-char follower set.
  if (DE_NOUN_FOLLOWERS.has(next)) return ['di4']
  return null
}

// Retained for the audit mirror only; no longer called by the runtime (B1).
function adverbialDeReading(chars, index, frontend, readings, target) {
  if (chars[index] !== '地' || !frontend.tokens.has('de')) return null
  const contextReading = String(readings?.[target] ?? '').toLowerCase().replace(/0$/, '')
  if (contextReading !== 'de') return null
  const previous = chars[index - 1] ?? ''
  const previous2 = chars[index - 2] ?? ''
  if (DE_BLOCKING_PREFIXES.has(previous)) return null
  if (PLACE_NOUN_SUFFIXES.has(`${previous}地`) || PLACE_NOUN_SUFFIXES.has(`${previous2}${previous}地`)) return null
  const next = chars[index + 1] ?? ''
  const reduplicated = Boolean(previous && previous2 && previous === previous2)
  if (!reduplicated && !DE_VERB_HEADS.has(next)) return null
  return ['de']
}

function contextPolyphoneTokens(chars, index, frontend) {
  if (!CONTEXT_POLYPHONES.has(chars[index])) return null
  const toolkit = pinyinToolkit()
  if (!toolkit) return null
  const window = contextWindow(chars, index)
  let readings
  try {
    readings = toolkit.pinyin(window.text, {
      type: 'array',
      toneType: 'num',
      v: true,
    })
  } catch {
    return null
  }
  // B3 point 4: contextual rewrites must not emit a toneless phone the model
  // never trained (e.g. 不 → bu), even though that token exists in tokens.txt.
  return safeReading(readings && readings[window.target], frontend, true)
}

/**
 * Longest-match only. U+200B/U+2060/U+2061 force a fresh lookup; U+2062/U+2063
 * are transparent to lookup but keep their acoustic pause. Punctuation is
 * mapped or dropped. Any uncovered Han, letter, number or mark makes the whole result
 * unsupported so synthesize() can retry the complete request as native text,
 * unless a Han character gets a whitelisted pinyin-pro reading.
 * Coverage-only scans ignore native-managed non-Han text and punctuation.
 */
function matchaTextToTokens(text, frontend, options = {}) {
  const coverageOnly = options.coverageOnly === true
  // A2: degrade at sentence level instead of aborting the whole offline
  // session. The caller passes onDegrade to collect diagnostics (word/char,
  // reason) for FlightRecorder and the reader toast. Strict mode (no option)
  // keeps the old hard-fail behaviour for the parity/audit gates.
  const degrade = options.degrade === true
  const degraded = []
  const note = (kind, value) => {
    degraded.push({ kind, value })
    if (typeof options.onDegrade === 'function') options.onDegrade(kind, value)
  }
  const unsupported = (reason, index) => ({
    supported: false, tokens: [], reason, index, degraded,
  })
  if (!frontend || typeof text !== 'string') return unsupported('frontend-unavailable', 0)
  const chars = Array.from(text)
  const tokens = []

  const appendToken = (token, index) => {
    if (!frontend.tokens.has(token)) {
      return unsupported('missing-punctuation-token', index)
    }
    tokens.push(token)
    return tokens.length > MAX_TOKENS_PER_REQUEST
      ? unsupported('token-limit', index)
      : null
  }

  const appendRange = (start, end) => {
    let index = start
    while (index < end) {
      const char = chars[index]
      if (SOFT_BOUNDARIES.has(char)) {
        index += 1
        continue
      }
      const punctuation = MATCHA_PUNCTUATION[char]
      if (punctuation) {
        if (!coverageOnly) {
          if (SHORT_QUESTION_PUNCTUATION.test(char)
            && tokens[tokens.length - 1] !== '"') {
            // Quote marks and other OOV punctuation are skipped, so compare
            // only the spoken Han prefix of this synthesis segment.
            const spokenPrefix = chars.slice(start, index).join('')
              .replace(/[^\p{Script=Han}]/gu, '')
            if (SHORT_QUESTION_PHRASE.test(spokenPrefix)) {
              const failure = appendToken('"', index)
              if (failure) return failure
            }
          }
          for (const token of punctuation) {
            const failure = appendToken(token, index)
            if (failure) return failure
          }
        }
        index += 1
        continue
      }
      if (OOV_PUNCTUATION.test(char)) {
        index += 1
        continue
      }

      // A3: voice residual Arabic digits one by one instead of handing the
      // whole request to the native frontend. A run of digits is read as
      // individual digits (year/index/postcode), which is the safe default.
      if (/[0-9]/.test(char)) {
        let voiceFailure = null
        while (index < end && /[0-9]/.test(chars[index])) {
          const phone = DIGIT_PHONES[Number(chars[index])]
          if (!coverageOnly && phone) {
            voiceFailure = appendToken(phone, index)
            if (voiceFailure) break
          }
          index += 1
        }
        if (voiceFailure) return voiceFailure
        continue
      }

      const candidates = logicalWordCandidates(chars, index, frontend.maxWordLength)
      let word = ''
      let wordEnd = index
      let phones = null
      let invalidEntry = false
      for (let length = candidates.length; length >= 1; length -= 1) {
        const candidate = candidates.slice(0, length).map((item) => item.char).join('')
        const candidateEnd = candidates[length - 1].end
        if (isBlockedNameEntityWord(candidate, chars, candidateEnd)) continue
        // B1 fix: a lexicon word starting with 地 (地面/地点/地上/地带 …) can
        // steal the particle 地 in "勇敢地面对" / "坚定地点头" / "悄悄地上楼".
        // When an adverbial stem precedes, force the single-char 地 match so it
        // reads `de` and the following chars re-match (面对/点头/上楼 …).
        if (length > 1 && candidate[0] === '地' && isAdverbialStemBefore(chars, index)) {
          continue
        }
        const reading = frontend.entries.get(candidate)
        if (reading === undefined) continue
        if (reading === null) {
          // A2: in degrade mode an invalid row is as if it were never written
          // to the lexicon — diagnose it and try a shorter match (谁的 →
          // 谁 shui2 + 的 de). Strict/audit mode keeps the old hard failure.
          note('invalid-lexicon-row', candidate)
          invalidEntry = true
          if (degrade) continue
          phones = null
          break
        }
        word = candidate
        wordEnd = candidateEnd
        phones = reading
        break
      }
      let matchedLength = wordEnd - index
      if (!phones) {
        if (invalidEntry && !degrade && !coverageOnly) {
          return unsupported('invalid-lexicon-entry', index)
        }
        if (coverageOnly && !HAN_CHAR.test(char)) {
          index += 1
          continue
        }
        const alternatives = []
        const fallback = fallbackHanTokens(chars, index, frontend, alternatives)
        for (const phone of alternatives) note('fallback-alternative', phone)
        if (!fallback) {
          if (degrade && HAN_CHAR.test(char)) {
            // A2 sentence-level degradation: drop just this one character and
            // keep the rest of the sentence speaking, with an explicit notice.
            note('uncovered-char', char)
            index += 1
            continue
          }
          return UNSUPPORTED_TEXT.test(char)
            ? unsupported('uncovered-text', index)
            : unsupported('unsupported-character', index)
        }
        matchedLength = 1
        phones = fallback
      } else if (Array.from(word).length === 1 && !coverageOnly && char === '地') {
        // B1: default stays `de` (particle); only high-precision noun contexts
        // flip to `di4`. The old adverbialDeReading branch was unreachable.
        const noun = nounDeReading(chars, index, frontend)
        if (noun) phones = noun
      } else if (Array.from(word).length === 1 && !coverageOnly) {
        // A single-character lexicon hit is only the base reading of a
        // polyphone; let the surrounding word decide when pinyin-pro knows it.
        const contextual = contextPolyphoneTokens(chars, index, frontend)
        if (contextual) phones = contextual
      }
      // A leading ID-7 silence boundary is redundant at the very start of the
      // request (the utterance already opens fresh) and the model then compresses
      // the first syllable: in 占便宜没够。 the 占 falls to 127.7ms with the
      // boundary and recovers to 220.6ms without it (real WASM,
      // scripts/scratch/probe-zhan-90ms.mjs). Everywhere else the boundary still
      // earns its keep — dropping it mid-sentence made pian2 swell to 406ms and
      // merge with its neighbour (polyphones.v1.txt, 第五轮复听).
      //
      // Only the REQUEST start is exempt, not every synthesis unit: a U+2060 /
      // U+2061 reset deliberately opens a fresh unit in front of the words whose
      // omission was confirmed, and those words need their leading boundary.
      // The caller marks the first unit.
      //
      // "Request start" means no spoken token has been emitted yet in this
      // synthesis input — not local index 0. A leading Chinese quote “ or a
      // U+200B protection barrier puts the word at index 1+ while the request
      // still opens fresh, and those cases must be exempt too (otherwise
      // “占便宜没够。” keeps the boundary and crushes 占 again).
      //
      // The exemption is word-scoped: only the words whose request-start
      // boundary is proven harmful are listed. 经历 is deliberately absent —
      // without its leading boundary the second syllable is swallowed
      // (163/70ms, normal/swallowed); with it the case measures 198/105ms
      // (normal/normal, npm run audit:omission). The list lives in
      // scripts/lib/reading.mjs for the audit mirrors.
      if (options.atRequestStart !== false && tokens.length === 0
        && REQUEST_START_BOUNDARY_EXEMPT.has(word)
        && Array.isArray(phones) && phones[0] === '"') {
        phones = phones.slice(1)
      }
      if (!coverageOnly) {
        for (const phone of phones) {
          const failure = appendToken(phone, index)
          if (failure) return failure
        }
      }
      index += matchedLength
    }
    return null
  }

  let rangeStart = 0
  for (let index = 0; index < chars.length; index += 1) {
    if (!LOOKUP_HARD_BOUNDARIES.has(chars[index])) continue
    const failure = appendRange(rangeStart, index)
    if (failure) return failure
    rangeStart = index + 1
  }
  const failure = appendRange(rangeStart, chars.length)
  if (failure) return failure
  const withDegraded = (result) => degraded.length > 0
    ? { ...result, degraded }
    : result
  if (coverageOnly) return withDegraded({ supported: true, tokens: [] })
  return tokens.length > 0 || options.allowEmpty === true
    ? withDegraded({ supported: true, tokens })
    : unsupported('empty', 0)
}

function validateMatchaTokens(value, frontend) {
  if (!frontend || !Array.isArray(value) || value.length === 0) {
    throw new Error('tokens 必须是非空数组。')
  }
  if (value.length > MAX_TOKENS_PER_REQUEST) {
    throw new Error(`tokens 数量不能超过 ${MAX_TOKENS_PER_REQUEST}。`)
  }
  for (const token of value) {
    if (typeof token !== 'string' || !frontend.tokens.has(token)) {
      throw new Error('tokens 包含非法或未知的 token。')
    }
  }
  return value.slice()
}

const WORD_PATTERN = /[A-Za-z]+(?:['’][A-Za-z]+)*/g

// Keep in sync with LETTER_NAMES in src/core/text/englishText.ts.
const LETTER_NAMES = {
  A: 'eh',
  B: 'bee',
  C: 'see',
  D: 'dee',
  E: 'ee',
  F: 'ef',
  G: 'gee',
  H: 'aitch',
  I: 'eye',
  J: 'jay',
  K: 'kay',
  L: 'el',
  M: 'em',
  N: 'en',
  O: 'oh',
  P: 'pee',
  Q: 'cue',
  R: 'ar',
  S: 'ess',
  T: 'tee',
  U: 'you',
  V: 'vee',
  W: 'double you',
  X: 'ex',
  Y: 'why',
  Z: 'zee',
}

/**
 * Piper VITS drops out-of-vocabulary tokens silently, so proper nouns vanish
 * from the audio. Spelling unknown words with their letter names keeps them
 * audible: "Hermione" becomes "aitch ee ar em eye oh en ee".
 */
function spellOovWords(text, words) {
  if (!words || words.size === 0) return text
  return text.replace(WORD_PATTERN, (match) => {
    const lower = match.toLowerCase().replace(/’/g, "'")
    if (words.has(lower)) return match

    if (lower.includes("'")) {
      const base = lower.replace(/'[a-z]+$/, '')
      if (base && words.has(base)) return match
      const withoutApostrophe = lower.replace(/'/g, '')
      if (words.has(withoutApostrophe)) return match
    }

    if (lower.includes('-')) {
      const parts = lower.split('-')
      if (parts.every((part) => !part || words.has(part))) return match
      return parts
        .map((part) => {
          if (!part || words.has(part)) return part
          return spellLetters(part)
        })
        .join(' ')
    }

    return spellLetters(lower)
  })
}

function spellLetters(word) {
  const letters = word.toUpperCase().match(/[A-Z]/g)
  if (!letters || letters.length === 0) return word
  return letters.map((letter) => LETTER_NAMES[letter] || letter).join(' ')
}

/**
 * E1: hot-swap the pronunciation overlay without rebuilding the WASM runtime.
 * Re-patches the cached base lexicon into MEMFS and rebuilds the JS frontend,
 * which is what the application G2P path (96–99.6% of sentences) uses. The
 * native instance's in-memory lexicon is NOT reloaded — see `nativeStale` — so
 * the driver records a bounded stale window and can force a full rebuild at a
 * chapter boundary. The old overlay fingerprint stays in the init signature as
 * the fall-back: a later normal init still picks up the latest readings.
 */
async function updateOverlay(data) {
  const lang = normalizeLang(data.lang)
  const slot = slots[lang]
  const reply = { type: 'overlay-updated', lang, epoch: data.epoch, ok: false }
  if (!slot.ready || slot.modelType !== 'matcha' || !slot.initData) {
    post(reply)
    return
  }
  const overlay = typeof data.lexiconOverlay === 'string' ? data.lexiconOverlay : ''
  try {
    const fs = runtime?.FS
    const lexiconName = slot.initData.model?.config?.lexicon
    if (fs && typeof lexiconName === 'string' && slot.baseLexiconText) {
      const patched = patchLexicon(
        new TextEncoder().encode(slot.baseLexiconText), overlay,
      )
      fs.writeFile(`${slot.dir}/${lexiconName}`, patched)
      const rebuilt = buildMatchaFrontend(fs, slot.initData, slot.dir)
      if (rebuilt) slot.frontend = rebuilt
      reply.ok = Boolean(rebuilt)
    }
    slot.initData.lexiconOverlay = overlay
    // Native FST already read the old lexicon into memory; flag the window.
    slot.nativeStale = true
    reply.nativeStale = true
  } catch {
    reply.ok = false
  }
  post(reply)
}

async function synthesize(data) {
  if (cancelledJobs.delete(data.jobId)) return

  const lang = normalizeLang(data.lang)
  const slot = slots[lang]

  if (!slot.ready || !slot.tts) {
    post({
      type: 'error',
      lang,
      epoch: data.epoch,
      jobId: data.jobId,
      code: 'not-ready',
      message:
        lang === 'en' ? '英文离线音色尚未准备好。' : '离线音色尚未准备好。',
    })
    return
  }

  try {
    const startedAt = performance.now()
    const sid = normalizeSpeaker(
      typeof data.speakerId === 'number' ? data.speakerId : slot.speakerId,
      slot.numSpeakers,
    )
    const config = {
      sid,
      speed: data.speed || 1,
      silenceScale:
        typeof data.silenceScale === 'number'
          ? Math.min(1.5, Math.max(0.5, data.silenceScale))
          : 1,
    }
    if (slot.modelType === 'matcha') {
      // 2026-11-09 听音反馈：min_words_in_sentence=5 会把「他向朱元璋建议，」
      // 这类短分句切成独立 utterance，声学模型在独立句首碎裂出一个多余音节，
      // 听成「应应立即 / 原原已」，「应天」「上天」也像被拆开。提高到 12 后
      // 短分句并回同一句（真实 WASM 日志 2 sentences → 1，该句浊音岛 6 → 3），
      // 逗号 token 仍在，停顿不会消失。max_words_in_sentence 保持 1000：应用
      // 已按句组切好文本，不让引擎再按 20 词二次切开。
      config.extra = { max_words_in_sentence: 1000, min_words_in_sentence: 12 }
    }

    let text =
      lang === 'en'
        ? spellOovWords(data.text, slot.oovWords)
        : data.text

    // Chinese Matcha defaults to the application's complete token frontend.
    // Explicit native mode is retained for controlled A/B; unsupported numbers
    // or Latin fall back as one whole request, never as a partial token stream.
    const canUseMatchaFrontend = lang === 'zh' && slot.modelType === 'matcha'
    const requestedFrontend = data.frontendVersion
    let frontend = 'native'
    let tokenCount = null
    let directTokens = null
    let parts = null
    let resetSegments = null

    // A2: coverage preflight no longer aborts the session on a single bad row
    // or unknown character. It runs in degrade mode: invalid rows fall back to
    // shorter matches and genuinely unknown Han are skipped, both recorded in
    // `coverage.degraded`. Only structural failures (no frontend, token limit)
    // remain fatal. Diagnostics reach FlightRecorder via the result message.
    let preflightDegraded = []
    if (data.tokens === undefined && canUseMatchaFrontend && slot.frontend) {
      const coverage = matchaTextToTokens(text, slot.frontend, {
        coverageOnly: true,
        degrade: true,
      })
      preflightDegraded = coverage.degraded ?? []
      if (!coverage.supported) {
        const char = Array.from(text)[coverage.index] ?? ''
        post({
          type: 'error',
          lang,
          epoch: data.epoch,
          jobId: data.jobId,
          code: coverage.reason,
          message: `离线朗读无法处理“${char}”，已保留本句其余内容。`,
        })
        return
      }
    }

    if (data.tokens !== undefined) {
      if (!canUseMatchaFrontend) {
        post({
          type: 'error',
          lang,
          epoch: data.epoch,
          jobId: data.jobId,
          code: 'invalid-tokens',
          message: 'tokens 直输仅支持中文 Matcha 音色。',
        })
        return
      }
      try {
        directTokens = validateMatchaTokens(data.tokens, slot.frontend)
        frontend = 'tokens-direct'
        tokenCount = directTokens.length
      } catch (error) {
        post({
          type: 'error',
          lang,
          epoch: data.epoch,
          jobId: data.jobId,
          code: 'invalid-tokens',
          message: error instanceof Error ? error.message : 'tokens 格式不正确。',
        })
        return
      }
    } else if (canUseMatchaFrontend && requestedFrontend === MATCHA_NATIVE_FRONTEND) {
      frontend = MATCHA_NATIVE_FRONTEND
    } else if (
      canUseMatchaFrontend &&
      (requestedFrontend === undefined || requestedFrontend === MATCHA_FRONTEND_VERSION)
    ) {
      frontend = 'native-fallback'
      if (slot.frontend) {
        resetSegments = utteranceSegments(text, true)
        const inputs = resetSegments ? resetSegments.map((segment) => segment.text) : [text]
        // Convert every part before generating any audio. In A2 degrade mode a
        // bad row or unknown character no longer invalidates the whole request:
        // it is skipped and reported, so the rest of the sentence still speaks.
        // Empty token parts stay explicit so punctuation-only resets retain
        // the 120ms gap.
        const converted = inputs.map((input, partIndex) => matchaTextToTokens(input, slot.frontend, {
          allowEmpty: Boolean(resetSegments),
          degrade: true,
          atRequestStart: partIndex === 0,
        }))
        // Prefer diagnostics from the conversion actually synthesised over the
        // identical preflight scan, so FlightRecorder reflects what was spoken.
        preflightDegraded = converted.flatMap((part) => part.degraded ?? [])
        const count = converted.reduce(
          (sum, part) => sum + (part.supported ? part.tokens.length : 0),
          0,
        )
        if (
          converted.every((part) => part.supported) &&
          count > 0 && count <= MAX_TOKENS_PER_REQUEST
        ) {
          directTokens = converted[0].tokens
          parts = resetSegments ? converted : null
          frontend = MATCHA_FRONTEND_VERSION
          tokenCount = count
        }
      }
    } else if (canUseMatchaFrontend && requestedFrontend !== undefined) {
      frontend = 'native-fallback'
    }

    if (!directTokens) {
      resetSegments = utteranceSegments(text, lang === 'zh' && slot.modelType === 'matcha')
      parts = resetSegments ? resetSegments.map((segment) => segment.text) : null
      if (!parts) text = text.replaceAll(UTTERANCE_RESET, '').replaceAll(DIALOGUE_RESET, '')
        .replaceAll(LONG_CLAUSE_RESET, '').replaceAll(SEAMLESS_UTTERANCE_RESET, '')
    }

    const generate = (input, tokens) => {
      if (tokens) {
        if (tokens.length === 0) {
          return { samples: new Float32Array(0), sampleRate: slot.sampleRate }
        }
        if (typeof slot.tts.generateWithConfig !== 'function') {
          throw new Error('当前离线音色运行时不支持 tokens 直输。')
        }
        return slot.tts.generateWithConfig('', { ...config, tokens: [tokens] })
      }
      return typeof slot.tts.generateWithConfig === 'function'
        ? slot.tts.generateWithConfig(input, config)
        : slot.tts.generate({ text: input, sid, speed: config.speed })
    }

    // generate() drops silenceScale/extra, so use the full generation config.
    // Without this every comma/period pause is squeezed to 20% of its length.
    const rendered = parts
      ? parts.map((part) => generate(part.tokens ? '' : part, part.tokens))
      : null
    const result = rendered
      ? joinSegmentedAudio(
        rendered,
        rendered[0].sampleRate || slot.sampleRate,
        resetSegments,
        data.dialogueGapMs,
        data.pauseScale,
        config.speed,
      )
      : generate(directTokens ? '' : text, directTokens || undefined)
    if (!result || !result.samples || result.samples.length === 0) {
      throw new Error('The model returned an empty audio buffer.')
    }

    const volume =
      lang === 'en' && typeof data.volume === 'number'
        ? Math.min(1.3, Math.max(0.3, data.volume))
        : 1
    const samples = enhancePcm(
      result.samples,
      result.sampleRate || slot.sampleRate,
      volume,
    )
    const buffer = samples.buffer
    post(
      {
        type: 'result',
        lang,
        epoch: data.epoch,
        jobId: data.jobId,
        samples: buffer,
        sampleRate: result.sampleRate || slot.sampleRate,
        synthMs: Math.round(performance.now() - startedAt),
        frontend,
        tokenCount,
        // D2: number of independently synthesised parts for this request.
        parts: rendered ? rendered.length : 1,
        ...(preflightDegraded.length > 0 ? { degraded: preflightDegraded } : {}),
      },
      [buffer],
    )
  } catch (error) {
    post({
      type: 'error',
      lang,
      epoch: data.epoch,
      jobId: data.jobId,
      code: 'synth-failed',
      message: error instanceof Error ? error.message : '语音合成失败。',
      detail: lastRuntimeError,
    })
  }
}

const TRIM_THRESHOLD = 0.0004 // about -68 dBFS; below any audible speech or decay
const TARGET_RMS = 0.115 // about -18.8 dBFS, even loudness across sentences
const MAX_GAIN = 2.5
const LIMIT_KNEE = 0.72
const LIMIT_CEILING = 0.891 // -1 dBFS
const EDGE_PAD_HEAD_MS = 40
const EDGE_PAD_TAIL_MS = 50
const DECAY_KEEP_MS = 50 // natural fade after the last speech window
const EDGE_FADE_MS = 6
const SPEECH_WINDOW_MS = 5
// Real samples kept before the detected onset. Weak onsets (p/t/k/zh/ch/sh/f/x/s)
// sit well below the vowel peak; cutting straight at the first loud window ate
// the consonant (便宜。 便 150.9ms raw -> 5ms after trim). A 30ms pre-roll is
// added inside the 40ms digital-zero head pad, never instead of it.
const HEAD_PREROLL_MS = 30
// How far a contiguous low-level consonant attack may extend the head anchor
// backwards. Bounded and anchored on the stable 2%-of-peak detection so an
// isolated noise window at the start of the file can never become the onset.
const HEAD_ATTACK_MS = 60

// Peak normalisation made a sentence as loud as its loudest syllable, so quiet
// passages jumped in volume and stressed syllables got squashed. Match loudness
// by RMS instead, then round off the peaks with a soft limiter.
function enhancePcm(input, rate, volume = 1) {
  const frame = Math.max(1, Math.round((rate * SPEECH_WINDOW_MS) / 1000))
  const windows = Math.floor(input.length / frame)
  let first = -1
  let last = -1
  if (windows > 0) {
    const rms = new Float32Array(windows)
    let peak = 0
    for (let index = 0; index < windows; index += 1) {
      const offset = index * frame
      let sum = 0
      for (let i = 0; i < frame; i += 1) sum += input[offset + i] ** 2
      // Window RMS, not peak: a single reverb spike in a quiet tail must not
      // count as speech, and two neighbouring windows must agree.
      const value = Math.sqrt(sum / frame)
      rms[index] = value
      if (value > peak) peak = value
    }
    // The model's noise floor sits near 0.0004, and its waveform is stochastic,
    // so an absolute-only floor makes the trim end jitter by hundreds of ms.
    // The low absolute floor keeps quiet utterances; the record-relative part
    // keeps the boundary stable on loud ones.
    //
    // The anchor stays the proven 2%-of-peak floor (two adjacent 5ms windows),
    // which the waveform cannot push around. Once the vowel is anchored, the
    // head walks backwards through a contiguous low-level attack using the
    // conservative min(peak * 0.004, 0.0012) floor from trimForSeamlessJoin
    // (capped at HEAD_ATTACK_MS), so soft consonants are kept without letting
    // isolated noise at file start become the onset. The tail keeps the exact
    // same anchor floor and formula as before.
    const anchorFloor = Math.max(TRIM_THRESHOLD, peak * 0.02)
    const attackFloor = Math.max(TRIM_THRESHOLD, Math.min(peak * 0.004, 0.0012))
    const loud = new Uint8Array(windows)
    for (let index = 0; index < windows; index += 1) {
      loud[index] = rms[index] >= anchorFloor ? 1 : 0
    }
    // Two neighbouring loud windows mark speech: a single stray sample in a
    // pause must not extend the trim, and a quiet decay tail must not be cut.
    for (let index = 0; index + 1 < windows; index += 1) {
      if (!loud[index] || !loud[index + 1]) continue
      if (first < 0) first = index
      last = index
    }
    if (first >= 0) {
      const minOnset = Math.max(0, first - Math.floor(HEAD_ATTACK_MS / SPEECH_WINDOW_MS))
      while (first > minOnset && rms[first - 1] >= attackFloor) first -= 1
    }
  }

  let start = 0
  let end = input.length
  if (first >= 0) {
    // Keep real samples before the detected onset: the first two loud 5ms
    // windows only mark where the vowel is already strong, not where the
    // consonant began.
    start = Math.max(0, first * frame - Math.round(rate * HEAD_PREROLL_MS / 1000))
    end = Math.min(input.length, (last + 2) * frame + Math.round(rate * DECAY_KEEP_MS / 1000))
  }
  if (end - start < rate * 0.05) {
    start = 0
    end = input.length
  }

  // Pauses inside the sentence must not drag loudness down, otherwise a
  // comma-heavy line is boosted and then flattened by the limiter.
  let sumSquares = 0
  let active = 0
  for (let i = start; i < end; i += 1) {
    const value = input[i]
    if (Math.abs(value) < TRIM_THRESHOLD) continue
    sumSquares += value * value
    active += 1
  }

  const rms = active > 0 ? Math.sqrt(sumSquares / active) : 0
  const gain = rms > 1e-4 ? Math.min(MAX_GAIN, TARGET_RMS / rms) : 1

  const headPad = Math.round(rate * EDGE_PAD_HEAD_MS / 1000)
  const tailPad = Math.round(rate * EDGE_PAD_TAIL_MS / 1000)
  const speechLength = end - start
  const output = new Float32Array(headPad + speechLength + tailPad)
  const kneeRange = LIMIT_CEILING - LIMIT_KNEE

  for (let i = 0; i < speechLength; i += 1) {
    let value = input[start + i] * gain * volume
    const magnitude = Math.abs(value)
    if (magnitude > LIMIT_KNEE) {
      const limited =
        LIMIT_KNEE + kneeRange * Math.tanh((magnitude - LIMIT_KNEE) / kneeRange)
      value = value < 0 ? -limited : limited
    }
    output[headPad + i] = Math.max(-1, Math.min(1, value))
  }

  // The pads are true digital zero, so the edge fades stay entirely inside
  // them and never scale a speech sample.
  const fade = Math.min(Math.round(rate * EDGE_FADE_MS / 1000), headPad, tailPad)
  for (let i = 0; i < fade; i += 1) {
    const envelope = i / fade
    output[i] *= envelope
    output[output.length - 1 - i] *= envelope
  }

  return output
}

function postReady(slot, initMs, warmupMs) {
  post({
    type: 'ready',
    lang: slot.lang,
    sampleRate: slot.sampleRate,
    numSpeakers: slot.numSpeakers,
    initMs,
    warmupMs,
    heapBytes: runtime?.HEAPF32 ? runtime.HEAPF32.byteLength : 0,
    releasedModelBytes: slot.releasedModelBytes,
    speakerId: slot.speakerId,
  })
}

function cleanupSlot(slot) {
  if (slot.tts) {
    try {
      slot.tts.free()
    } catch {
      // The runtime may already be partially torn down.
    }
    slot.tts = null
  }
  slot.ready = false
  slot.numSpeakers = 0
  slot.modelType = ''
  slot.releasedModelBytes = 0
  slot.oovWords = null
  slot.frontend = null
  slot.nativeStale = false
  slot.baseLexiconText = ''
  slot.initData = null
}

function unlinkSlotFiles(fs, slot, keep) {
  for (const name of slot.files) {
    if (keep && !keep(name)) continue
    try {
      fs.unlink(`${slot.dir}/${name}`)
    } catch {
      // Already removed by a previous release or dispose.
    }
  }
}

function memfsStats(fs, dir) {
  if (!fs || typeof fs.readdir !== 'function') return { files: 0, bytes: 0 }
  let files = 0
  let bytes = 0
  try {
    for (const name of fs.readdir(dir)) {
      if (name === '.' || name === '..') continue
      const stat = fs.stat(`${dir}/${name}`)
      files += 1
      bytes += Number(stat?.size) || 0
    }
  } catch {
    // A missing directory means the model has not been written yet.
  }
  return { files, bytes }
}

/** Drops the ONNX weights once their sessions hold the data in memory. */
function releaseModelFiles(fs, slot) {
  unlinkSlotFiles(fs, slot, (name) => /\.onnx$/i.test(name))
}

function disposeSlot(slot) {
  const fs = runtime?.FS
  cleanupSlot(slot)
  if (fs) unlinkSlotFiles(fs, slot)
  slot.files = []
}

function dispose() {
  for (const lang of LANGS) cleanupSlot(slots[lang])
  post({ type: 'disposed' })
  self.close()
}
