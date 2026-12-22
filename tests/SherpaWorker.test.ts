// @vitest-environment node
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createContext, runInContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'

const source = readFileSync(new URL('../public/workers/sherpa-tts.worker.js', import.meta.url), 'utf8')
// enhancePcm always pads the result: 40ms of digital zero before the first
// speech window and 50ms after the last one, at the mock's 22050Hz.
const PCM_HEAD_PAD = Math.round(22050 * 0.04)
const PCM_TAIL_PAD = Math.round(22050 * 0.05)
const encoder = new TextEncoder()
const BASE_LEXICON = `# Static longest-match fixture
你 ni3
好 hao3
你好 ni3 hao3
学 xue2
学会计 xue2 hui4 ji4
会 hui4
会计 kuai4 ji4
重 zhong4
重庆 zhong4 qing4
银 yin2
行 xing2
银行 yin2 hang2
世 shi4
界 jie4
谢天 xie4 tian1
谢地 xie4 di4
`
const OVERLAY = '重庆 chong2 qing4\n会计 kuai4 ji4\n'
const PATCHED_LEXICON = `${BASE_LEXICON}${OVERLAY}`
const TOKEN_SYMBOLS = [
  'ni3', 'hao3', 'xue2', 'hui4', 'ji4', 'kuai4', 'zhong4', 'chong2', 'qing4',
  'yin2', 'xing2', 'hang2', 'shi4', 'jie4', 'xie4', 'tian1', 'di4', 'da2', 'le',
  ',', '.', '!', '?', '"',
  // A3: digit-by-digit readings exist in the real tokens.txt.
  'ling2', 'yi1', 'er4', 'san1', 'si4', 'wu3', 'liu4', 'qi1', 'ba1', 'jiu3',
]
const TOKENS_TEXT = TOKEN_SYMBOLS.map((symbol, id) => `${symbol} ${id}`).join('\n')
const MODEL_PARTS = [
  { name: 'acoustic.onnx.part1', bytes: new Uint8Array([11]) },
  { name: 'acoustic.onnx.part2', bytes: new Uint8Array([12, 13]) },
]
const VITS_CONFIG = {
  model: 'acoustic.onnx',
  lexicon: 'lexicon.txt',
  tokens: 'tokens.txt',
  noiseScale: 0.667,
  noiseScaleW: 0.8,
  lengthScale: 1,
}

type Packet = Record<string, unknown> & { type: string }
interface CachedFile {
  name: string
  url: string
  bytes: number
  sha256: string
  parts?: CachedFile[]
}
interface GenerationConfig {
  sid: number
  speed: number
  silenceScale: number
  extra: { max_words_in_sentence: number; min_words_in_sentence: number }
  tokens?: string[][]
}
interface FrontendResult {
  supported: boolean
  tokens: string[]
  reason?: string
  index?: number
  degraded?: Array<{ kind: string; value: string }>
}

function runtime(options: {
  lang?: 'zh' | 'en'
  modelType?: string
  lexicon?: string
  overlay?: string
  config?: Record<string, string | number>
  ruleFsts?: string[]
  parts?: Record<string, Array<{ name: string; bytes: Uint8Array }>>
} = {}) {
  const messages: Packet[] = []
  const files = new Map<string, Uint8Array>()
  const logicalAssets = new Map<string, Uint8Array>([
    ['lexicon.txt', encoder.encode(options.lexicon ?? BASE_LEXICON)],
    ['tokens.txt', encoder.encode(TOKENS_TEXT)],
    ['acoustic.onnx', new Uint8Array([11, 12, 13])],
    ['vocoder.onnx', new Uint8Array([21, 22, 23])],
  ])
  const assets = new Map(logicalAssets)
  for (const segments of Object.values(options.parts ?? {})) {
    for (const segment of segments) assets.set(segment.name, segment.bytes)
  }
  const audio = () => ({ samples: new Float32Array([0.2, 0.1]), sampleRate: 22050 })
  const generateWithConfig = vi.fn((_input: string, _config: GenerationConfig) => audio())
  const generate = vi.fn((_options: { text: string }) => audio())
  const instance = {
    handle: 1,
    sampleRate: 22050,
    numSpeakers: 1,
    generate,
    generateWithConfig,
    free: vi.fn(),
  }
  const createOfflineTts = vi.fn((
    _module: unknown,
    _config: { offlineTtsModelConfig: Record<string, Record<string, string | number>> },
  ) => instance)
  const module = { FS: null as unknown, HEAPF32: new Float32Array(1024) }
  const fs = {
    mkdir: vi.fn(),
    writeFile: vi.fn((path: string, content: Uint8Array | ArrayBuffer) => {
      files.set(path, content instanceof Uint8Array ? content.slice() : new Uint8Array(content))
    }),
    readFile: vi.fn((path: string) => {
      const content = files.get(path)
      if (!content) throw new Error(`Missing MEMFS file: ${path}`)
      return content
    }),
    analyzePath: vi.fn((path: string) => ({ exists: files.has(path) })),
    unlink: vi.fn((path: string) => {
      if (!files.delete(path)) throw new Error(`Missing MEMFS file: ${path}`)
    }),
  }
  module.FS = fs
  const self = {
    postMessage: (message: Packet) => messages.push(message),
    onmessage: (_event: { data: Packet }) => {},
    pinyinPro: undefined as { pinyin: (text: string) => string[] } | undefined,
    Module: vi.fn(async () => module),
    createOfflineTts,
    crypto: {
      getRandomValues: (view: Uint8Array) => view,
      subtle: {
        digest: async (_algorithm: string, buffer: ArrayBuffer) => {
          const digest = createHash('sha256').update(new Uint8Array(buffer)).digest()
          return digest.buffer.slice(digest.byteOffset, digest.byteOffset + digest.byteLength) as ArrayBuffer
        },
      },
    },
  }
  const context = createContext({
    self,
    importScripts: vi.fn(),
    URL,
    Error,
    TextDecoder,
    TextEncoder,
    Uint8Array,
    Float32Array,
    ArrayBuffer,
    performance: { now: () => 0 },
    caches: {
      open: async () => ({
        match: async (url: string) => {
          const name = new URL(url).pathname.split('/').at(-1)!
          const bytes = assets.get(name)
          if (!bytes) return undefined
          return { arrayBuffer: async () => bytes.slice().buffer as ArrayBuffer }
        },
      }),
    },
  })
  runInContext(source, context)

  const lang = options.lang ?? 'zh'
  const modelType = options.modelType ?? 'matcha'
  const init: Packet = {
    type: 'init',
    lang,
    speakerId: 0,
    cacheName: 'matcha-test-cache',
    lexiconOverlay: options.overlay ?? OVERLAY,
    sampleRate: 22050,
    model: {
      type: modelType,
      warmupText: '你好。',
      config: options.config ?? {
        acousticModel: 'acoustic.onnx',
        vocoder: 'vocoder.onnx',
        lexicon: 'lexicon.txt',
        tokens: 'tokens.txt',
      },
      ruleFsts: options.ruleFsts ?? [],
    },
    files: [...logicalAssets].map(([name, bytes]) => ({
      name,
      url: `https://example.test/models/${name}`,
      bytes: bytes.byteLength,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      ...(options.parts?.[name]
        ? {
            parts: options.parts[name].map((part) => ({
              name: part.name,
              url: `https://example.test/models/${part.name}`,
              bytes: part.bytes.byteLength,
              sha256: createHash('sha256').update(part.bytes).digest('hex'),
            })),
          }
        : {}),
    })),
  }
  return {
    messages,
    files,
    fs,
    instance,
    self,
    createOfflineTts: self.createOfflineTts,
    generate,
    generateWithConfig,
    init,
    send: (message: Packet) => self.onmessage({ data: message }),
    drain: () => runInContext('initChain', context) as Promise<void>,
  }
}

type Runtime = ReturnType<typeof runtime>

function cachedModel(worker: Runtime): CachedFile {
  const files = worker.init.files as CachedFile[]
  return files.find((file) => file.name === 'acoustic.onnx')!
}

function synth(jobId: string, text = '你好', extra: Record<string, unknown> = {}): Packet {
  return { type: 'synth', lang: 'zh', jobId, epoch: 7, text, speakerId: 0, ...extra }
}

async function ready(worker: Runtime): Promise<void> {
  worker.send(worker.init)
  await worker.drain()
  expect(worker.messages.at(-1)).toMatchObject({ type: 'ready' })
  // Init performs one native warmup. Every synthesis assertion starts clean.
  worker.generate.mockClear()
  worker.generateWithConfig.mockClear()
}

function result(worker: Runtime, jobId: string): Packet {
  const message = worker.messages.find((item) => item.type === 'result' && item.jobId === jobId)
  expect(message, `missing result for ${jobId}`).toBeDefined()
  return message!
}

// Pure frontend golden tests: no cache, MEMFS, runtime or synthesis mocks.
const pureContext = createContext({ self: {}, TextDecoder, TextEncoder })
runInContext(source, pureContext)
function frontendWith(text: string, lexicon: string, tokensText: string): FrontendResult {
  pureContext.input = text
  pureContext.lexicon = lexicon
  pureContext.tokens = tokensText
  return runInContext(
    'matchaTextToTokens(input, createMatchaFrontend(lexicon, tokens))',
    pureContext,
  ) as FrontendResult
}
function frontend(text: string): FrontendResult {
  return frontendWith(text, PATCHED_LEXICON, TOKENS_TEXT)
}
function coverage(text: string): FrontendResult {
  pureContext.input = text
  pureContext.lexicon = PATCHED_LEXICON
  pureContext.tokens = TOKENS_TEXT
  return runInContext(
    'matchaTextToTokens(input, createMatchaFrontend(lexicon, tokens), { coverageOnly: true })',
    pureContext,
  ) as FrontendResult
}

describe('Matcha application frontend golden tokens', () => {
  it('uses the longest lexicon match', () => {
    expect(frontend('学会计')).toEqual({ supported: true, tokens: ['xue2', 'hui4', 'ji4'] })
    expect(frontend('重庆银行')).toEqual({
      supported: true,
      tokens: ['chong2', 'qing4', 'yin2', 'hang2'],
    })
  })

  it('forces a fresh whole-word match after U+200B', () => {
    expect(frontend('学\u200b会计')).toEqual({
      supported: true,
      tokens: ['xue2', 'kuai4', 'ji4'],
    })
    expect(frontend('重庆\u200b银行')).toEqual({
      supported: true,
      tokens: ['chong2', 'qing4', 'yin2', 'hang2'],
    })
  })

  it('drops a leading ID-7 boundary only when no spoken token precedes the word', () => {
    const lexicon = [
      '占便宜 " zhan4 pian2 yi',
      '经历 " jing1 li4 "',
      '他 ta1', '很 hen3', '好 hao3', '没 mei2', '够 gou4',
    ].join('\n')
    const tokensText = [
      'zhan4', 'pian2', 'yi', 'jing1', 'li4', 'ta1', 'hen3', 'hao3',
      'mei2', 'gou4', ',', '.', '"',
    ].map((symbol, id) => `${symbol} ${id}`).join('\n')
    const spoken = ['zhan4', 'pian2', 'yi', 'mei2', 'gou4', '.']
    // 请求开头：前导 " 被剥掉（占 不再被压）。
    expect(frontendWith('占便宜没够。', lexicon, tokensText)).toEqual({
      supported: true, tokens: spoken,
    })
    // 句首中文引号是 OOV、不产生 token：仍算请求开头（旧 index === 0 判定在此失效）。
    expect(frontendWith('“占便宜没够。', lexicon, tokensText)).toEqual({
      supported: true, tokens: spoken,
    })
    // 句首 U+200B 保护屏障不产生 token：同样仍算请求开头。
    expect(frontendWith('\u200b占便宜没够。', lexicon, tokensText)).toEqual({
      supported: true, tokens: spoken,
    })
    // 句中已有语音 token 时保留前导 "（第五轮复听：句中丢边界会让 pian2 合并邻音）。
    expect(frontendWith('他占便宜没够。', lexicon, tokensText)).toEqual({
      supported: true, tokens: ['ta1', '"', ...spoken],
    })
    // 前面已有标点 token（停顿）时也不再算请求开头，边界保留。
    expect(frontendWith('，占便宜没够。', lexicon, tokensText)).toEqual({
      supported: true, tokens: [',', '"', ...spoken],
    })
    // U+2060/U+2061 重置后的新合成单元（atRequestStart=false）必须保留前导 "。
    pureContext.input = '占便宜没够。'
    pureContext.lexicon = lexicon
    pureContext.tokens = tokensText
    const resetPart = runInContext(
      'matchaTextToTokens(input, createMatchaFrontend(lexicon, tokens), { atRequestStart: false })',
      pureContext,
    ) as FrontendResult
    expect(resetPart).toEqual({ supported: true, tokens: ['"', ...spoken] })
    // 经历不在白名单里：句首同样保留前导 "（om-0004 实测去掉后第二音节被吞）。
    expect(frontendWith('经历很好。', lexicon, tokensText)).toEqual({
      supported: true, tokens: ['"', 'jing1', 'li4', '"', 'hen3', 'hao3', '.'],
    })
  })

  it('maps real frontend punctuation and expands each ellipsis to three periods', () => {
    expect(frontend('你好，、；：。！？…')).toEqual({
      supported: true,
      tokens: ['ni3', 'hao3', ',', ',', ',', '.', '!', '?', '.', '.', '.'],
    })
    expect(frontend('你好,;:.!?')).toEqual({
      supported: true,
      tokens: ['ni3', 'hao3', ',', ',', '.', '!', '?'],
    })
  })

  it('trims whitespace and drops OOV punctuation/quotes without dropping text', () => {
    expect(frontend(' \t—“你好”—《》「」‘’\n')).toEqual({
      supported: true,
      tokens: ['ni3', 'hao3'],
    })
  })

  it.each(['你好龘', '你好abc', '你好\u0301'])(
    'rejects uncovered Han/alphanumeric/mark text instead of swallowing it: %s',
    (text) => {
      expect(frontend(text)).toMatchObject({ supported: false, tokens: [] })
    },
  )

  it('voices Arabic digits instead of rejecting them (A3)', () => {
    expect(frontend('你好2')).toMatchObject({ supported: true, tokens: ['ni3', 'hao3', 'er4'] })
  })

  it('voices digit zero with the trained toned ling2 (A3 fix)', () => {
    // `ling` is toneless and untrained; only `ling2` is safe for this model.
    expect(frontend('你好0')).toMatchObject({ supported: true, tokens: ['ni3', 'hao3', 'ling2'] })
  })

  it('coverage scans reject unknown Han but leave native-managed numbers alone', () => {
    expect(coverage('你好2，v1.2.3。')).toEqual({ supported: true, tokens: [] })
    expect(coverage('你好\u2060龘')).toMatchObject({
      supported: false,
      reason: 'uncovered-text',
      index: 3,
    })
  })

  it('rejects empty/punctuation-only input', () => {
    expect(frontend(' \t—《》')).toMatchObject({ supported: false, reason: 'empty' })
  })

  it('does not invent a token from the empty-symbol id-0 row in tokens.txt', () => {
    const inventory = runInContext(
      'createMatchaFrontend("", "  0\\nni3 1\\n")',
      pureContext,
    ) as { tokens: Set<string> }
    expect(inventory.tokens.has('0')).toBe(false)
    expect(inventory.tokens.has('ni3')).toBe(true)
  })

  it('strict mode still rejects an invalid longest lexicon row', () => {
    expect(frontendWith(
      '你好',
      '你 ni3\n好 hao3\n你好 ni3 unknown-phone\n',
      'ni3 1\nhao3 2\n',
    )).toMatchObject({ supported: false, reason: 'invalid-lexicon-entry' })
  })

  it('degrade mode treats an invalid row as absent and falls back to shorter readings', () => {
    pureContext.input = '你好'
    pureContext.lexicon = '你 ni3\n好 hao3\n你好 ni3 unknown-phone\n'
    pureContext.tokens = 'ni3 1\nhao3 2\n'
    const result = runInContext(
      'matchaTextToTokens(input, createMatchaFrontend(lexicon, tokens), { degrade: true })',
      pureContext,
    ) as FrontendResult & { degraded: Array<{ kind: string; value: string }> }
    expect(result).toMatchObject({ supported: true, tokens: ['ni3', 'hao3'] })
    expect(result.degraded).toEqual([{ kind: 'invalid-lexicon-row', value: '你好' }])
  })

  it('degrade mode skips an uncovered Han and keeps the rest of the sentence', () => {
    pureContext.input = '你好龘，世界'
    pureContext.lexicon = PATCHED_LEXICON
    pureContext.tokens = TOKENS_TEXT
    const result = runInContext(
      'matchaTextToTokens(input, createMatchaFrontend(lexicon, tokens), { degrade: true })',
      pureContext,
    ) as FrontendResult & { degraded: Array<{ kind: string; value: string }> }
    expect(result.supported).toBe(true)
    expect(result.tokens).not.toContain('da2')
    expect(result.degraded).toEqual([{ kind: 'uncovered-char', value: '龘' }])
  })
})

describe('Sherpa worker split model files', () => {
  async function expectInitError(worker: Runtime, message: string): Promise<void> {
    worker.send(worker.init)
    await worker.drain()
    expect(worker.messages.at(-1)).toMatchObject({
      type: 'error',
      code: 'init-failed',
      message: expect.stringContaining(message),
    })
  }

  it('reassembles verified parts before writing the logical model file', async () => {
    const worker = runtime({
      modelType: 'vits',
      config: VITS_CONFIG,
      parts: { 'acoustic.onnx': MODEL_PARTS },
    })
    await ready(worker)
    const write = worker.fs.writeFile.mock.calls.find(([path]) => path === '/models/zh/acoustic.onnx')
    expect(write).toBeDefined()
    expect([...(write![1] as Uint8Array)]).toEqual([11, 12, 13])
  })

  it('rejects a missing model part', async () => {
    const worker = runtime({
      modelType: 'vits',
      config: VITS_CONFIG,
      parts: { 'acoustic.onnx': MODEL_PARTS },
    })
    cachedModel(worker).parts![1]!.url = 'https://example.test/models/missing.part2'
    await expectInitError(worker, 'acoustic.onnx.part2 缺失')
  })

  it('rejects a model part with the wrong byte count', async () => {
    const worker = runtime({
      modelType: 'vits',
      config: VITS_CONFIG,
      parts: { 'acoustic.onnx': MODEL_PARTS },
    })
    cachedModel(worker).parts![1]!.bytes += 1
    await expectInitError(worker, 'acoustic.onnx.part2 大小不符')
  })

  it('rejects a model part with the wrong hash', async () => {
    const worker = runtime({
      modelType: 'vits',
      config: VITS_CONFIG,
      parts: { 'acoustic.onnx': MODEL_PARTS },
    })
    cachedModel(worker).parts![0]!.sha256 = '0'.repeat(64)
    await expectInitError(worker, 'acoustic.onnx.part1 校验失败')
  })

  it('rejects correctly sized parts whose merged model hash is wrong', async () => {
    const worker = runtime({
      modelType: 'vits',
      config: VITS_CONFIG,
      parts: { 'acoustic.onnx': MODEL_PARTS },
    })
    cachedModel(worker).sha256 = '0'.repeat(64)
    await expectInitError(worker, 'acoustic.onnx 校验失败')
  })
})

describe('Sherpa worker VITS packs', () => {
  it('uses the native VITS frontend without applying Matcha overlays or tokens', async () => {
    const worker = runtime({
      modelType: 'vits',
      overlay: '重庆 chong2 qing4\n',
      config: {
        model: 'acoustic.onnx',
        lexicon: 'lexicon.txt',
        tokens: 'tokens.txt',
        noiseScale: 0.667,
        noiseScaleW: 0.8,
        lengthScale: 1,
      },
    })
    await ready(worker)

    const config = worker.createOfflineTts.mock.calls[0]![1]
    expect(config.offlineTtsModelConfig.offlineTtsVitsModelConfig).toEqual({
      model: '/models/zh/acoustic.onnx',
      lexicon: '/models/zh/lexicon.txt',
      tokens: '/models/zh/tokens.txt',
      noiseScale: 0.667,
      noiseScaleW: 0.8,
      lengthScale: 1,
    })
    expect(config.offlineTtsModelConfig).not.toHaveProperty('offlineTtsMatchaModelConfig')
    expect(new TextDecoder().decode(worker.files.get('/models/zh/lexicon.txt'))).toContain(
      '重庆 zhong4 qing4',
    )

    const text = '你好，machine learning。'
    worker.send(synth('vits-native', text, { frontendVersion: 'matcha-g2p-v1' }))
    await worker.drain()
    expect(worker.generateWithConfig.mock.calls[0]![0]).toBe(text)
    expect(worker.generateWithConfig.mock.calls[0]![1]).not.toHaveProperty('tokens')
    expect(result(worker, 'vits-native')).toMatchObject({ frontend: 'native', tokenCount: null })
  })
})

describe('Sherpa worker Matcha frontend', () => {
  it('defaults supported text to complete G2P tokens and reports the frontend', async () => {
    const worker = runtime()
    await ready(worker)
    const text = '学\u200b会计，—'
    worker.send(synth('default-g2p', text))
    await worker.drain()

    expect(worker.generateWithConfig).toHaveBeenCalledTimes(1)
    expect(worker.generateWithConfig.mock.calls[0]).toEqual([
      '',
      expect.objectContaining({ tokens: [['xue2', 'kuai4', 'ji4', ',']] }),
    ])
    expect(result(worker, 'default-g2p')).toMatchObject({
      frontend: 'matcha-g2p-v1',
      tokenCount: 4,
      sampleRate: 22050,
    })
    expect(result(worker, 'default-g2p')).not.toHaveProperty('tokens')
  })

  it.each([undefined, 'matcha-g2p-v1'])(
    'skips an uncovered Han at sentence level and still speaks the rest: %s',
    async (frontendVersion) => {
      const worker = runtime()
      await ready(worker)
      worker.send(synth('missing-han', '你好\u2060龘', { frontendVersion }))
      await worker.drain()

      // A2: one unknown character no longer aborts the session. The other
      // segments are synthesised and the skip is reported as a diagnostic.
      expect(worker.generateWithConfig).toHaveBeenCalled()
      expect(result(worker, 'missing-han')).toMatchObject({ type: 'result' })
      expect(worker.messages.at(-1)).toMatchObject({
        degraded: expect.arrayContaining([{ kind: 'uncovered-char', value: '龘' }]),
      })
    },
  )

  it('synthesizes an uncovered Han character from a whitelisted pinyin-pro reading', async () => {
    const worker = runtime()
    await ready(worker)
    worker.self.pinyinPro = {
      pinyin: (text: string) =>
        Array.from(text, (char) => (char === '龘' ? 'da2' : 'x')),
    }
    worker.send(synth('pinyin-fallback', '你好⁠龘', { frontendVersion: 'matcha-g2p-v1' }))
    await worker.drain()

    expect(worker.generateWithConfig.mock.calls.map(([input, config]) => [input, config.tokens])).toEqual([
      ['', [['ni3', 'hao3']]],
      ['', [['da2']]],
    ])
    expect(result(worker, 'pinyin-fallback')).toMatchObject({
      frontend: 'matcha-g2p-v1',
      tokenCount: 3,
    })
  })

  it('maps a neutral-tone fallback reading onto the base token', () => {
    const context = pureContext as { self: Record<string, unknown> }
    context.self.pinyinPro = { pinyin: () => ['le0'] }
    try {
      expect(frontend('了')).toMatchObject({ supported: true, tokens: ['le'] })
    } finally {
      delete context.self.pinyinPro
    }
  })

  it('aliases all six GB2312 model-gap phones on fallback (A2)', () => {
    const lexicon = '好 hao3\n'
    const tokensText = 'hao3 1\nheng1 2\nen2 3\nen3 4\nen4 5\nshui2 6\nzhe4 7\nte4 8\n'
    const context = pureContext as Record<string, unknown> & {
      self: Record<string, unknown>
    }
    const cases: Array<[string, string, string]> = [
      ['哼', 'hng', 'heng1'], ['嗯', 'ng2', 'en2'], ['嗯', 'ng3', 'en3'],
      ['嗯', 'ng4', 'en4'], ['谁', 'shei2', 'shui2'], ['这', 'zhei4', 'zhe4'],
      ['忒', 'tei1', 'te4'],
    ]
    for (const [char, reading, expected] of cases) {
      context.self.pinyinPro = { pinyin: () => [reading] }
      context.input = `${char}好`
      context.lexicon = lexicon
      context.tokens = tokensText
      const result = runInContext(
        'matchaTextToTokens(input, createMatchaFrontend(lexicon, tokens))',
        context,
      ) as FrontendResult
      expect(result, `${char}/${reading}`).toMatchObject({
        supported: true, tokens: [expected, 'hao3'],
      })
    }
    delete context.self.pinyinPro
  })

  it('skips the character when pinyin-pro returns no usable model token', async () => {
    const worker = runtime()
    await ready(worker)
    worker.self.pinyinPro = { pinyin: () => ['bogus9'] }
    worker.send(synth('pinyin-uncovered', '你好⁠龘', { frontendVersion: 'matcha-g2p-v1' }))
    await worker.drain()

    expect(worker.generateWithConfig).toHaveBeenCalled()
    expect(result(worker, 'pinyin-uncovered')).toMatchObject({ type: 'result' })
    expect(worker.messages.at(-1)).toMatchObject({
      degraded: expect.arrayContaining([{ kind: 'uncovered-char', value: '龘' }]),
    })
  })

  it('falls back the whole request to native number handling', async () => {
    const worker = runtime()
    await ready(worker)
    worker.send(synth('native-number', '你好2，v1.2.3。'))
    await worker.drain()

    expect(worker.generateWithConfig.mock.calls[0]![0]).toBe('你好2，v1.2.3。')
    expect(worker.generateWithConfig.mock.calls[0]![1]).not.toHaveProperty('tokens')
    expect(result(worker, 'native-number')).toMatchObject({ frontend: 'native-fallback' })
  })

  it('voices residual Arabic digits instead of falling back the whole request', async () => {
    const worker = runtime()
    await ready(worker)
    worker.send(synth('digits', '你好1973'))
    await worker.drain()

    // A3: digits become individual digit tokens, so this stays on the
    // application G2P frontend rather than the native fallback path.
    expect(result(worker, 'digits')).toMatchObject({
      frontend: 'matcha-g2p-v1',
    })
    expect(worker.generateWithConfig.mock.calls[0]![1].tokens?.[0]).toEqual([
      'ni3', 'hao3', 'yi1', 'jiu3', 'qi1', 'san1',
    ])
  })

  it('keeps an explicit native mode for controlled comparison', async () => {
    const worker = runtime()
    await ready(worker)
    worker.send(synth('native-mode', '你好2，v1.2.3。', { frontendVersion: 'native' }))
    await worker.drain()

    expect(worker.generateWithConfig.mock.calls[0]![0]).toBe('你好2，v1.2.3。')
    expect(worker.generateWithConfig.mock.calls[0]![1]).not.toHaveProperty('tokens')
    expect(result(worker, 'native-mode')).toMatchObject({ frontend: 'native', tokenCount: null })
  })

  it('synthesizes around an invalid lexicon row at sentence level instead of aborting', async () => {
    const worker = runtime({
      lexicon: '你 ni3\n好 hao3\n你好 ni3 unknown-phone\n',
    })
    await ready(worker)
    worker.send(synth('invalid-reading', '你好'))
    await worker.drain()

    expect(worker.generateWithConfig).toHaveBeenCalled()
    expect(result(worker, 'invalid-reading')).toMatchObject({ type: 'result' })
    expect(worker.messages.at(-1)).toMatchObject({
      degraded: [{ kind: 'invalid-lexicon-row', value: '你好' }],
    })
  })

  it('restarts Matcha lexicon lookup at U+2061 without emitting a token', () => {
    const result = frontendWith(
      '谢天\u2061谢地。',
      '谢天 xie4 tian1\n谢地 xie4 di4\n',
      'xie4 1\ntian1 2\ndi4 3\n. 4\n',
    )
    expect(result).toMatchObject({ supported: true, tokens: ['xie4', 'tian1', 'xie4', 'di4', '.'] })
  })

  it('keeps native U+2060 splitting and the 120ms PCM join', async () => {
    const worker = runtime()
    await ready(worker)
    worker.send(synth('native-parts', '你好\u2060重庆', { frontendVersion: 'native' }))
    await worker.drain()

    expect(worker.generateWithConfig.mock.calls.map(([input, config]) => [input, config.tokens])).toEqual([
      ['你好', undefined],
      ['重庆', undefined],
    ])
    expect(new Float32Array(result(worker, 'native-parts').samples as ArrayBuffer)).toHaveLength(PCM_HEAD_PAD + (2 + 2646 + 2) + PCM_TAIL_PAD)
  })

  it('sends the application G2P as empty text plus a complete token sequence', async () => {
    const worker = runtime()
    await ready(worker)
    worker.send(synth('g2p', '你好，重庆！', { frontendVersion: 'matcha-g2p-v1' }))
    await worker.drain()

    expect(worker.generateWithConfig).toHaveBeenCalledTimes(1)
    expect(worker.generateWithConfig.mock.calls[0]).toEqual([
      '',
      expect.objectContaining({
        sid: 0,
        speed: 1,
        silenceScale: 1,
        tokens: [['ni3', 'hao3', ',', 'chong2', 'qing4', '!']],
        extra: { max_words_in_sentence: 1000, min_words_in_sentence: 12 },
      }),
    ])
    expect(worker.generate).not.toHaveBeenCalled()
    expect(result(worker, 'g2p')).toMatchObject({
      frontend: 'matcha-g2p-v1',
      tokenCount: 6,
    })
    expect(result(worker, 'g2p')).not.toHaveProperty('tokens')
  })

  it('pre-converts every U+2060 part and retains the 120ms join for G2P', async () => {
    const worker = runtime()
    await ready(worker)
    worker.send(synth('g2p-parts', '你好\u2060重庆', { frontendVersion: 'matcha-g2p-v1' }))
    await worker.drain()

    expect(worker.generateWithConfig.mock.calls.map(([input, config]) => [input, config.tokens])).toEqual([
      ['', [['ni3', 'hao3']]],
      ['', [['chong2', 'qing4']]],
    ])
    expect(result(worker, 'g2p-parts')).toMatchObject({
      frontend: 'matcha-g2p-v1',
      tokenCount: 4,
    })
    expect(new Float32Array(result(worker, 'g2p-parts').samples as ArrayBuffer)).toHaveLength(PCM_HEAD_PAD + (2 + 2646 + 2) + PCM_TAIL_PAD)
  })

  it('pre-converts U+2061 parts and crossfades instead of adding the 120ms gap', async () => {
    const worker = runtime()
    await ready(worker)
    worker.send(synth('g2p-seam', '谢天\u2061谢地。', { frontendVersion: 'matcha-g2p-v1' }))
    await worker.drain()

    expect(worker.generateWithConfig.mock.calls.map(([input, config]) => [input, config.tokens])).toEqual([
      ['', [['xie4', 'tian1']]],
      ['', [['xie4', 'di4', '.']]],
    ])
    expect(result(worker, 'g2p-seam')).toMatchObject({
      frontend: 'matcha-g2p-v1', tokenCount: 5,
    })
    expect(new Float32Array(result(worker, 'g2p-seam').samples as ArrayBuffer)).toHaveLength(PCM_HEAD_PAD + 3 + PCM_TAIL_PAD)
  })

  it('keeps punctuation-only reset parts as zero-sample PCM with the 120ms join', async () => {
    const worker = runtime()
    await ready(worker)
    worker.send(synth('empty-reset-part', '“\u2060你好”'))
    await worker.drain()

    expect(worker.generateWithConfig).toHaveBeenCalledTimes(1)
    expect(worker.generateWithConfig.mock.calls[0]![1].tokens).toEqual([['ni3', 'hao3']])
    expect(result(worker, 'empty-reset-part')).toMatchObject({
      frontend: 'matcha-g2p-v1', tokenCount: 2,
    })
    expect(new Float32Array(result(worker, 'empty-reset-part').samples as ArrayBuffer)).toHaveLength(PCM_HEAD_PAD + (2646 + 2) + PCM_TAIL_PAD)
  })

  it.each([undefined, 'matcha-g2p-v1'])(
    'falls back the entire request to native text when any part is unsupported: %s',
    async (frontendVersion) => {
      const worker = runtime()
      await ready(worker)
      worker.send(synth('fallback', '你好\u2060 abc', { frontendVersion }))
      await worker.drain()

      // No first-part token synthesis may happen before the second part fails.
      // Latin letters (unlike digits, which A3 voices) remain unsupported.
      expect(worker.generateWithConfig.mock.calls.map(([input, config]) => [input, config.tokens])).toEqual([
        ['你好', undefined],
        ['abc', undefined],
      ])
      expect(result(worker, 'fallback')).toMatchObject({
        frontend: 'native-fallback',
        tokenCount: null,
      })
      expect(new Float32Array(result(worker, 'fallback').samples as ArrayBuffer)).toHaveLength(PCM_HEAD_PAD + (2 + 2646 + 2) + PCM_TAIL_PAD)
    },
  )

  it('uses native fallback for an unknown frontend version', async () => {
    const worker = runtime()
    await ready(worker)
    worker.send(synth('unknown-version', '你好', { frontendVersion: 'matcha-g2p-v99' }))
    await worker.drain()

    expect(worker.generateWithConfig.mock.calls[0]![0]).toBe('你好')
    expect(worker.generateWithConfig.mock.calls[0]![1]).not.toHaveProperty('tokens')
    expect(result(worker, 'unknown-version')).toMatchObject({
      frontend: 'native-fallback',
      tokenCount: null,
    })
  })

  it('builds G2P from the actual patched lexicon so overlay readings win', async () => {
    const worker = runtime()
    await ready(worker)
    expect(worker.files.get('/models/zh/lexicon.txt')).toBeDefined()
    const patched = new TextDecoder().decode(worker.files.get('/models/zh/lexicon.txt'))
    expect(patched).not.toContain('重庆 zhong4 qing4')
    expect(patched).toContain('重庆 chong2 qing4')

    worker.generateWithConfig.mockClear()
    worker.send(synth('overlay', '重庆'))
    await worker.drain()
    expect(worker.generateWithConfig.mock.calls[0]![1].tokens).toEqual([['chong2', 'qing4']])
  })

  it('hot-swaps the overlay with set-overlay without a full re-init (E1)', async () => {
    const worker = runtime()
    await ready(worker)
    // Default overlay reads 重庆 as chong2.
    worker.send(synth('before', '重庆'))
    await worker.drain()
    expect(worker.generateWithConfig.mock.calls.at(-1)![1].tokens).toEqual([['chong2', 'qing4']])

    // Hot-swap to a new overlay that restores 重庆 → zhong4.
    worker.send({ type: 'set-overlay', lang: 'zh', epoch: 7, lexiconOverlay: '重庆 zhong4 qing4\n' })
    await worker.drain()
    expect(worker.messages.at(-1)).toMatchObject({ type: 'overlay-updated', ok: true })

    worker.generateWithConfig.mockClear()
    worker.send(synth('after', '重庆'))
    await worker.drain()
    // JS frontend (直输 path) immediately uses the new reading; no re-init.
    expect(worker.generateWithConfig.mock.calls[0]![1].tokens).toEqual([['zhong4', 'qing4']])
    // The model instance was never torn down.
    expect(worker.instance.free).not.toHaveBeenCalled()
  })

  it('honors U+200B whole-word protection in the worker frontend', async () => {
    const worker = runtime()
    await ready(worker)
    worker.send(synth('boundary', '学\u200b会计'))
    await worker.drain()
    expect(worker.generateWithConfig.mock.calls[0]![1].tokens).toEqual([['xue2', 'kuai4', 'ji4']])
  })

  it('accepts explicit tokens as one complete sequence and ignores text/resets', async () => {
    const worker = runtime()
    await ready(worker)
    const tokens = ['ni3', 'hao3', ',']
    worker.send(synth('direct', 'ignored\u2060龘', { tokens }))
    await worker.drain()

    expect(worker.generateWithConfig).toHaveBeenCalledTimes(1)
    expect(worker.generateWithConfig.mock.calls[0]).toEqual([
      '',
      expect.objectContaining({ tokens: [tokens] }),
    ])
    expect(worker.generateWithConfig.mock.calls[0]![1].tokens![0]).not.toBe(tokens)
    expect(result(worker, 'direct')).toMatchObject({ frontend: 'tokens-direct', tokenCount: 3 })
  })

  it.each([
    { label: 'null', value: null },
    { label: 'empty array', value: [] },
    { label: 'non-array', value: 'ni3' },
    { label: 'non-string item', value: [1] },
    { label: 'empty token', value: [''] },
    { label: 'unknown token', value: ['not-a-token'] },
    { label: 'over the 8192 limit', value: new Array<string>(8193).fill('ni3') },
  ])('rejects invalid explicit tokens before generation: $label', async ({ value }) => {
    const worker = runtime()
    await ready(worker)
    worker.send(synth('invalid', '你好', { tokens: value }))
    await worker.drain()

    expect(worker.generateWithConfig).not.toHaveBeenCalled()
    expect(worker.generate).not.toHaveBeenCalled()
    expect(worker.messages.filter((message) => message.type === 'result')).toEqual([])
    expect(worker.messages.at(-1)).toMatchObject({
      type: 'error',
      jobId: 'invalid',
      code: 'invalid-tokens',
    })
  })

  it.each([
    { label: 'non-Matcha', lang: 'zh' as const, modelType: 'vits' },
    { label: 'English Matcha', lang: 'en' as const, modelType: 'matcha' },
  ])('rejects explicit tokens for $label', async ({ lang, modelType }) => {
    const worker = runtime({ lang, modelType })
    await ready(worker)
    worker.send(synth('unsupported-tokens', '你好', { lang, tokens: ['ni3', 'hao3'] }))
    await worker.drain()

    expect(worker.generateWithConfig).not.toHaveBeenCalled()
    expect(worker.generate).not.toHaveBeenCalled()
    expect(worker.messages.at(-1)).toMatchObject({
      type: 'error',
      jobId: 'unsupported-tokens',
      code: 'invalid-tokens',
      message: 'tokens 直输仅支持中文 Matcha 音色。',
    })
  })

  it.each([
    { label: 'non-Matcha', lang: 'zh' as const, modelType: 'vits' },
    { label: 'English Matcha', lang: 'en' as const, modelType: 'matcha' },
  ])('ignores Matcha frontend selection for $label', async ({ lang, modelType }) => {
    const worker = runtime({ lang, modelType })
    await ready(worker)
    worker.send(synth('ignored-frontend', '你好', { lang, frontendVersion: 'matcha-g2p-v1' }))
    await worker.drain()

    expect(worker.generateWithConfig.mock.calls[0]![0]).toBe('你好')
    expect(worker.generateWithConfig.mock.calls[0]![1]).not.toHaveProperty('tokens')
    expect(result(worker, 'ignored-frontend')).toMatchObject({
      lang,
      frontend: 'native',
      tokenCount: null,
    })
  })

  it('falls back rather than emitting an over-limit generated token sequence', async () => {
    const worker = runtime()
    await ready(worker)
    worker.send(synth('too-many', '你'.repeat(8193)))
    await worker.drain()

    expect(worker.generateWithConfig).toHaveBeenCalledTimes(1)
    expect(worker.generateWithConfig.mock.calls[0]![0]).toBe('你'.repeat(8193))
    expect(worker.generateWithConfig.mock.calls[0]![1]).not.toHaveProperty('tokens')
    expect(result(worker, 'too-many')).toMatchObject({ frontend: 'native-fallback', tokenCount: null })
  })
})

describe('enhancePcm', () => {
  const RATE = 22050
  const HEAD_PAD = Math.round(RATE * 0.04)
  const TAIL_PAD = Math.round(RATE * 0.05)
  const PREROLL = Math.round(RATE * 0.03)

  function silence(ms: number): Float32Array {
    return new Float32Array(Math.round((RATE * ms) / 1000))
  }

  function tone(ms: number, amplitude: number): Float32Array {
    return new Float32Array(Math.round((RATE * ms) / 1000)).fill(amplitude)
  }

  function concat(...parts: Float32Array[]): Float32Array {
    const output = new Float32Array(parts.reduce((sum, part) => sum + part.length, 0))
    let offset = 0
    for (const part of parts) {
      output.set(part, offset)
      offset += part.length
    }
    return output
  }

  function enhance(samples: Float32Array): Float32Array {
    pureContext.samples = samples
    pureContext.rate = RATE
    return runInContext('enhancePcm(samples, rate)', pureContext) as Float32Array
  }

  it('pads 40ms of digital zero before speech and 50ms after it', () => {
    const output = enhance(concat(silence(50), tone(100, 0.2), silence(100)))

    expect(output.subarray(0, HEAD_PAD).every((value) => value === 0)).toBe(true)
    expect(output.subarray(output.length - TAIL_PAD).every((value) => value === 0)).toBe(true)
    // The 40ms digital-zero pad is followed by up to 30ms of real pre-roll
    // samples; in this synthetic input the pre-roll is the leading silence, so
    // the tone begins exactly 30ms after the pad.
    expect(output.subarray(HEAD_PAD, HEAD_PAD + PREROLL).every((value) => value === 0)).toBe(true)
    expect(output.subarray(HEAD_PAD + PREROLL, HEAD_PAD + PREROLL + 5)
      .some((value) => Math.abs(value) > 0.05)).toBe(true)
    expect(output.length).toBeGreaterThan(HEAD_PAD + 100 * RATE / 1000 + TAIL_PAD)
  })

  it('keeps a weak consonant onset that the old 2%-of-peak floor cut off', () => {
    // A soft fricative/affricate attack (RMS 0.004) before a loud vowel (0.5):
    // 0.004 is below the old peak*0.02 = 0.01 floor but above the conservative
    // min(peak*0.004, 0.0012) = 0.0012 floor. The old code started at the vowel
    // and erased the whole 60ms onset; the new floor + 30ms pre-roll keeps it.
    const input = concat(silence(50), tone(60, 0.004), tone(100, 0.5), silence(100))
    const output = enhance(input)
    // Onset starts 30ms after the head pad (pre-roll = 30ms before the 50ms mark).
    const onsetStart = HEAD_PAD + PREROLL
    const onsetWindow = output.subarray(onsetStart + 5, onsetStart + 55)
    const peak = Math.max(...Array.from(onsetWindow, (value) => Math.abs(value)))
    expect(peak).toBeGreaterThan(0.0005)
  })

  it('never fades a speech sample at the clip edge', () => {
    const output = enhance(concat(silence(20), tone(100, 0.2), silence(20)))
    const firstSpeech = output.findIndex((value, index) => index >= HEAD_PAD && Math.abs(value) > 0.05)

    expect(firstSpeech).toBeGreaterThan(HEAD_PAD)
    expect(output[firstSpeech]).toBeGreaterThan(0.05)
    expect(output[firstSpeech]).toBe(output[firstSpeech + 1])
  })

  it('keeps a quiet decay tail that the old 0.0018 threshold cut off', () => {
    const ramp = new Float32Array(Math.round(RATE * 0.03))
    for (let i = 0; i < ramp.length; i += 1) {
      ramp[i] = 0.0015 - (0.001 * i) / (ramp.length - 1)
    }
    const input = concat(tone(50, 0.2), ramp)
    const output = enhance(input)
    const lastInputSample = output[HEAD_PAD + input.length - 1]!

    // Gain scaling applies, so the final ramp sample only needs to stay above
    // digital zero instead of the old threshold.
    expect(Math.abs(lastInputSample)).toBeGreaterThan(0.0002)
  })
})

describe('fallbackHanTokens', () => {
  it('speaks only the first safe reading of a polyphonic rare character', () => {
    ;(pureContext.self as Record<string, unknown>).pinyinPro = {
      pinyin: () => [['a1', 'a2']],
    }
    try {
      const result = frontendWith('䶮', '', 'a1 1\na2 2\n')
      expect(result.tokens).toEqual(['a1'])
      expect(result.degraded).toEqual(expect.arrayContaining([
        { kind: 'fallback-alternative', value: 'a2' },
      ]))
    } finally {
      delete (pureContext.self as Record<string, unknown>).pinyinPro
    }
  })

  it('retries a toned phone when a toneless reading is rejected by strict mode', () => {
    ;(pureContext.self as Record<string, unknown>).pinyinPro = { pinyin: () => [['er']] }
    // Simulate a model that never trained the neutral `er` so the toned
    // fallback path is exercised rather than the trained-neutral shortcut.
    runInContext('TRAINED_NEUTRAL_PHONES.delete("er")', pureContext)
    try {
      expect(frontendWith('儿', '', 'er 1\ner2 2\n')).toMatchObject({
        supported: true,
        tokens: ['er2'],
      })
    } finally {
      runInContext('TRAINED_NEUTRAL_PHONES.add("er")', pureContext)
      delete (pureContext.self as Record<string, unknown>).pinyinPro
    }
  })
})

describe('context polyphone readings', () => {
  const context = createContext({ self: {} as Record<string, unknown>, TextDecoder, TextEncoder })
  runInContext(source, context)

  function tokens(text: string, lexicon: string, tokensText: string): FrontendResult {
    context.input = text
    context.lexicon = lexicon
    context.tokens = tokensText
    return runInContext(
      'matchaTextToTokens(input, createMatchaFrontend(lexicon, tokens))',
      context,
    ) as FrontendResult
  }

  function withToolkit(pinyin: (text: string) => string[], run: () => void): void {
    ;(context.self as Record<string, unknown>).pinyinPro = { pinyin }
    try {
      run()
    } finally {
      delete (context.self as Record<string, unknown>).pinyinPro
    }
  }

  const SINGLE_CHONGQING = '重 zhong4\n庆 qing4\n'
  const SINGLE_TOKENS = 'zhong4 1\nqing4 2\nchong2 3\n'

  it('replaces the single-char base reading with the context reading', () => {
    const windows: string[] = []
    withToolkit((text) => {
      windows.push(text)
      return Array.from(text, (char) => (char === '重' ? 'chong2' : 'qing4'))
    }, () => {
      expect(tokens('重庆', SINGLE_CHONGQING, SINGLE_TOKENS))
        .toEqual({ supported: true, tokens: ['chong2', 'qing4'] })
    })
    expect(windows).toEqual(['重庆'])
  })

  it('rejects an untrained toneless contextual reading (不 → bu)', () => {
    const lexicon = '不 bu4\n对 dui4\n'
    const tokensText = 'bu4 1\nbu 2\ndui4 3\n'
    withToolkit((text) => {
      return Array.from(text, (char) => (char === '不' ? 'bu' : 'dui4'))
    }, () => {
      // `bu` exists in tokens.txt but was never trained; keep the lexicon base
      // reading instead of emitting a strange/silent syllable.
      expect(tokens('不对', lexicon, tokensText))
        .toEqual({ supported: true, tokens: ['bu4', 'dui4'] })
    })
  })

  it('keeps a longer lexicon word ahead of the context reading', () => {
    const pinyin = vi.fn(() => ['chong2'])
    withToolkit(pinyin, () => {
      expect(tokens(
        '重庆',
        `${SINGLE_CHONGQING}重庆 zhong4 qing4\n`,
        SINGLE_TOKENS,
      )).toEqual({ supported: true, tokens: ['zhong4', 'qing4'] })
    })
    expect(pinyin).not.toHaveBeenCalled()
  })

  it('reads context only inside the current utterance (U+2060)', () => {
    const windows: string[] = []
    withToolkit((text) => {
      windows.push(text)
      if (text.includes('银')) return Array.from(text, (char) => (char === '行' ? 'hang2' : 'yin2'))
      return Array.from(text, () => 'zhang3')
    }, () => {
      expect(tokens(
        '银行\u2060长',
        '银 yin2\n行 xing2\n长 chang2\n',
        'yin2 1\nxing2 2\nhang2 3\nchang2 4\nzhang3 5\n',
      )).toEqual({ supported: true, tokens: ['yin2', 'hang2', 'zhang3'] })
    })
    expect(windows.every((text) => !/[\u200b\u2060\u2061]/.test(text))).toBe(true)
  })

  it('reads through U+200B for context while keeping it a lookup boundary', () => {
    const windows: string[] = []
    const lexicon = '不 bu4\n占便宜 zhan4 pian2 yi\n'
    const inventory = 'bu4 1\nbu2 2\nzhan4 3\npian2 4\nyi 5\n'
    withToolkit((text) => {
      windows.push(text)
      return Array.from(text, (char) => (char === '不' ? 'bu2' : 'zhan4'))
    }, () => {
      // 保护词「占便宜」会在前面插 U+200B；不 的右上下文必须跨过去，
      // 否则 pinyin-pro 只看「不」会读 bu4，丢掉不+四声的 bú 变调。
      expect(tokens('不\u200b占便宜', lexicon, inventory))
        .toEqual({ supported: true, tokens: ['bu2', 'zhan4', 'pian2', 'yi'] })
      expect(tokens('不占便宜', lexicon, inventory))
        .toEqual({ supported: true, tokens: ['bu2', 'zhan4', 'pian2', 'yi'] })
    })
    expect(windows).toContain('不占便宜')
    expect(windows.every((text) => !/[\u200b\u2060\u2061]/.test(text))).toBe(true)
  })

  it('reads a noun 地 across a U+200B protection boundary', () => {
    expect(tokens(
      '空地\u200b上面',
      '空 kong4\n地 de\n上面 shang4 mian4\n',
      'kong4 1\nde 2\ndi4 3\nshang4 4\nmian4 5\n',
    )).toEqual({ supported: true, tokens: ['kong4', 'di4', 'shang4', 'mian4'] })
  })

  it('keeps the worker context set in sync with the canonical source', () => {
    const canonical = readFileSync(
      new URL('../src/core/tts/contextPolyphones.ts', import.meta.url), 'utf8',
    )
    const chars = /CONTEXT_POLYPHONE_CHARS\s*=\s*'([^']+)'/.exec(canonical)?.[1]
    const worker = /const CONTEXT_POLYPHONES = new Set\(Array\.from\('([^']+)'\)\)/.exec(source)?.[1]
    expect(chars).toBeTruthy()
    expect(worker).toBe(chars?.replace('地', ''))
  })

  it('applies context readings to newly admitted OOV polyphone chars', () => {
    const cases = [
      { text: '应酬', char: '应', base: 'ying1', reading: 'ying4', other: '酬', otherReading: 'chou2' },
      { text: '露面', char: '露', base: 'lu4', reading: 'lou4', other: '面', otherReading: 'mian4' },
      { text: '单于', char: '单', base: 'dan1', reading: 'chan2', other: '于', otherReading: 'yu2' },
      { text: '出差', char: '差', base: 'cha1', reading: 'chai1', other: '出', otherReading: 'chu1' },
      { text: '弹琴', char: '弹', base: 'dan4', reading: 'tan2', other: '琴', otherReading: 'qin2' },
      { text: '干杯', char: '干', base: 'gan4', reading: 'gan1', other: '杯', otherReading: 'bei1' },
      { text: '间隔', char: '间', base: 'jian1', reading: 'jian4', other: '隔', otherReading: 'ge2' },
    ]
    for (const item of cases) {
      const lexicon = `${item.char} ${item.base}\n${item.other} ${item.otherReading}\n`
      const inventory = `${item.base} 1\n${item.reading} 2\n${item.otherReading} 3\n`
      const expected = Array.from(item.text, (char) =>
        char === item.char ? item.reading : item.otherReading)
      withToolkit((text) => Array.from(text, (char) =>
        char === item.char ? item.reading : item.otherReading), () => {
        expect(tokens(item.text, lexicon, inventory), item.text).toEqual({
          supported: true,
          tokens: expected,
        })
      })
    }
  })

  it('keeps the lexicon reading when the context reading has no model token', () => {
    withToolkit(() => ['chong2'], () => {
      expect(tokens('重庆', SINGLE_CHONGQING, 'zhong4 1\nqing4 2\n'))
        .toEqual({ supported: true, tokens: ['zhong4', 'qing4'] })
    })
  })

  it('leaves the base reading alone when pinyin-pro is unavailable', () => {
    expect(tokens('重庆', SINGLE_CHONGQING, SINGLE_TOKENS))
      .toEqual({ supported: true, tokens: ['zhong4', 'qing4'] })
  })

  it('applies real 一/不 sandhi and heteronym readings from the bundled pinyin-pro', () => {
    const real = createContext({ self: {} as Record<string, unknown>, TextDecoder, TextEncoder })
    runInContext(source, real)
    runInContext(
      readFileSync(new URL('../public/vendor/pinyin-pro.js', import.meta.url), 'utf8'),
      real,
    )
    ;(real.self as Record<string, unknown>).pinyinPro = runInContext('pinyinPro', real)
    const lexicon = '重 zhong4\n庆 qing4\n一 yi1\n天 tian1\n不 bu4\n对 dui4\n'
    const tokensText = [
      'zhong4', 'qing4', 'chong2', 'yi1', 'yi4', 'tian1', 'bu4', 'bu2', 'dui4',
    ].map((symbol, id) => `${symbol} ${id}`).join('\n')
    const read = (text: string) => {
      real.input = text
      real.lexicon = lexicon
      real.tokens = tokensText
      return runInContext(
        'matchaTextToTokens(input, createMatchaFrontend(lexicon, tokens))',
        real,
      ) as FrontendResult
    }

    expect(read('重庆')).toEqual({ supported: true, tokens: ['chong2', 'qing4'] })
    expect(read('一天')).toEqual({ supported: true, tokens: ['yi4', 'tian1'] })
    expect(read('不对')).toEqual({ supported: true, tokens: ['bu2', 'dui4'] })
  })
})

describe('B1 noun 地 vs adverbial 地 (real lexicon)', () => {
  const root = new URL('../', import.meta.url)
  const realLexicon =
    readFileSync(new URL('public/models/matcha-icefall-zh-baker/lexicon.v3.txt', root), 'utf8') +
    '\n' +
    readFileSync(new URL('src/core/tts/polyphones.v1.txt', root), 'utf8')
  const realTokens = readFileSync(
    new URL('public/models/matcha-icefall-zh-baker/tokens.txt', root), 'utf8',
  )
  const ctx = createContext({ self: {}, TextDecoder, TextEncoder })
  runInContext(source, ctx)
  ;(ctx as Record<string, unknown>).dictLex = realLexicon
  ;(ctx as Record<string, unknown>).dictTok = realTokens
  ;(ctx as Record<string, unknown>).dictFe = runInContext(
    'createMatchaFrontend(dictLex, dictTok)', ctx,
  )
  function read(text: string): string[] {
    ;(ctx as Record<string, unknown>).dictInput = text
    const result = runInContext(
      'matchaTextToTokens(dictInput, dictFe)', ctx,
    ) as FrontendResult
    return result.supported ? result.tokens : [`FAIL:${result.reason}`]
  }

  it('reads noun 地 as di4 in high-precision contexts', () => {
    for (const text of ['晋地', '鲁地', '地上', '占地', '之地', '天地之间', '地面', '地点']) {
      expect(read(text), text).toContain('di4')
    }
  })

  it('keeps adverbial 地 as de before right-side verbs (B1 regression)', () => {
    // These used to be flipped to di4 by the follower set 上/下/面/点/步/带.
    expect(read('悄悄地上楼')).toContain('de')
    expect(read('慢慢地下山')).toContain('de')
    expect(read('勇敢地面对')).toContain('de')
    expect(read('坚定地点头')).toContain('de')
    expect(read('优雅地步入')).toContain('de')
    expect(read('温柔地带她走')).toContain('de')
    for (const text of ['悄悄地上楼', '慢慢地下山', '勇敢地面对', '坚定地点头', '优雅地步入', '温柔地带她走']) {
      expect(read(text), text).not.toContain('di4')
    }
  })

  it('keeps adverbial 地 as de across a U+200B protection boundary', () => {
    // The curated `地点 " di4 dian3` row makes preparePronunciationText insert
    // U+200B before 地点. The adverbial stem check must skip that lexicon
    // boundary so 坚定地 still reads `de`, not `di4`.
    expect(read('坚定\u200b地点头')).toContain('de')
    expect(read('坚定\u200b地点头')).not.toContain('di4')
  })
})
