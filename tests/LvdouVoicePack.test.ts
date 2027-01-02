// @vitest-environment node
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { createContext, runInContext } from 'node:vm'
import { describe, expect, it } from 'vitest'

const root = resolve(import.meta.dirname, '..')
const manifestRaw = readFileSync(resolve(root, 'public/models/manifest.json'), 'utf8')
const manifest = JSON.parse(manifestRaw) as {
  schemaVersion: number
  lvdouRuntime?: {
    version: string
    baseUrl: string
    bytes: number
    files: Array<{ name: string; url: string; bytes: number; sha256: string }>
  }
  packs: Array<{
    id: string
    engine?: string
    lang?: string
    name: string
    version: string
    description: string
    license: { label: string; commercialUse: boolean; url?: string; notice: string }
    baseUrl: string
    totalBytes: number
    model: { type: string; config: Record<string, string | number>; warmupText?: string }
    voices: Array<{
      id: string
      label: string
      lang?: string
      speakerId: number
      sampleRate: number
      description?: string
    }>
    files: Array<{ name: string; url: string; bytes: number; sha256: string }>
  }>
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function checkFile(entry: { url: string; bytes: number; sha256: string }) {
  const bytes = readFileSync(resolve(root, 'public', entry.url))
  expect(bytes.byteLength).toBe(entry.bytes)
  expect(statSync(resolve(root, 'public', entry.url)).size).toBe(entry.bytes)
  expect(sha256(bytes)).toBe(entry.sha256)
}

describe('绿豆 TTS 音色包（lvdou-zh-89kb）', () => {
  const pack = manifest.packs.find((item) => item.id === 'lvdou-zh-89kb')!
  const voice = pack.voices[0]!

  it('declares the 89 KB Chinese voice pack and its non-commercial license', () => {
    expect(pack).toMatchObject({
      engine: 'lvdou',
      lang: 'zh',
      name: '绿豆 TTS',
      version: '2027.01.02.1',
      baseUrl: 'models/lvdou-zh-89kb/',
      license: { label: '仅限非商业', commercialUse: false },
      model: {
        type: 'lvdou',
        config: { model: 'lvdou.lvd', g2p: 'g2p-dict.zg2u' },
      },
    })
    expect(pack.license.url).toContain('lvdou-tts')
    expect(pack.license.notice).toContain('BZNSYP')
    expect(pack.voices).toHaveLength(1)
    expect(voice).toMatchObject({
      id: 'lvdou',
      label: '绿豆',
      lang: 'zh',
      speakerId: 0,
      sampleRate: 24000,
    })
    expect(voice.description).toContain('89 KB')
  })

  it('ships the voice and pinyin models with verifiable bytes and hashes', () => {
    expect(pack.files.map((file) => file.name)).toEqual(['lvdou.lvd', 'g2p-dict.zg2u'])
    expect(pack.files.map((file) => file.bytes)).toEqual([89163, 50204])
    expect(pack.totalBytes).toBe(139367)
    expect(pack.files.reduce((sum, file) => sum + file.bytes, 0)).toBe(pack.totalBytes)
    for (const file of pack.files) checkFile(file)
    expect(readFileSync(resolve(root, 'public/models/lvdou-zh-89kb/NOTICE'), 'utf8')).toContain(
      '仅限非商业',
    )
  })

  it('declares the shared lvdou runtime (lvdou.wasm + g2p.wasm)', () => {
    expect(manifest.lvdouRuntime?.baseUrl).toBe('lvdou/runtime/')
    expect(manifest.lvdouRuntime?.files.map((file) => file.name)).toEqual([
      'lvdou.wasm',
      'g2p.wasm',
    ])
    expect(manifest.lvdouRuntime?.version).toBe('lvdou-web-2027.01.02.1')
    expect(manifest.lvdouRuntime?.files.map((file) => file.bytes)).toEqual([16114, 18225])
    expect(manifest.lvdouRuntime?.bytes).toBe(34339)
    for (const file of manifest.lvdouRuntime!.files) checkFile(file)
    expect(readFileSync(resolve(root, 'public/lvdou/LICENSE'), 'utf8')).toContain('MIT License')
  })

  it('keeps the manifest valid and existing voice ids stable', async () => {
    const { isValidAiManifest } = await import('../src/core/tts/AiModel')
    expect(isValidAiManifest(manifest)).toBe(true)
    expect(manifest.packs[0]!.id).toBe('matcha-icefall-zh-baker')
    const voiceIds = manifest.packs.flatMap((item) => item.voices.map((entry) => entry.id))
    expect(new Set(voiceIds).size).toBe(voiceIds.length)

    const missingRuntime = { ...manifest, lvdouRuntime: undefined }
    expect(isValidAiManifest(missingRuntime)).toBe(false)

    const englishVoice = structuredClone(manifest)
    const lvdou = englishVoice.packs.find((item) => item.id === 'lvdou-zh-89kb')!
    lvdou.voices.push({ ...lvdou.voices[0]!, id: 'lvdou-en', lang: 'en' })
    expect(isValidAiManifest(englishVoice)).toBe(false)

    const wrongModel = structuredClone(manifest)
    const bad = wrongModel.packs.find((item) => item.id === 'lvdou-zh-89kb')!
    bad.model.type = 'vits'
    expect(isValidAiManifest(wrongModel)).toBe(false)
  })
})

type Packet = Record<string, unknown> & { type: string }

function workerRuntime() {
  const source = readFileSync(
    resolve(root, 'public/workers/lvdou-tts.worker.js'),
    'utf8',
  )
  const messages: Packet[] = []
  const assets = new Map<string, Uint8Array>()
  for (const file of [
    ...manifest.packs.find((item) => item.id === 'lvdou-zh-89kb')!.files,
    ...manifest.lvdouRuntime!.files,
  ]) {
    const bytes = readFileSync(resolve(root, 'public', file.url))
    assets.set(
      new URL(file.url, 'https://example.test/epub/').href,
      new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    )
  }
  const self = {
    postMessage: (message: Record<string, unknown>) => messages.push(message as Packet),
    onmessage: (_event: { data: Record<string, unknown> }) => {},
  }
  const context = createContext({
    self,
    caches: {
      open: async () => ({
        match: async (url: string) => {
          const bytes = assets.get(url)
          if (!bytes) return undefined
          const copy = bytes.slice()
          return { arrayBuffer: async () => copy.buffer }
        },
      }),
      match: async () => undefined,
    },
    WebAssembly,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    Int32Array,
    Float32Array,
    ArrayBuffer,
    URL,
    Error,
    performance,
    console,
    setTimeout,
  })
  runInContext(source, context)
  const pack = manifest.packs.find((item) => item.id === 'lvdou-zh-89kb')!
  const absolute = (file: { url: string }) => ({
    ...file,
    url: new URL(file.url, 'https://example.test/epub/').href,
  })
  const init: Record<string, unknown> = {
    type: 'init',
    lang: 'zh',
    initId: 1,
    engine: 'lvdou',
    packId: pack.id,
    packVersion: pack.version,
    runtimeVersion: manifest.lvdouRuntime!.version,
    cacheName: 'shusheng-tts-model-lvdou-zh-89kb-2027.01.02.1',
    model: pack.model,
    files: pack.files.map(absolute),
    runtimeFiles: manifest.lvdouRuntime!.files.map(absolute),
  }
  return {
    messages,
    init,
    send: (message: Record<string, unknown>) => self.onmessage({ data: message }),
    drain: () => runInContext('chain', context) as Promise<void>,
  }
}

type Runtime = ReturnType<typeof workerRuntime>

function synth(
  jobId: string,
  text: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: 'synth',
    lang: 'zh',
    epoch: 1,
    jobId,
    text,
    speed: 1,
    volume: 1,
    dialogueGapMs: 60,
    pauseScale: 1,
    ...extra,
  }
}

async function ready(worker: Runtime): Promise<void> {
  worker.send(worker.init)
  await worker.drain()
  expect(worker.messages[0]).toMatchObject({ type: 'ready', sampleRate: 24000, numSpeakers: 1 })
}

describe('绿豆 TTS Worker（真实 WASM）', () => {
  it('resolves polyphones with the dictionary G2P model', async () => {
    const g2pWasm = readFileSync(resolve(root, 'public/lvdou/runtime/g2p.wasm'))
    const g2pBytes = readFileSync(resolve(root, 'public/models/lvdou-zh-89kb/g2p-dict.zg2u'))
    const { instance } = await WebAssembly.instantiate(g2pWasm, {})
    const ex = instance.exports as unknown as {
      memory: WebAssembly.Memory
      wasm_reset_all: () => void
      wasm_reset: () => void
      wasm_alloc: (size: number) => number
      g2p_load: (ptr: number, size: number) => number
      g2p_convert: (ptr: number) => number
      g2p_out_ptr: () => number
    }
    ex.wasm_reset_all()
    const modelPtr = ex.wasm_alloc(g2pBytes.length)
    new Uint8Array(ex.memory.buffer, modelPtr, g2pBytes.length).set(g2pBytes)
    expect(ex.g2p_load(modelPtr, g2pBytes.length)).toBeTruthy()

    const text = '总统府，恐吓，吐血，重读，茶几。'
    ex.wasm_reset()
    const bytes = new TextEncoder().encode(text)
    const ptr = ex.wasm_alloc(bytes.length + 1)
    const mem = new Uint8Array(ex.memory.buffer)
    mem.set(bytes, ptr)
    mem[ptr + bytes.length] = 0
    const length = ex.g2p_convert(ptr)
    const reading = new TextDecoder().decode(
      new Uint8Array(ex.memory.buffer, ex.g2p_out_ptr(), length),
    )
    expect(reading.trim()).toBe(
      'zong2 tong2 fu3 _ kong3 he4 _ tu4 xie3 _ chong2 du2 _ cha2 ji1 _',
    )
  })

  it('initializes both WASM modules and synthesizes 24 kHz speech from Hanzi', async () => {
    const worker = workerRuntime()
    await ready(worker)
    worker.send(synth('job-1', '早上好，今天天气真不错。'))
    await worker.drain()
    const result = worker.messages[1]!
    expect(result).toMatchObject({
      type: 'result',
      lang: 'zh',
      jobId: 'job-1',
      sampleRate: 24000,
      frontend: 'lvdou-g2p',
      parts: 1,
    })
    expect(result.tokenCount).toBe(10)
    const samples = new Float32Array(result.samples as ArrayBuffer)
    const seconds = samples.length / 24000
    expect(seconds).toBeGreaterThan(1.5)
    expect(seconds).toBeLessThan(4.5)
    let peak = 0
    let energy = 0
    for (const value of samples) {
      expect(Number.isFinite(value)).toBe(true)
      peak = Math.max(peak, Math.abs(value))
      energy += value * value
    }
    expect(peak).toBeGreaterThan(0.3)
    expect(peak).toBeLessThanOrEqual(1)
    expect(Math.sqrt(energy / samples.length)).toBeGreaterThan(0.05)
  })

  it('applies speed and volume and splits U+2060 utterances with a real pause', async () => {
    const worker = workerRuntime()
    await ready(worker)
    worker.send(synth('normal', '你好。'))
    worker.send(synth('half', '你好。', { volume: 0.5 }))
    worker.send(synth('fast', '你好。', { speed: 2 }))
    worker.send(synth('split', '你好\u2060你好。'))
    await worker.drain()
    const [normal, half, fast, split] = worker.messages.slice(1) as Packet[]
    const audio = (message: Packet) => new Float32Array(message.samples as ArrayBuffer)
    const base = audio(normal!)
    const quiet = audio(half!)
    const quick = audio(fast!)
    const joined = audio(split!)
    expect(quiet.length).toBe(base.length)
    expect(Math.max(...quiet) * 2).toBeCloseTo(Math.max(...base), 5)
    expect(quick.length).toBeLessThan(base.length * 0.75)
    expect(split!.parts).toBe(2)
    expect(joined.length).toBeGreaterThanOrEqual(base.length * 2 + Math.round(24000 * 0.06))
  })

  it('returns a short silent pause for punctuation-only text instead of failing', async () => {
    const worker = workerRuntime()
    await ready(worker)
    worker.send(synth('silence', '……'))
    await worker.drain()
    const result = worker.messages[1]!
    expect(result).toMatchObject({ type: 'result', parts: 0, tokenCount: 0 })
    const samples = new Float32Array(result.samples as ArrayBuffer)
    expect(samples.length).toBe(Math.round(24000 * 0.12))
    expect(samples.every((value) => value === 0)).toBe(true)
  })

  it('reuses the loaded model when only the pack identity is re-sent', async () => {
    const worker = workerRuntime()
    await ready(worker)
    worker.send({ ...worker.init, initId: 2 })
    await worker.drain()
    expect(worker.messages[1]).toMatchObject({ type: 'ready', initId: 2, initMs: 0, warmupMs: 0 })
  })

  it('cancels queued jobs and reports init failures with their init identity', async () => {
    const worker = workerRuntime()
    worker.send({ ...worker.init, files: [], initId: 9 })
    await worker.drain()
    expect(worker.messages[0]).toMatchObject({
      type: 'error',
      code: 'init-failed',
      initId: 9,
      lang: 'zh',
    })

    worker.messages.length = 0
    worker.send(worker.init)
    await worker.drain()
    worker.send(synth('cancelled', '你好。'))
    worker.send({ type: 'cancel-job', jobId: 'cancelled' })
    await worker.drain()
    expect(worker.messages).toEqual([
      expect.objectContaining({ type: 'ready', initId: 1 }),
    ])
  })
})
