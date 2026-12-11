import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  SEAMLESS_UTTERANCE_RESET,
  SEAMLESS_UTTERANCE_RESET_RULES,
  UTTERANCE_RESET,
  WORD_BOUNDARY,
  overlayProtectedWords,
  preparePronunciationText,
} from '@/core/tts/pronunciationGuard'
// @ts-ignore -- dev-only ESM helpers have no type declarations
import { loadMatchaAssets, parseOverlay, readingAt } from '../scripts/lib/reading.mjs'
// @ts-ignore -- dev-only ESM helpers have no type declarations
import { loadFrontendSpeech, prepareFrontendSpeechText } from '../scripts/lib/frontendSpeech.mjs'

const root = process.cwd()
const overlayText = readFileSync(resolve(root, 'src/core/tts/polyphones.v1.txt'), 'utf8')
const overlay = parseOverlay(overlayText).entries as Map<string, string>
const POLICE_SENTENCE = '警方立刻从房间和行李上采集到毛发与指纹，竟与尸体的完全一致!'
const SOLUTION_SENTENCE = '验证别人的解法，就好像沿着别人开掘的道路前行，看上去简单，但实际并非如此。'

const JIE3_WORDS: Record<string, string> = {
  解法: 'jie3 fa3',
  解体: 'jie3 ti3',
  解渴: 'jie3 ke3',
  解暑: 'jie3 shu3',
  解酒: 'jie3 jiu3',
  解码: 'jie3 ma3',
  解手: 'jie3 shou3',
  解甲: 'jie3 jia3',
  解表: 'jie3 biao3',
  解缆: 'jie3 lan3',
  解方程: 'jie3 fang1 cheng2',
  解压: 'jie3 ya1',
  解绑: 'jie3 bang3',
  解锁: 'jie3 suo3',
  解谜题: 'jie3 mi2 ti2',
}

describe('2026-11-29 第十三轮：警方 / 立刻 / 解法', () => {
  it('未收录的「警方」整词命中，并用词尾完成边界保护第二音节', async () => {
    const assets = await loadMatchaAssets()
    expect(overlay.get('警方')).toBe('jing3 fang1 "')
    expect(overlayProtectedWords(overlayText)).toContain('警方')
    expect(readingAt(POLICE_SENTENCE, '方', 1, assets.effective)).toEqual({
      word: '警方', phone: 'fang1', fallback: false,
    })
  })

  it('「立刻」去掉静音边界，长句词内无缝且短句不拆', async () => {
    const assets = await loadMatchaAssets()
    const frontend = await loadFrontendSpeech()
    expect(overlay.get('立刻')).toBe('li4 ke4')
    expect(SEAMLESS_UTTERANCE_RESET_RULES).toContainEqual({ word: '立刻', after: 1 })
    const prepared = prepareFrontendSpeechText(POLICE_SENTENCE, overlayText, frontend).speechText
    expect(prepared).toContain(`${WORD_BOUNDARY}立${SEAMLESS_UTTERANCE_RESET}刻`)
    // One-Han lead must not split inside 立刻: 立 would become a swallowed tail.
    const short = prepareFrontendSpeechText('你立刻就会明白。', overlayText, frontend).speechText
    expect(short).not.toContain(`立${SEAMLESS_UTTERANCE_RESET}刻`)
    expect(prepared).not.toContain(UTTERANCE_RESET)
    expect(preparePronunciationText(prepared, overlayProtectedWords(overlayText))).toBe(prepared)
    expect(readingAt(POLICE_SENTENCE, '立', 1, assets.effective).phone).toBe('li4')
    expect(readingAt(POLICE_SENTENCE, '刻', 1, assets.effective).phone).toBe('ke4')
  })

  it('「解」的普通 jiě 词族一次纠正，完整反馈句读 jiě', async () => {
    const assets = await loadMatchaAssets()
    const frontend = await loadFrontendSpeech()
    for (const [word, reading] of Object.entries(JIE3_WORDS)) {
      expect(overlay.get(word), word).toBe(reading)
      expect(readingAt(`${word}。`, '解', 1, assets.effective).phone, word).toBe('jie3')
    }
    const prepared = prepareFrontendSpeechText(SOLUTION_SENTENCE, overlayText, frontend).speechText
    expect(prepared).toContain(`${WORD_BOUNDARY}解法`)
    expect(readingAt(SOLUTION_SENTENCE, '解', 1, assets.effective)).toEqual({
      word: '解法', phone: 'jie3', fallback: false,
    })
  })

  it('jiè / xiè 的既有语境不被 jiě 词族误伤', async () => {
    const assets = await loadMatchaAssets()
    for (const [phrase, phone] of [
      ['押解犯人。', 'jie4'],
      ['解送嫌疑人。', 'jie4'],
      ['解款启程。', 'jie4'],
      ['解差出发。', 'jie4'],
      ['解元中举。', 'jie4'],
      ['浑身解数。', 'xie4'],
      ['姓解的人。', 'xie4'],
      ['解巡捕来了。', 'xie4'],
      ['解池湖水。', 'xie4'],
    ] as const) {
      expect(readingAt(phrase, '解', 1, assets.effective).phone, phrase).toBe(phone)
    }
  })
})
