// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AiModelManager } from '../src/core/tts/AiModel'

const root = resolve(import.meta.dirname, '..')
const manifestRaw = readFileSync(resolve(root, 'public/models/manifest.json'), 'utf8')
const manifest = JSON.parse(manifestRaw) as {
  lvdouRuntime: { version: string; files: Array<{ url: string }> }
  packs: Array<{ id: string; version: string; files?: Array<{ url: string }> }>
}

function absolute(url: string): string {
  return new URL(url, new URL('./', document.baseURI)).href
}

function fakeCaches() {
  const store = new Map<string, Set<string>>()
  const pack = manifest.packs.find((item) => item.id === 'lvdou-zh-89kb')!
  store.set(
    `shusheng-tts-model-${pack.id}-${pack.version}`,
    new Set(pack.files!.map((file) => absolute(file.url))),
  )
  store.set(
    `shusheng-tts-runtime-${manifest.lvdouRuntime.version}`,
    new Set(manifest.lvdouRuntime.files.map((file) => absolute(file.url))),
  )
  return {
    has: async (name: string) => store.has(name),
    open: async (name: string) => {
      if (!store.has(name)) store.set(name, new Set())
      const entries = store.get(name)!
      return {
        match: async (url: string) =>
          entries.has(url) ? new Response('cached') : undefined,
      }
    },
    delete: async (name: string) => store.delete(name),
    keys: async () => [...store.keys()],
  }
}

describe('AiModelManager 绿豆音色包接入', () => {
  beforeEach(() => {
    vi.stubGlobal('caches', fakeCaches())
    vi.stubGlobal('Worker', class {})
    vi.stubGlobal('fetch', async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.endsWith('models/manifest.json')) {
        return new Response(manifestRaw, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      throw new Error(`unexpected fetch: ${url}`)
    })
    if (!('AudioContext' in window)) {
      Object.defineProperty(window, 'AudioContext', {
        value: class {},
        configurable: true,
      })
    }
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('lists 绿豆 as a ready Chinese voice and loads its pack with runtime files', async () => {
    const manager = new AiModelManager()
    const status = await manager.refresh()
    const pack = status.packs.find((item) => item.id === 'lvdou-zh-89kb')
    expect(pack).toMatchObject({
      engine: 'lvdou',
      lang: 'zh',
      phase: 'ready',
      license: { label: '仅限非商业', commercialUse: false },
    })
    expect(pack!.voices).toEqual([
      expect.objectContaining({
        id: 'lvdou',
        label: '绿豆',
        engine: 'lvdou',
        modelType: 'lvdou',
        sampleRate: 24000,
        packId: 'lvdou-zh-89kb',
      }),
    ])
    expect(pack!.totalBytes).toBe(139367 + 34339)

    expect(manager.selectVoice('lvdou')).toBe(true)
    expect(manager.getVoice('lvdou')).toMatchObject({ engine: 'lvdou', lang: 'zh' })
    // A Chinese-only engine has no compatible offline English voice.
    expect(manager.getEnglishVoice()).toBeNull()

    const config = await manager.loadPack('lvdou')
    expect(config).toMatchObject({
      engine: 'lvdou',
      lang: 'zh',
      packId: 'lvdou-zh-89kb',
      voiceId: 'lvdou',
      sampleRate: 24000,
      model: { type: 'lvdou', config: { model: 'lvdou.lvd', g2p: 'g2p-dict.zg2u' } },
    })
    expect(config.runtimeFiles?.map((file) => file.name)).toEqual(['lvdou.wasm', 'g2p.wasm'])
    expect(config.runtimeFiles?.every((file) => file.url.startsWith('http'))).toBe(true)
    expect(config.files.map((file) => file.name)).toEqual(['lvdou.lvd', 'g2p-dict.zg2u'])
    // 绿豆自带 G2P 模型，不携带应用读音覆盖表。
    expect(config.lexiconOverlay).toBeUndefined()
  })
})
