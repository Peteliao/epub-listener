// @vitest-environment node
import { describe, expect, it } from 'vitest'
// @ts-ignore -- dev-only ESM helper has no type declarations
import { computeGateCacheKey, GATE_CACHE_INPUTS } from '../scripts/lib/gateCache.mjs'

describe('F1 gate cache key', () => {
  it('is a stable SHA-256 for the same inputs', () => {
    const a = computeGateCacheKey()
    const b = computeGateCacheKey()
    expect(a).toBe(b)
    expect(a).toMatch(/^[0-9a-f]{64}$/)
  })

  it('includes every critical input in the default list', () => {
    expect(GATE_CACHE_INPUTS).toContain('public/models/matcha-icefall-zh-baker/lexicon.v3.txt')
    expect(GATE_CACHE_INPUTS).toContain('public/models/matcha-icefall-zh-baker/tokens.txt')
    expect(GATE_CACHE_INPUTS).toContain('src/core/tts/polyphones.v1.txt')
    expect(GATE_CACHE_INPUTS).toContain('public/workers/sherpa-tts.worker.js')
    expect(GATE_CACHE_INPUTS).toContain('scripts/lib/workerG2p.mjs')
    expect(GATE_CACHE_INPUTS).toContain('src/core/tts/omissionCases.v1.jsonl')
    // Scoring / synthesis changes must invalidate the cache too.
    expect(GATE_CACHE_INPUTS).toContain('scripts/lib/matchaSynth.mjs')
    expect(GATE_CACHE_INPUTS).toContain('scripts/lib/acousticScoring.mjs')
    expect(GATE_CACHE_INPUTS).toContain('scripts/lib/wordFamily.mjs')
    expect(GATE_CACHE_INPUTS).toContain('scripts/lib/acousticCases.mjs')
  })

  it('changes when the input file list changes', () => {
    const base = computeGateCacheKey()
    const changed = computeGateCacheKey([...GATE_CACHE_INPUTS, 'package.json'])
    expect(changed).not.toBe(base)
  })

  it('changes when min_words_in_sentence changes', () => {
    const base = computeGateCacheKey(GATE_CACHE_INPUTS, 12)
    const changed = computeGateCacheKey(GATE_CACHE_INPUTS, 16)
    expect(changed).not.toBe(base)
  })

  it('distinguishes an existing file from a missing one', () => {
    const withLexicon = computeGateCacheKey(['public/models/matcha-icefall-zh-baker/lexicon.v3.txt'])
    const missing = computeGateCacheKey(['public/models/matcha-icefall-zh-baker/does-not-exist.txt'])
    expect(withLexicon).not.toBe(missing)
  })
})
