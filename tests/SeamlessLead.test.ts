import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import {
  SEAMLESS_UTTERANCE_RESET,
  SEAMLESS_UTTERANCE_RESET_RULES,
  WORD_BOUNDARY,
  applySeamlessUtteranceResets,
  overlayProtectedWords,
  preparePronunciationText,
} from '../src/core/tts/pronunciationGuard'

let mirrorApplySeamless: (text: string, rules: Array<{ word: string; after: number }>) => string

beforeAll(async () => {
  const mirror = await import('../scripts/lib/wordFamily.mjs') as any
  mirrorApplySeamless = mirror.applySeamlessUtteranceResets
})

const overlay = readFileSync(
  resolve(process.cwd(), 'src/core/tts/polyphones.v1.txt'),
  'utf8',
)
const SEAM = SEAMLESS_UTTERANCE_RESET
const BOUNDARY = WORD_BOUNDARY

function prepare(text: string): string {
  return preparePronunciationText(text, overlayProtectedWords(overlay))
}

describe('2026-12-09 「递给」词界外前置分段（方案 C）', () => {
  it('登记为 after=0 的词前无缝规则', () => {
    expect(SEAMLESS_UTTERANCE_RESET_RULES).toContainEqual({ word: '递给', after: 0 })
  })

  it('他把书递给了我。 → 书⟨U+2061⟩⟨U+200B⟩递给', () => {
    const prepared = prepare('他把书递给了我。')
    expect(prepared).toContain(`书${SEAM}${BOUNDARY}递给`)
    expect(prepared).toBe(`他把书${SEAM}${BOUNDARY}递给了我。`)
  })

  it('把饼递给笹垣。 → 饼⟨U+2061⟩⟨U+200B⟩递给', () => {
    expect(prepare('把饼递给笹垣。')).toContain(`饼${SEAM}${BOUNDARY}递给`)
  })

  it('护栏①：左侧分段不足 2 个汉字时不拆', () => {
    expect(prepare('请递给我。')).not.toContain(SEAM)
    expect(prepare('他递给我。')).not.toContain(SEAM)
    expect(prepare('递给我。')).not.toContain(SEAM)
    expect(prepare('他把书，递给了我。')).not.toContain(SEAM)
  })

  it('护栏②：传递/投递/邮寄/快递/呈递/转递/递交 不拆词', () => {
    for (const sentence of [
      '我传递给他。',
      '我投递给公司。',
      '我邮寄给他。',
      '我快递给他。',
      '我呈递给经理。',
      '我转递给同事。',
      '我把材料递交给他。',
    ]) {
      expect(prepare(sentence), sentence).not.toContain(SEAM)
    }
  })

  it('左侧恰好 2 个汉字时仍分段（把饼 | 递给）', () => {
    expect(prepare('把饼递给他。')).toContain(`饼${SEAM}${BOUNDARY}递给`)
  })

  it('幂等：已是分段文本再次处理不新增 U+2061', () => {
    const prepared = prepare('他把书递给了我。')
    expect(applySeamlessUtteranceResets(prepared)).toBe(prepared)
    expect(prepare(prepared)).toBe(prepared)
  })

  it('脚本镜像与产线护栏输出逐字一致', () => {
    const texts = [
      '他把书递给了我。',
      '把饼递给笹垣。',
      '我传递给他。',
      '请递给我。',
    ]
    for (const text of texts) {
      const guarded = prepare(text)
      expect(mirrorApplySeamless(guarded, [{ word: '递给', after: 0 }])).toBe(guarded)
    }
  })
})
