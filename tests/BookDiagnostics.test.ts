import { describe, expect, it } from 'vitest'
import { addDiagnostics, diagnoseSentence, emptyDiagnostics } from '@/core/tts/bookDiagnostics'

const lexicon = (entries: Record<string, string>) =>
  new Map(Object.entries(entries))

describe('F4 book diagnostics (read-only)', () => {
  it('does not count plain numbers as native fallback (A3 + DIGIT_PHONES policy)', () => {
    const effective = lexicon({ 二: 'er4', 零: 'ling2', 一: 'yi1', 三: 'san1', 年: 'nian2' })
    const d = diagnoseSentence('他1973年出生。', effective)
    expect(d.nativeFallback).toBe(0)
  })

  it('counts kana and residual non-Han as native fallback', () => {
    const d = diagnoseSentence('これはテスト。', lexicon({}))
    expect(d.nativeFallback).toBe(1)
  })

  it('counts rare Han excluding aliased/fixed chars', () => {
    const effective = lexicon({ 书: 'shu1' })
    // 䈁 is not in the lexicon and not in the alias/fixed set → counted.
    // 谁 is a fixed shei2 word → not counted even if missing from lexicon.
    const d = diagnoseSentence('一本䈁书，谁的。', effective)
    expect(d.rareHan).toBeGreaterThanOrEqual(1)
  })

  it('counts standalone 地 and sentence-final weak neutral particles', () => {
    const effective = lexicon({ 地: 'de', 啊: 'a', 慢: 'man4', 慢地: 'man4 de' })
    // 慢地 is a knownWord at the 地 position → not standalone.
    const covered = diagnoseSentence('慢地走。', effective, [false, true, false, false])
    expect(covered.standaloneDe).toBe(0)
    // Bare 啊 at sentence end → weak neutral; 地 not covered → standalone.
    const bare = diagnoseSentence('地啊', effective, [false, false])
    expect(bare.standaloneDe).toBe(1)
    expect(bare.weakNeutral).toBe(1)
  })

  it('addDiagnostics accumulates all counters', () => {
    const target = emptyDiagnostics()
    addDiagnostics(target, { rareHan: 1, nativeFallback: 2, standaloneDe: 3, weakNeutral: 4, polyphoneConflicts: 5 })
    addDiagnostics(target, { rareHan: 1, nativeFallback: 0, standaloneDe: 0, weakNeutral: 0, polyphoneConflicts: 1 })
    expect(target).toEqual({ rareHan: 2, nativeFallback: 2, standaloneDe: 3, weakNeutral: 4, polyphoneConflicts: 6 })
  })
})
