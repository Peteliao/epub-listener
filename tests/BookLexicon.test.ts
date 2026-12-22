import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  BOOK_LEXICON_VERSION,
  generateBookLexicon,
  MAX_BOOK_OVERLAY_ENTRIES,
  TRAINED_NEUTRAL_PHONES,
  type BookLexiconInput,
} from '@/core/tts/bookLexicon'

interface ManifestFile {
  name: string
  url: string
}

interface ManifestPack {
  id: string
  files: ManifestFile[]
  model: { config: Record<string, string> }
}

const root = process.cwd()
const manifest = JSON.parse(
  readFileSync(resolve(root, 'public/models/manifest.json'), 'utf8'),
) as { packs: ManifestPack[] }
const pack = manifest.packs.find((item) => item.id === 'matcha-icefall-zh-baker')!
const lexiconFile = pack.files.find(
  (file) => file.name === pack.model.config.lexicon,
)!
const tokensFile = pack.files.find((file) => file.name === 'tokens.txt')!

function readModelFile(file: ManifestFile): string {
  return readFileSync(resolve(root, 'public', file.url), 'utf8')
}

const lexiconText = readModelFile(lexiconFile)
const tokensText = readModelFile(tokensFile)
const curatedOverlay = readFileSync(
  resolve(root, 'src/core/tts/polyphones.v1.txt'),
  'utf8',
)
const curatedWithoutPukai = curatedOverlay.replace(/^铺开 .*$/m, '')

function generate(
  chunks: string[],
  overrides: Partial<BookLexiconInput> = {},
): ReturnType<typeof generateBookLexicon> {
  return generateBookLexicon({
    chunks,
    lexiconText,
    tokensText,
    curatedOverlay,
    ...overrides,
  })
}

describe('generateBookLexicon', () => {
  it('never lets the per-book overlay give 便宜 a wrong reading', () => {
    // CI gates run without a per-book overlay; the app always has one. 便宜 is
    // in the base lexicon, so it is not an OOV candidate, but a longer compound
    // (占小便宜 / 蹭便宜 / 占大便宜) can still be generated. Whatever lands in
    // the overlay must keep 便=pian2 and 宜 on a trained neutral.
    const result = generate([
      '他这个人最爱占小便宜，一点点亏都不肯吃。',
      '他总想白占便宜，从不肯吃亏。',
      '徐寿辉本想讨便宜，结果反倒把自己赔了进去。',
      '他一心想占大便宜，把银子都揽进怀里。',
      '他嫌贵，想蹭便宜买下整批货。',
      '这批货很便宜，买的人倒是不少。',
      '这东西一点也不便宜。',
      '即便便宜，也不是什么稀罕事。',
    ])
    const offending = result.entries.filter((entry) => {
      const chars = Array.from(entry.word)
      if (!chars.includes('便') || !chars.includes('宜')) return false
      const phones = entry.reading.split(/\s+/).filter(Boolean)
      const bian = phones[chars.indexOf('便')]
      const yi = phones[chars.indexOf('宜')]
      return bian !== 'pian2' || (yi !== 'yi' && yi !== 'yi2')
    })
    expect(offending).toEqual([])
  })

  it('recovers an OOV word whose phrase reading differs from single chars', () => {
    const result = generate(['他把信纸轻轻铺开，读了起来。'], {
      curatedOverlay: curatedWithoutPukai,
    })
    expect(result.entries).toEqual([
      expect.objectContaining({ word: '铺开', reading: 'pu1 kai1', count: 1 }),
    ])
    expect(result.overlay).toContain('铺开 pu1 kai1')
    expect(result.stats.entries).toBe(1)
  })

  it('does not touch words already covered by the curated overlay', () => {
    const result = generate(['他把信纸轻轻铺开，读了起来。'])
    expect(result.entries).toEqual([])
    expect(result.overlay).toBe('')
  })

  it('does not touch words the bundled lexicon already knows', () => {
    const result = generate(['校长走进教室，同学们站了起来。'])
    expect(result.entries.map((entry) => entry.word)).not.toContain('校长')
  })

  it('does not override the readings reported on 2026-11-02', () => {
    const result = generate([
      '小白龙偷偷潜入了宫殿。',
      '俺老孙定是有借有还的。',
      '你为何背约不还。',
      '寄件人一栏，则填着半山老屋门牌。',
      '灰尘在穿透破瓦漏下的惨白天光里浮游。',
      '将这封寄往省城的长信投进了邮筒。',
      '忽已过去整整十载。',
      '地址是槐树巷十七号。',
      '一溜烟出城了。',
      '玄奘法师。',
    ])
    const generated = new Set(result.entries.map((entry) => entry.word))
    for (const word of [
      '偷偷',
      '有借有还',
      '背约不还',
      '则填着',
      '灰尘',
      '长信',
      '十载',
      '地址',
      '一溜烟',
      '玄奘',
    ]) {
      expect(generated.has(word), word).toBe(false)
    }
  })

  it('accepts neutral readings the bundled lexicon already attests', () => {
    // 鱼儿 yú er: the lexicon never stores the word, but it does use neutral
    // er elsewhere, so the automatic overlay may pin the reading.
    const result = generate(['鱼儿。'])
    expect(result.entries).toEqual([
      expect.objectContaining({ word: '鱼儿', reading: 'yu2 er', count: 1 }),
    ])
  })

  it('rejects readings that need a neutral phone outside the lexicon set', () => {
    // 喜欢 is xǐ huan, but the bundled lexicon never uses a neutral huan, so
    // the automatic overlay stays conservative and leaves it to the curated
    // table (which a human reviews before adding the reading).
    const result = generate(['我很喜欢这本书。'])
    expect(result.entries.map((entry) => entry.word)).not.toContain('喜欢')
  })

  it('never generates neutral phones the model was not trained on', () => {
    // 没有人工覆盖表时，pinyin-pro 会把 爷爷/衣服/这个 的末字标成轻声，
    // 但这些无调 token 会让山岚发出怪音。自动补充必须保持全调。
    const result = generate(
      ['爷爷把洗好的衣服给他，这个人到现在才明白。'],
      { curatedOverlay: '' },
    )
    const offenders = result.entries.filter((entry) =>
      entry.reading
        .split(' ')
        .some((phone) => !/\d$/.test(phone) && !TRAINED_NEUTRAL_PHONES.has(phone)),
    )
    expect(offenders).toEqual([])
  })

  it('allows OOV words whose reading matches the curated base', () => {
    const synthetic = {
      lexiconText: ['尽 jin4', '管 guan3', '下 xia4', '雨 yu3'].join('\n'),
      tokensText: ['jin2', 'jin3', 'guan3', 'xia4', 'yu3'].join('\n'),
      curatedOverlay: '',
    }
    const accepted = generate(['尽管下雨。'], synthetic)
    expect(accepted.entries).toEqual([
      expect.objectContaining({ word: '尽管', reading: 'jin2 guan3', count: 1 }),
    ])

    // 2026-11-11 ninth round: the curated table pins 尽=jin3 (尽先), and
    // 尽管 also reads jin3. The old blanket rejection blocked every OOV word
    // containing a guarded character — which is exactly why 地-final nouns
    // could never be generated and fell back to the single-character de. The
    // context now agrees with the hand-verified base, so it may be generated.
    const guarded = generate(['尽管下雨。'], {
      ...synthetic,
      curatedOverlay: '尽先 jin3 xian1',
    })
    expect(guarded.entries).toEqual([
      expect.objectContaining({ word: '尽管', reading: 'jin2 guan3', count: 1 }),
    ])
  })

  it('applies 3+3 sandhi to the generated reading', () => {
    const result = generate(['尽管下雨。'], {
      lexiconText: ['尽 jin4', '管 guan3'].join('\n'),
      tokensText: ['jin2', 'guan3'].join('\n'),
      curatedOverlay: '',
    })
    expect(result.entries[0]).toMatchObject({
      word: '尽管',
      reading: 'jin2 guan3',
    })
  })

  it('adds adverbial 地 for patterned and curated stems', () => {
    const result = generate([
      '他剧烈地咳嗽，把书整整齐齐地排好，又小心翼翼地站起来。',
    ])
    const entries = new Map(
      result.entries.map((entry) => [entry.word, entry.reading]),
    )
    expect(entries.get('剧烈地')).toBe('ju4 lie4 de')
    expect(entries.get('整整齐齐地')).toBe('zheng2 zheng3 qi2 qi2 de')
    expect(entries.get('小心翼翼地')).toBe('xiao3 xin1 yi4 yi4 de')
    expect(result.stats.entries).toBe(result.entries.length)
  })

  it('leaves noun 地 compounds alone', () => {
    const result = generate(['他坐在泥地，走过水泥地和工地，回到土地。'])
    const words = result.entries.map((entry) => entry.word)
    for (const noun of ['泥地', '水泥地', '工地', '土地']) {
      expect(words, noun).not.toContain(noun)
    }
    expect(words.filter((word) => word.endsWith('地'))).toEqual([])
  })

  it('does not turn a reduplicated verb + noun object into an adverb', () => {
    // 他耕耕地里的庄稼 / 他看看地里的情况: the 地 belongs to 地里, so the
    // generated line `耕耕地 geng1 geng1 de` would read the noun as a particle —
    // the same 地→de class the listener reported for 地盘.
    const result = generate(['他耕耕地里的庄稼，又看看地里有没有水。'])
    const words = result.entries.map((entry) => entry.word)
    expect(words, '耕耕地').not.toContain('耕耕地')
    expect(words, '看看地').not.toContain('看看地')
  })

  it('normalizes 一 sandhi inside ABAB adverbs', () => {
    const result = generate(['他一下一下地敲，又一笔一笔地写，还一次次地敲门。'])
    const entries = new Map(
      result.entries.map((entry) => [entry.word, entry.reading]),
    )
    expect(entries.get('一下一下地')).toBe('yi2 xia4 yi2 xia4 de')
    expect(entries.get('一笔一笔地')).toBe('yi4 bi3 yi4 bi3 de')
    expect(entries.get('一次次地')).toBe('yi2 ci4 ci4 de')
  })

  it('rejects repeated stems whose readings disagree across positions', () => {
    const result = generate(['他把名单一行一行地念完。'])
    expect(result.entries.map((entry) => entry.word)).not.toContain(
      '一行一行地',
    )
  })

  it('uses the lexicon reading for a known stem before 地', () => {
    const result = generate(['他本能地后退了一步。'])
    const entries = new Map(
      result.entries.map((entry) => [entry.word, entry.reading]),
    )
    expect(entries.get('本能地')).toBe('ben3 neng2 de')
  })

  it('drops words whose phones are missing from tokens.txt', () => {
    const result = generate(['尽管下雨。'], {
      lexiconText: ['尽 jin4', '管 guan3'].join('\n'),
      tokensText: ['jin2'].join('\n'),
      curatedOverlay: '',
    })
    expect(result.entries).toEqual([])
  })

  it('caps the number of entries and reports truncation', () => {
    const result = generate(['尽管处理下雨。'], {
      lexiconText: ['尽 jin4', '管 guan3', '处 chu4', '理 li3'].join('\n'),
      tokensText: ['jin2', 'guan3', 'chu2', 'li3'].join('\n'),
      curatedOverlay: '',
      maxEntries: 1,
    })
    expect(result.entries).toHaveLength(1)
    expect(result.entries.length + result.stats.truncated).toBe(2)
    expect(result.stats.truncated).toBe(1)
  })

  it('keeps a polyphone word ahead of a more frequent single-tone pair', () => {
    const result = generate(['银行。一个。一个。一个。一个。'], {
      lexiconText: ['银 yin2', '行 xing2', '一 yi1', '个 ge4'].join('\n'),
      tokensText: ['yin2', 'xing2', 'hang2', 'yi1', 'yi2', 'yi4', 'ge4'].join('\n'),
      curatedOverlay: '',
      maxEntries: 1,
    })
    expect(result.entries).toEqual([
      expect.objectContaining({ word: '银行', reading: 'yin2 hang2', count: 1 }),
    ])
    expect(result.stats.truncated).toBe(1)
  })

  it('counts repeated occurrences and keeps the overlay deterministic', () => {
    const first = generate(['尽管下雨。', '尽管很冷。'], {
      lexiconText: ['尽 jin4', '管 guan3'].join('\n'),
      tokensText: ['jin2', 'guan3'].join('\n'),
      curatedOverlay: '',
    })
    const second = generate(['尽管很冷。', '尽管下雨。'], {
      lexiconText: ['尽 jin4', '管 guan3'].join('\n'),
      tokensText: ['jin2', 'guan3'].join('\n'),
      curatedOverlay: '',
    })
    expect(first.entries[0].count).toBe(2)
    expect(first.overlay).toBe(second.overlay)
  })

  it('exposes a sane default cap', () => {
    expect(MAX_BOOK_OVERLAY_ENTRIES).toBe(2000)
  })
})

describe('2026-11-25 第十四轮：整书一/不变调候选', () => {
  const phones = [
    '一 yi1', '不 bu4', '个 ge4', '样 yang4', '顶 ding3', '次 ci4',
    '去 qu4', '好 hao3', '合 he2', '适 shi4', '堵 du3', '墙 qiang2',
    '行 hang2', '字 zi4', '人 ren2', '万 wan4', '倒 dao3', '闭 bi4',
    '统 tong3', '唯 wei2',
  ]
  const tokens = phones.flatMap((line) => {
    const phone = line.split(/\s+/)[1]
    return [phone, phone.replace(/[0-5]$/, '')]
  })
  const input = (chunks: string[], lexiconText = phones.join('\n')): BookLexiconInput => ({
    chunks,
    lexiconText,
    tokensText: [...tokens, 'yi2', 'yi4', 'bu2'].join('\n'),
    curatedOverlay: '',
  })

  it('generates yi4 before third tone, yi2 before fourth, and bu2 before fourth', () => {
    const result = generateBookLexicon(input(['一堵墙。一次。不去。']))
    expect(result.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ word: '一堵', reading: 'yi4 du3', count: 1 }),
      expect.objectContaining({ word: '一次', reading: 'yi2 ci4', count: 1 }),
      expect.objectContaining({ word: '不去', reading: 'bu2 qu4', count: 1 }),
    ]))
    expect(result.entries.map((entry) => entry.word)).not.toContain('一')
    expect(result.entries.map((entry) => entry.word)).not.toContain('不')
  })

  it('keeps the citation tone when no sandhi applies', () => {
    const result = generateBookLexicon(input(['一个。一样。不好。不合适。']))
    expect(result.entries.map((entry) => entry.word)).not.toContain('不好')
    expect(result.entries.map((entry) => entry.word)).not.toContain('不合适')
  })

  it('does not generate pairs already present in the effective lexicon', () => {
    const result = generateBookLexicon(input(['一个。'], [
      ...phones, '一个 yi2 ge4',
    ].join('\n')))
    expect(result.entries).toEqual([])
  })

  it('rejects a pair when any occurrence is covered by a longer known word', () => {
    const result = generateBookLexicon(input(['一倒。万一倒闭。'], [
      ...phones, '万一 wan4 yi1', '倒闭 dao3 bi4',
    ].join('\n')))
    expect(result.entries.map((entry) => entry.word)).not.toContain('一倒')
  })

  it('rejects one pair whose following character changes reading across contexts', () => {
    const result = generateBookLexicon(input(['一行字。一行人。']))
    expect(result.entries.map((entry) => entry.word)).not.toContain('一行')
  })

  it('never crosses punctuation when collecting adjacent pairs', () => {
    const result = generateBookLexicon(input(['一，堵墙。不，去。']))
    expect(result.entries.map((entry) => entry.word)).not.toContain('一堵')
    expect(result.entries.map((entry) => entry.word)).not.toContain('不去')
  })

  it('keeps curated readings authoritative and invalidates old caches', () => {
    expect(BOOK_LEXICON_VERSION).toBe(9)
    const result = generateBookLexicon({
      ...input(['一次。']),
      curatedOverlay: '一次 yi1 ci4',
    })
    expect(result.entries.map((entry) => entry.word)).not.toContain('一次')
  })
})

describe('2026-12-22 第九轮：2000 条配额分层', () => {
  it('keeps a low-frequency polyphone proper noun over a frequent plain pair at the cap', () => {
    const result = generateBookLexicon({
      chunks: ['单于来了。一个。一个。一个。一个。一个。'],
      lexiconText: ['单 dan1', '于 yu2', '一 yi1', '个 ge4'].join('\n'),
      tokensText: ['dan1', 'chan2', 'yu2', 'yi1', 'yi2', 'ge4'].join('\n'),
      curatedOverlay: '',
      maxEntries: 1,
    })
    expect(result.entries[0]).toMatchObject({
      word: '单于',
      reading: 'chan2 yu2',
      polyphonic: true,
      properNoun: true,
      changedBases: 1,
    })
    expect(result.stats.truncatedWords).toContain('一个')
    expect(result.stats.truncatedByCategory?.polyphone).toBeGreaterThan(0)
  })

  it('caps adverbial 地 rows so they cannot crowd out polyphone proper nouns', () => {
    const lexiconWithoutChanyu = lexiconText.replace(/^单于 chan2 yu2$/m, '')
    const result = generate(['他剧烈地咳嗽，慢慢地说话，悄悄地靠近，急匆匆地跑了，小心翼翼地翻开，轻手轻脚地走开，单于来了。'], {
      lexiconText: lexiconWithoutChanyu,
      curatedOverlay: '',
      maxEntries: 4,
    })
    const deWords = result.entries.filter((entry) => entry.word.endsWith('地'))
    expect(deWords.length).toBeLessThanOrEqual(1)
    expect(result.entries.map((entry) => entry.word)).toContain('单于')
    expect(result.stats.truncatedByCategory?.adverbialDe).toBeGreaterThan(0)
  })
})
