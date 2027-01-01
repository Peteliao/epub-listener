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

describe('mili 轻量音色包（苏晴）', () => {
  const pack = manifest.packs.find((item) => item.id === 'mili-zh-suqing')!

  it('is the default offline lightweight voice on new installs', () => {
    expect(DEFAULT_SETTINGS.aiVoiceId).toBe('mili-suqing')
    expect(pack).toMatchObject({
      engine: 'mili',
      lang: 'bi',
      name: '苏晴 · 轻量',
      license: { label: 'Apache-2.0', commercialUse: true },
      model: {
        type: 'mili',
        config: { yomi: 'yomi.gguf', trunk: 'trunk.gguf', voice: 'suqing.film.gguf' },
      },
    })
    expect(pack.voices).toEqual([
      expect.objectContaining({
        id: 'mili-suqing',
        lang: 'zh',
        label: '苏晴',
        speakerId: 0,
        sampleRate: 24000,
      }),
      expect.objectContaining({
        id: 'mili-suqing-en',
        lang: 'en',
        label: '苏晴',
        speakerId: 0,
        sampleRate: 24000,
      }),
    ])
  })

  it('offers English through the same Suqing pack without extra downloads', () => {
    const english = pack.voices.find((voice) => voice.id === 'mili-suqing-en')!
    expect(english.lang).toBe('en')
    expect(english.label).toBe(pack.voices.find((voice) => voice.id === 'mili-suqing')!.label)
    expect(DEFAULT_SETTINGS.englishAi).toBe(true)
  })

  it('ships only Suqing plus the shared yomi model and keeps the pack small', () => {
    expect(pack.files.map((file) => file.name)).toEqual([
      'yomi.gguf',
      'trunk.gguf',
      'suqing.film.gguf',
    ])
    expect(pack.version).toBe('2026.12.31')
    expect(pack.files.reduce((sum, file) => sum + file.bytes, 0)).toBe(pack.totalBytes)
    expect(pack.totalBytes).toBeLessThan(8 * 1024 * 1024)
    for (const file of pack.files) checkFile(file)
  })

  it('declares the shared mili runtime with verifiable wasm + glue files', () => {
    expect(manifest.miliRuntime?.files).toEqual([
      expect.objectContaining({ name: 'glue' }),
      expect.objectContaining({ name: 'wasm' }),
    ])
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
