import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DEFAULT_SETTINGS } from '../src/types'

const root = resolve(import.meta.dirname, '..')
const manifest = JSON.parse(
  readFileSync(resolve(root, 'public/models/manifest.json'), 'utf8'),
) as {
  miliRuntime?: {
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
    license: { label: string; commercialUse: boolean }
    totalBytes: number
    model: { type: string; config: Record<string, string | number>; warmupText?: string }
    voices: Array<{
      id: string
      label: string
      speakerId: number
      sampleRate: number
      lang?: string
      file?: string
      pairId?: string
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

describe('mili 轻量音色包（林溪 / 苏晴 / 陆川）', () => {
  const pack = manifest.packs.find((item) => item.id === 'mili-zh-suqing')!
  const zhVoices = pack.voices.filter((voice) => voice.lang === 'zh')
  const enVoices = pack.voices.filter((voice) => voice.lang === 'en')

  it('defaults new installs to 林溪 and keeps the other two as manual choices', () => {
    expect(DEFAULT_SETTINGS.aiVoiceId).toBe('mili-linxi')
    expect(pack).toMatchObject({
      engine: 'mili',
      lang: 'bi',
      name: 'mili 轻量',
      license: { label: 'Apache-2.0', commercialUse: true },
      model: {
        type: 'mili',
        config: { yomi: 'yomi.gguf', trunk: 'trunk.gguf', voice: 'linxi.film.gguf' },
      },
    })
    expect(zhVoices.map((voice) => voice.id)).toEqual([
      'mili-linxi',
      'mili-suqing',
      'mili-luchuan',
    ])
    expect(zhVoices.map((voice) => voice.label)).toEqual(['林溪', '苏晴', '陆川'])
    // The first Chinese voice is the one the download button falls back to.
    expect(zhVoices[0]!.id).toBe(DEFAULT_SETTINGS.aiVoiceId)
    for (const voice of pack.voices) {
      expect(voice).toMatchObject({ speakerId: 0, sampleRate: 24000 })
    }
  })

  it('maps each voice to its FiLM adapter and pairs English with the same timbre', () => {
    expect(enVoices.map((voice) => voice.id)).toEqual([
      'mili-linxi-en',
      'mili-suqing-en',
      'mili-luchuan-en',
    ])
    for (const zh of zhVoices) {
      const en = enVoices.find((voice) => voice.pairId === zh.id)
      expect(en, `missing English line for ${zh.id}`).toBeDefined()
      expect(en!.label).toBe(zh.label)
      expect(en!.file).toBe(zh.file)
      expect(zh.file).toMatch(/\.film\.gguf$/)
      expect(pack.files.some((file) => file.name === zh.file)).toBe(true)
    }
  })

  it('ships three light adapters plus the shared trunk and yomi model', () => {
    expect(pack.files.map((file) => file.name)).toEqual([
      'yomi.gguf',
      'trunk.gguf',
      'linxi.film.gguf',
      'suqing.film.gguf',
      'luchuan.film.gguf',
    ])
    expect(pack.version).toBe('2026.12.31')
    expect(pack.files.reduce((sum, file) => sum + file.bytes, 0)).toBe(pack.totalBytes)
    expect(pack.totalBytes).toBe(7423712)
    expect(pack.totalBytes).toBeLessThan(8 * 1024 * 1024)
    for (const file of pack.files) checkFile(file)
  })

  it('declares the shared mili runtime with verifiable wasm + glue files', () => {
    expect(manifest.miliRuntime?.version).toBe('mili-tts-zh-en-v0.3.5-simd-1')
    expect(manifest.miliRuntime?.files).toEqual([
      expect.objectContaining({ name: 'glue', bytes: 27286 }),
      expect.objectContaining({ name: 'wasm', bytes: 4708923 }),
    ])
    expect(manifest.miliRuntime?.bytes).toBe(4736209)
    expect(manifest.miliRuntime?.bytes).toBe(
      manifest.miliRuntime!.files.reduce((sum, file) => sum + file.bytes, 0),
    )
    for (const file of manifest.miliRuntime!.files) checkFile(file)
  })

  it('keeps 山岚 as the first pack so existing voice ids remain stable', () => {
    expect(manifest.packs[0]!.id).toBe('matcha-icefall-zh-baker')
    expect(manifest.packs.some((item) => item.voices.some((v) => v.id === 'shanlan'))).toBe(true)
    expect(new Set(manifest.packs.map((item) => item.id)).size).toBe(manifest.packs.length)
    const voiceIds = manifest.packs.flatMap((item) => item.voices.map((v) => v.id))
    expect(new Set(voiceIds).size).toBe(voiceIds.length)
  })
})
