import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { WORD_BOUNDARY, overlayProtectedWords } from '@/core/tts/pronunciationGuard'
// @ts-ignore -- dev-only ESM helpers have no type declarations
import { loadMatchaAssets, parseOverlay } from '../scripts/lib/reading.mjs'
// @ts-ignore -- dev-only ESM helpers have no type declarations
import { loadFrontendSpeech, prepareFrontendSpeechText } from '../scripts/lib/frontendSpeech.mjs'
// @ts-ignore -- dev-only ESM helpers have no type declarations
import { planTokenStream } from '../scripts/lib/acousticCases.mjs'

const root = process.cwd()
const overlayText = readFileSync(resolve(root, 'src/core/tts/polyphones.v1.txt'), 'utf8')
const phraseText = readFileSync(resolve(root, 'src/core/tts/phraseReadings.v1.txt'), 'utf8')
const runtimeOverlayText = `${phraseText}\n${overlayText}`
const overlay = parseOverlay(overlayText).entries as Map<string, string>
const NON_PHONE = new Set(['"', ',', '.', '!', '?', ';', ':', '_'])

const FAMILIES: Record<string, string> = {
  啜: 'chuo4',
  颇: 'po1',
  哪个: 'na3 ge4',
  供述: 'gong4 shu4',
  供出: 'gong4 chu1',
  倒不: 'dao3 bu4',
  倒也: 'dao2 ye3',
  倒不是: 'dao3 bu2 shi4',
  倒像: 'dao3 xiang4',
  另当别论: 'ling4 dang1 bie2 lun4',
  当一回事: 'dang1 yi2 hui2 shi4',
  不当一回事: 'bu2 dang1 yi2 hui2 shi4',
  一回: 'yi2 hui2',
  一回答: 'yi2 hui2 da2',
  了如指掌: 'liao3 ru2 zhi3 zhang3',
  一通: 'yi4 tong1',
  第一通: 'di4 yi1 tong1',
  分专业: 'fen1 zhuan1 ye4',
  一饮而尽: 'yi4 yin3 er2 jin4',
  尽可能: 'jin2 ke3 neng2',
  看似: 'kan4 si4',
  似早已: 'si4 zao3 yi3',
  似已: 'si4 yi3',
  剥下: 'bao1 xia4',
  剥开: 'bao1 kai1',
  调配: 'tiao2 pei4',
  寻思: 'xun2 si1',
  弹烟灰: 'tan2 yan1 hui1',
  弹灰: 'tan2 hui1',
  弹去: 'tan2 qu4',
  弹掉: 'tan2 diao4',
  吸着: 'xi1 zhe',
  不干净: 'bu2 gan1 jing4',
  不干燥: 'bu2 gan1 zao4',
  不干爽: 'bu2 gan1 shuang3',
  不干不净: 'bu2 gan1 bu4 jing4',
  干一杯: 'gan1 yi4 bei1',
  泄露: 'xie4 lu4',
  道馆: 'dao4 guan3',
  仔仔细细: 'zi2 zi3 xi4 xi4',
  一幢: 'yi2 zhuang4',
  一斗: 'yi4 dou3',
  两斗: 'liang2 dou3',
  三斗: 'san1 dou3',
  几斗: 'ji2 dou3',
  东摇西晃: 'dong1 yao2 xi1 huang4',
  撇嘴: 'pie3 zui3',
  影片: 'ying3 pian4',
  脏脏的: 'zang1 zang1 de',
  闷哼: 'men1 heng1',
  二十多载: 'er4 shi2 duo1 zai3',
  门把: 'men2 ba3',
}

const runtimeAssets = Promise.all([loadMatchaAssets(runtimeOverlayText), loadFrontendSpeech()])

async function runtimePhones(sentence: string): Promise<string[]> {
  const [assets, frontend] = await runtimeAssets
  const prepared = prepareFrontendSpeechText(sentence, runtimeOverlayText, frontend)
  return planTokenStream(prepared.speechText, assets).tokens.filter((token: string) => !NON_PHONE.has(token))
}

async function expectPhones(sentence: string, expected: string[]) {
  const phones = await runtimePhones(sentence)
  const joined = phones.join(' ')
  expect(joined, sentence).toContain(expected.join(' '))
}

describe('2026-11-29 第十四轮：测试 EPUB 整书词族修复', () => {
  it('覆盖表按词族一次钉住确认误读', () => {
    const protectedWords = overlayProtectedWords(overlayText)
    for (const [word, reading] of Object.entries(FAMILIES)) {
      expect(overlay.get(word), word).toBe(reading)
      if (Array.from(word).length > 1) expect(protectedWords, word).toContain(word)
    }
  })

  it('最长匹配抢词由整词保护修复，不依赖专有上下文', async () => {
    const frontend = (await runtimeAssets)[1]
    for (const [sentence, word] of [
      ['才分专业。', '分专业'],
      ['开了间道馆。', '道馆'],
      ['他似早已知道。', '似早已'],
      ['先干一杯。', '干一杯'],
      ['他完全不当一回事。', '不当一回事'],
      ['靖子一回答。', '一回答'],
    ] as const) {
      const prepared = prepareFrontendSpeechText(sentence, runtimeOverlayText, frontend)
      expect(prepared.speechText, sentence).toContain(`${WORD_BOUNDARY}${word}`)
    }
    await expectPhones('才分专业。', ['fen1', 'zhuan1', 'ye4'])
    await expectPhones('开了间道馆。', ['jian1', 'dao4', 'guan3'])
    await expectPhones('他似早已知道。', ['si4', 'zao3', 'yi3'])
    await expectPhones('先干一杯。', ['gan1', 'yi4', 'bei1'])
    await expectPhones('他完全不当一回事。', ['bu2', 'dang1', 'yi2', 'hui2', 'shi4'])
  })

  it('普通问句、供述、倒置与固定成语读正确音素', async () => {
    await expectPhones('哪个学校？', ['na3', 'ge4'])
    await expectPhones('哪些学校？', ['na3', 'xie1'])
    await expectPhones('他供述了经过。', ['gong4', 'shu4'])
    await expectPhones('我倒不觉得。', ['dao3', 'bu4'])
    await expectPhones('倒也稀奇。', ['dao2', 'ye3'])
    await expectPhones('另当别论。', ['dang1', 'bie2', 'lun4'])
    await expectPhones('了如指掌。', ['liao3', 'ru2', 'zhi3', 'zhang3'])
    await expectPhones('第一通电话。', ['di4', 'yi1', 'tong1'])
    await expectPhones('靖子一回答。', ['yi2', 'hui2', 'da2'])
  })

  it('剥离、调配、啜饮与弹奏家族保留相反读音', async () => {
    await expectPhones('剥下衣服。', ['bao1', 'xia4'])
    await expectPhones('剥夺权利。', ['bo1', 'duo2'])
    await expectPhones('剥削劳动力。', ['bo1', 'xue1'])
    await expectPhones('调配颜料。', ['tiao2', 'pei4'])
    await expectPhones('强调纪律。', ['diao4', 'ji4'])
    await expectPhones('啜饮。', ['chuo4', 'yin3'])
    await expectPhones('啜泣。', ['chuo4', 'qi4'])
    await expectPhones('弹烟灰。', ['tan2', 'yan1', 'hui1'])
    await expectPhones('子弹。', ['zi3', 'dan4'])
  })

  it('干、尽、似、露、载等异读按语义家族区分', async () => {
    await expectPhones('不干净。', ['bu2', 'gan1', 'jing4'])
    await expectPhones('干咳。', ['gan1', 'ke2'])
    await expectPhones('他不干这活。', ['bu2', 'gan4'])
    await expectPhones('尽可能。', ['jin2', 'ke3', 'neng2'])
    await expectPhones('尽力而为。', ['jin4', 'li4', 'er2', 'wei2'])
    await expectPhones('看似平静。', ['si4', 'ping2', 'jing4'])
    await expectPhones('似乎平静。', ['si4', 'hu1'])
    await expectPhones('泄露。', ['xie4', 'lu4'])
    await expectPhones('泄漏。', ['xie4', 'lou4'])
    await expectPhones('二十多载。', ['zai3'])
    await expectPhones('下载。', ['xia4', 'zai4'])
  })

  it('量词、脏净、闷与把手家族不误伤其它义项', async () => {
    await expectPhones('仔仔细细。', ['zi2', 'zi3', 'xi4', 'xi4'])
    await expectPhones('一幢大楼。', ['yi2', 'zhuang4'])
    await expectPhones('经幢。', ['jing1', 'chuang2'])
    await expectPhones('一斗深。', ['yi4', 'dou3'])
    await expectPhones('战斗。', ['zhan4', 'dou4'])
    await expectPhones('东摇西晃。', ['huang4'])
    await expectPhones('一晃而过。', ['huang3'])
    await expectPhones('影片名。', ['ying3', 'pian4'])
    await expectPhones('脏脏的灰色。', ['zang1', 'zang1', 'de'])
    await expectPhones('内脏。', ['nei4', 'zang4'])
    await expectPhones('闷哼。', ['men1', 'heng1'])
    await expectPhones('烦闷。', ['fan2', 'men4'])
    await expectPhones('门把。', ['men2', 'ba3'])
    await expectPhones('吸着烟。', ['xi1', 'zhe'])
    await expectPhones('着色。', ['zhuo2', 'se4'])
  })

  it('三声连读的既有正确变调不回退成本调', async () => {
    await expectPhones('只有他知道。', ['zhi2', 'you3'])
    await expectPhones('只好算了。', ['zhi2', 'hao3'])
    await expectPhones('组长已经来了。', ['zu2', 'zhang3'])
    await expectPhones('当晚出发。', ['dang1', 'wan3'])
    await expectPhones('当天出发。', ['dang1', 'tian1'])
    await expectPhones('倒是如此。', ['dao4', 'shi4'])
    await expectPhones('供你参考。', ['gong1'])
    await expectPhones('安分守己。', ['fen4'])
  })
})
