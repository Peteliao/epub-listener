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
  面壁者: 'mian4 bi4 zhe3',
  药剂师: 'yao4 ji4 shi1',
  药袋: 'yao4 dai4',
  各国: 'ge4 guo2',
  行李箱: 'xing2 li3 xiang1',
  行星: 'xing2 xing1',
  行为: 'xing2 wei2',
  进行: 'jin4 xing2',
  执行: 'zhi2 xing2',
  行业: 'hang2 ye4',
  长长: 'chang2 chang2',
  和他: 'he2 ta1',
  和你: 'he2 ni3',
  和面部: 'he2 mian4 bu4',
  和一只: 'he2 yi4 zhi1',
  一只: 'yi4 zhi1',
  和一行: 'he2 yi4 hang2',
  和一般: 'he2 yi4 ban1',
  和一部分: 'he2 yi2 bu4 fen4',
  和一次: 'he2 yi2 ci4',
  和一致: 'he2 yi2 zhi4',
  和下层: 'he2 xia4 ceng2',
  一行: 'yi4 hang2',
  一行人: 'yi4 xing2 ren2',
  一行队伍: 'yi4 xing2 dui4 wu3',
  三人同行: 'san1 ren2 tong2 xing2',
  同行: 'tong2 hang2',
  同行者: 'tong2 xing2 zhe3',
  内行: 'nei4 hang2',
  在行: 'zai4 hang2',
  较长: 'jiao4 chang2',
  段长达: 'duan4 chang2 da2',
  段长短: 'duan4 chang2 duan3',
  长戟: 'chang2 ji3',
  一重: 'yi4 chong2',
  四重: 'si4 chong2',
  多重: 'duo1 chong2',
  多重要: 'duo1 zhong4 yao4',
  格栅: 'ge2 shan1',
  匱乏: 'kui4 fa2',
  藉此: 'jie4 ci3',
  弹指: 'tan2 zhi3',
  拨弹: 'bo1 tan2',
  弹出: 'tan2 chu1',
  信佛: 'xin4 fo2',
  佛语: 'fo2 yu3',
  两只: 'liang3 zhi1',
  这只: 'zhe4 zhi1',
  每只: 'mei3 zhi1',
  另一只: 'ling4 yi4 zhi1',
  这只是: 'zhe4 zhi3 shi4',
  这只是一: 'zhe4 zhi1 shi4 yi2',
  那只是: 'na4 zhi3 shi4',
  那只是一: 'na4 zhi1 shi4 yi2',
  每只是: 'mei3 zhi3 shi4',
  每只是一: 'mei3 zhi1 shi4 yi2',
  哪只: 'na3 zhi1',
  哪只是: 'na3 zhi3 shi4',
  哪只是一: 'na3 zhi1 shi4 yi2',
  这幢: 'zhe4 zhuang4',
  每幢: 'mei3 zhuang4',
  问卷: 'wen4 juan4',
  咆哮: 'pao2 xiao4',
  山脊: 'shan1 ji3',
  尽我所能: 'jin4 wo3 suo3 neng2',
  用尽: 'yong4 jin4',
  尽力: 'jin4 li4',
  相框: 'xiang4 kuang4',
  框架: 'kuang4 jia4',
  当天: 'dang1 tian1',
  当晚: 'dang1 wan3',
  当夜: 'dang1 ye4',
  应该: 'ying1 gai1',
  分子式: 'fen1 zi3 shi4',
  一分子: 'yi4 fen1 zi3',
  恐怖分子: 'kong3 bu4 fen1 zi3',
  积极分子: 'ji1 ji2 fen1 zi3',
  逮捕: 'dai4 bu3',
  空格: 'kong4 ge2',
  夹克: 'jia1 ke4',
  提供: 'ti2 gong4',
  文件夹: 'wen2 jian4 jia1',
  少不了: 'shao3 bu4 liao3',
  转盘: 'zhuan4 pan2',
  转动: 'zhuan3 dong4',
  运转: 'yun4 zhuan4',
  散户: 'san3 hu4',
  甚于: 'shen4 yu2',
  企划: 'qi3 hua4',
  等离子体: 'deng3 li2 zi3 ti3',
  相扑: 'xiang1 pu1',
  眩晕: 'xuan4 yun4',
  抛撒: 'pao1 sa3',
  小数点: 'xiao3 shu4 dian3',
  果干: 'guo3 gan1',
  大汗淋漓: 'da4 han4 lin2 li2',
  婚丧喜庆: 'hun1 sang4 xi3 qing4',
  惨不忍睹: 'can3 bu4 ren3 du3',
  皮包骨头: 'pi2 bao1 gu3 tou',
  挨打: 'ai1 da3',
  作弄: 'zuo4 nong4',
  与世无争: 'yu3 shi4 wu2 zheng1',
  虎头虎脑: 'hu3 tou2 hu2 nao3',
  辗转: 'zhan3 zhuan3',
  认为: 'ren4 wei2',
  認為: 'ren4 wei2',
  稱為: 'cheng1 wei2',
  作為: 'zuo4 wei2',
  成為: 'cheng2 wei2',
  處理: 'chu2 li3',
  獨處: 'du2 chu3',
  處境: 'chu3 jing4',
  間接: 'jian4 jie1',
  間諜: 'jian4 die2',
  業績: 'ye4 ji4',
  成績: 'cheng2 ji4',
  長度: 'chang2 du4',
  較長: 'jiao4 chang2',
  轉盤: 'zhuan4 pan2',
  轉動: 'zhuan3 dong4',
  運轉: 'yun4 zhuan4',
  問卷: 'wen4 juan4',
  眩暈: 'xuan4 yun4',
  果乾: 'guo3 gan1',
  虎頭虎腦: 'hu3 tou2 hu2 nao3',
  盡我所能: 'jin4 wo3 suo3 neng2',
  彈指: 'tan2 zhi3',
}

const runtimeAssets = Promise.all([loadMatchaAssets(runtimeOverlayText), loadFrontendSpeech()])

async function runtimePhones(sentence: string): Promise<string[]> {
  const [assets, frontend] = await runtimeAssets
  const prepared = prepareFrontendSpeechText(sentence, runtimeOverlayText, frontend)
  return planTokenStream(prepared.speechText, assets).tokens.filter((token: string) => !NON_PHONE.has(token))
}

async function expectPhones(sentence: string, expected: string[]): Promise<void> {
  const phones = await runtimePhones(sentence)
  expect(phones.join(' '), sentence).toContain(expected.join(' '))
}

describe('2026-11-29 第十五轮：多书词族发音回归', () => {
  it('用覆盖表和真实前端钉住词族，而不是单个句子', async () => {
    const protectedWords = overlayProtectedWords(overlayText)
    for (const [word, reading] of Object.entries(FAMILIES)) {
      expect(overlay.get(word), word).toBe(reading)
      if (Array.from(word).length <= 6) expect(protectedWords, word).toContain(word)
    }

    const frontend = (await runtimeAssets)[1]
    for (const [sentence, word] of [
      ['太空军和面壁者', '面壁者'],
      ['植物学家和药剂师', '药剂师'],
      ['眼镜和药袋', '药袋'],
      ['在行星上', '行星'],
      ['人们在行李箱里', '行李箱'],
      ['在行为上', '行为'],
      ['她无声地和他坐在一起', '和他'],
      ['一道长长的沟槽', '长长'],
    ] as const) {
      const prepared = prepareFrontendSpeechText(sentence, runtimeOverlayText, frontend)
      expect(prepared.speechText, sentence).toContain(`${WORD_BOUNDARY}${word}`)
    }
  })

  it('右侧整词保护阻止和面、和药、国都、在行、道长和地和抢词', async () => {
    await expectPhones('太空军和面壁者', ['he2', 'mian4', 'bi4', 'zhe3'])
    await expectPhones('植物学家和药剂师', ['he2', 'yao4', 'ji4', 'shi1'])
    await expectPhones('眼镜和药袋', ['he2', 'yao4', 'dai4'])
    await expectPhones('各国都注意到', ['ge4', 'guo2', 'dou1'])
    await expectPhones('在行星上', ['zai4', 'xing2', 'xing1'])
    await expectPhones('人们在行李箱里', ['zai4', 'xing2', 'li3', 'xiang1'])
    await expectPhones('在行为上', ['zai4', 'xing2', 'wei2'])
    await expectPhones('在行动上', ['zai4', 'xing2', 'dong4'])
    await expectPhones('在执行任务', ['zai4', 'zhi2', 'xing2'])
    await expectPhones('她无声地和他坐在一起', ['de', 'he2', 'ta1'])
    // The audit mirror now follows the production worker's pinyin-pro context:
    // 一 before a fourth tone is yi2, even inside this protected phrase.
    await expectPhones('一道长长的沟槽', ['yi2', 'dao4', 'chang2', 'chang2'])
  })

  it('和+一 与 指示词+只 的歧义家族保留两种语义', async () => {
    await expectPhones('和一只狗', ['he2', 'yi4', 'zhi1', 'gou3'])
    await expectPhones('和一行文字', ['he2', 'yi4', 'hang2', 'wen2', 'zi4'])
    await expectPhones('和一般', ['he2', 'yi4', 'ban1'])
    await expectPhones('和一部分', ['he2', 'yi2', 'bu4', 'fen4'])
    await expectPhones('和一次', ['he2', 'yi2', 'ci4'])
    await expectPhones('和一致', ['he2', 'yi2', 'zhi4'])
    await expectPhones('这只猫', ['zhe4', 'zhi1', 'mao1'])
    await expectPhones('这只是理由', ['zhe4', 'zhi3', 'shi4', 'li3', 'you2'])
    await expectPhones('这只是一部分', ['zhe4', 'zhi1', 'shi4', 'yi2', 'bu4', 'fen4'])
    await expectPhones('那只是理由', ['na4', 'zhi3', 'shi4'])
    await expectPhones('那只是一部分', ['na4', 'zhi1', 'shi4', 'yi2'])
    await expectPhones('每只猫', ['mei3', 'zhi1', 'mao1'])
    await expectPhones('每只是理由', ['mei3', 'zhi3', 'shi4'])
    await expectPhones('每只是一部分', ['mei3', 'zhi1', 'shi4', 'yi2'])
    await expectPhones('哪只猫', ['na3', 'zhi1', 'mao1'])
    await expectPhones('哪只是理由', ['na3', 'zhi3', 'shi4'])
    await expectPhones('哪只是一部分', ['na3', 'zhi1', 'shi4', 'yi2'])
    await expectPhones('前面部分', ['qian2', 'mian4', 'bu4', 'fen4'])
    await expectPhones('后面部分', ['hou4', 'mian4', 'bu4', 'fen4'])
    await expectPhones('和面部', ['he2', 'mian4', 'bu4'])
    await expectPhones('在进行调查', ['zai4', 'jin4', 'xing2', 'diao4', 'cha2'])
    await expectPhones('进行赏罚', ['jin4', 'xing2', 'shang3', 'fa2'])
  })

  it('行、长、重、弹、佛、只、幢、尽和框按语义区分相反义项', async () => {
    await expectPhones('第一行文字', ['di4', 'yi1', 'hang2', 'wen2', 'zi4'])
    await expectPhones('一行人经过', ['yi4', 'xing2', 'ren2'])
    await expectPhones('三人同行', ['san1', 'ren2', 'tong2', 'xing2'])
    await expectPhones('同行竞争', ['tong2', 'hang2', 'jing4', 'zheng1'])
    await expectPhones('他是内行', ['nei4', 'hang2'])
    await expectPhones('这件事他在行', ['zai4', 'hang2'])
    await expectPhones('时间较长', ['jiao4', 'chang2'])
    await expectPhones('段长达三分钟', ['duan4', 'chang2', 'da2'])
    await expectPhones('他渐渐长高', ['zhang3', 'gao1'])
    await expectPhones('一重又一重', ['yi4', 'chong2', 'you4', 'yi4', 'chong2'])
    await expectPhones('重视这个问题', ['zhong4', 'shi4'])
    await expectPhones('这件事多重要', ['duo1', 'zhong4', 'yao4'])
    await expectPhones('弹指之间', ['tan2', 'zhi3'])
    await expectPhones('子弹飞来', ['zi3', 'dan4'])
    await expectPhones('信佛的人', ['xin4', 'fo2'])
    await expectPhones('仿佛看见', ['fang3', 'fu2'])
    await expectPhones('只有两只猫', ['zhi2', 'you3', 'liang3', 'zhi1'])
    await expectPhones('这幢大楼', ['zhe4', 'zhuang4'])
    await expectPhones('经幢古迹', ['jing1', 'chuang2'])
    await expectPhones('尽力而为', ['jin4', 'li4'])
    await expectPhones('尽可能', ['jin2', 'ke3', 'neng2'])
    await expectPhones('相框里的照片', ['xiang4', 'kuang4'])
  })

  it('普通词与固定词组的确认声调错误按词族修复', async () => {
    for (const [sentence, phones] of [
      ['当天出发', ['dang1', 'tian1']],
      ['当晚出发', ['dang1', 'wan3']],
      ['当夜出发', ['dang1', 'ye4']],
      ['应该出发', ['ying1', 'gai1']],
      ['分子式', ['fen1', 'zi3', 'shi4']],
      ['一分子', ['yi4', 'fen1', 'zi3']],
      ['恐怖分子', ['kong3', 'bu4', 'fen1', 'zi3']],
      ['积极分子', ['ji1', 'ji2', 'fen1', 'zi3']],
      ['逮捕嫌疑人', ['dai4', 'bu3']],
      ['空格键', ['kong4', 'ge2']],
      ['夹克衫', ['jia1', 'ke4', 'shan1']],
      ['提供帮助', ['ti2', 'gong4']],
      ['文件夹', ['wen2', 'jian4', 'jia1']],
      ['少不了困难', ['shao3', 'bu4', 'liao3']],
      ['转盘', ['zhuan4', 'pan2']],
      ['转动', ['zhuan3', 'dong4']],
      ['运转', ['yun4', 'zhuan4']],
      ['散户', ['san3', 'hu4']],
      ['甚于', ['shen4', 'yu2']],
      ['企划', ['qi3', 'hua4']],
      ['等离子体', ['deng3', 'li2', 'zi3', 'ti3']],
      ['相扑', ['xiang1', 'pu1']],
      ['眩晕', ['xuan4', 'yun4']],
      ['抛撒', ['pao1', 'sa3']],
      ['小数点', ['xiao3', 'shu4', 'dian3']],
      ['果干', ['guo3', 'gan1']],
      ['大汗淋漓', ['da4', 'han4', 'lin2', 'li2']],
      ['婚丧喜庆', ['hun1', 'sang4', 'xi3', 'qing4']],
      ['惨不忍睹', ['can3', 'bu4', 'ren3', 'du3']],
      ['皮包骨头', ['pi2', 'bao1', 'gu3', 'tou']],
      ['挨打', ['ai1', 'da3']],
      ['作弄', ['zuo4', 'nong4']],
      ['与世无争', ['yu3', 'shi4', 'wu2', 'zheng1']],
      ['虎头虎脑', ['hu3', 'tou2', 'hu2', 'nao3']],
      ['辗转', ['zhan3', 'zhuan3']],
    ] as const) {
      await expectPhones(sentence, [...phones])
    }
  })

  it('格栅、匮乏、藉此、问卷、咆哮、山脊与量词家族覆盖普通遗漏', async () => {
    await expectPhones('格栅', ['ge2', 'shan1'])
    await expectPhones('匱乏', ['kui4', 'fa2'])
    await expectPhones('藉此', ['jie4', 'ci3'])
    await expectPhones('问卷', ['wen4', 'juan4'])
    await expectPhones('咆哮', ['pao2', 'xiao4'])
    await expectPhones('山脊', ['shan1', 'ji3'])
    await expectPhones('燃尽', ['ran2', 'jin4'])
    await expectPhones('尽我所能', ['jin4', 'wo3', 'suo3', 'neng2'])
    await expectPhones('用尽', ['yong4', 'jin4'])
    await expectPhones('框架', ['kuang4', 'jia4'])
  })

  it('繁体书按同一语义族修复，同时保留為目的、好處和時間等相反义项', async () => {
    await expectPhones('认为', ['ren4', 'wei2'])
    await expectPhones('認為', ['ren4', 'wei2'])
    await expectPhones('稱為', ['cheng1', 'wei2'])
    await expectPhones('作為', ['zuo4', 'wei2'])
    await expectPhones('成為', ['cheng2', 'wei2'])
    await expectPhones('行為', ['xing2', 'wei2'])
    await expectPhones('為了目標', ['wei4', 'le', 'mu4', 'biao1'])
    await expectPhones('處理', ['chu2', 'li3'])
    await expectPhones('獨處', ['du2', 'chu3'])
    await expectPhones('處境', ['chu3', 'jing4'])
    await expectPhones('好處', ['hao3', 'chu4'])
    await expectPhones('間接', ['jian4', 'jie1'])
    await expectPhones('間諜', ['jian4', 'die2'])
    await expectPhones('時間', ['shi2', 'jian1'])
    await expectPhones('業績', ['ye4', 'ji4'])
    await expectPhones('成績', ['cheng2', 'ji4'])
    await expectPhones('長度', ['chang2', 'du4'])
    await expectPhones('轉盤', ['zhuan4', 'pan2'])
    await expectPhones('轉動', ['zhuan3', 'dong4'])
    await expectPhones('運轉', ['yun4', 'zhuan4'])
    await expectPhones('問卷', ['wen4', 'juan4'])
    await expectPhones('眩暈', ['xuan4', 'yun4'])
    await expectPhones('果乾', ['guo3', 'gan1'])
    await expectPhones('虎頭虎腦', ['hu3', 'tou2', 'hu2', 'nao3'])
    await expectPhones('盡我所能', ['jin4', 'wo3', 'suo3', 'neng2'])
    await expectPhones('彈指', ['tan2', 'zhi3'])
  })

  it('三声连读与既有正确义项不回退', async () => {
    await expectPhones('所有', ['suo2', 'you3'])
    await expectPhones('只有', ['zhi2', 'you3'])
    await expectPhones('处理', ['chu2', 'li3'])
    await expectPhones('给予', ['ji2', 'yu3'])
    await expectPhones('美好', ['mei2', 'hao3'])
    await expectPhones('组长', ['zu2', 'zhang3'])
    await expectPhones('当作', ['dang4', 'zuo4'])
    await expectPhones('重视', ['zhong4', 'shi4'])
    await expectPhones('仿佛', ['fang3', 'fu2'])
    await expectPhones('内行', ['nei4', 'hang2'])
    await expectPhones('经幢', ['jing1', 'chuang2'])
    await expectPhones('运转', ['yun4', 'zhuan4'])
    await expectPhones('尽可能', ['jin2', 'ke3', 'neng2'])
  })
})
