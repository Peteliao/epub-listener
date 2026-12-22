// Dev-only: shared data + runtime-path mirrors for the 多音字词组 audit.
//
// The app's own path is:
//   ReaderController -> SherpaDriver.requestBuffer -> preparePronunciationText
//   -> worker.patchLexicon(base + [curated, bookOverlay]) -> Matcha longest match
//   -> WASM -> utteranceParts(U+2060) split -> join 120ms.
//
// The .ts guard cannot be imported from Node (it loads `.txt?raw` via Vite), so
// this module mirrors the two pure transforms. tests/WordFamily.test.ts asserts
// the mirror and the real guard produce byte-identical strings, so the WASM
// measurements in audit-word-family.mjs test the text the app really speaks.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  parseEntries,
  parseOverlay,
  ROOT,
  tokenizeSpans,
  maxWordLength,
  phoneticPhones,
} from './reading.mjs'
import { sentenceTokens } from './fusionRisk.mjs'
import { sentenceCoverage } from './omission.mjs'

export const WORD_BOUNDARY = '\u200b'
export const UTTERANCE_RESET = '\u2060'
export const DIALOGUE_RESET = '\u2062'
export const LONG_CLAUSE_RESET = '\u2063'
export const SEAMLESS_UTTERANCE_RESET = '\u2061'
export const HAN = /\p{Script=Han}/u
const PUNCTUATION = /[\p{P}\p{S}]/u

// Mirror of nameEntities.v1.ts. Runtime protection is delivered by the curated
// overlay rows, so these constants only document/verify the strict boundary.
export const NAME_SURNAME_PHONES = Object.freeze({
  盖: 'ge3', 朴: 'piao2', 繁: 'po2', 洗: 'xian3', 任: 'ren2',
  华: 'hua4', 纪: 'ji3', 宁: 'ning4', 曾: 'zeng1',
})
export const NAME_ENTITY_TITLES = Object.freeze([
  '先生', '女士', '老师', '教授', '医生', '大夫', '经理', '局长', '处长',
  '队长', '师傅', '同志', '氏', '老',
])
export const CONSERVATIVE_SURNAMES = Object.freeze(['洗'])
export const CONSERVATIVE_TITLES = Object.freeze(['先生', '女士', '老师', '氏'])
export const BLOCKED_AFTER_LAO = Object.freeze(['化', '旧', '练', '实', '年', '婆', '公', '妈'])
export function nameEntityTitlesFor(surname) {
  return CONSERVATIVE_SURNAMES.includes(surname) ? CONSERVATIVE_TITLES : NAME_ENTITY_TITLES
}
export function isBlockedNameEntityTail(title, next) {
  return title === '老' && BLOCKED_AFTER_LAO.includes(next)
}

// Mirror of SEAMLESS_LEAD_* in pronunciationGuard.ts.
const SEAMLESS_LEAD_BLOCKED_BEFORE = Object.freeze({ 递给: '传投邮快呈转交' })
const SEAMLESS_INTERNAL_MIN_PREFIX_HAN = Object.freeze({ 立刻: 2 })

function codePointOffsets(text) {
  const offsets = []
  let offset = 0
  for (const char of text) {
    offsets.push(offset)
    offset += char.length
  }
  return offsets
}

function previousCodePoint(text, offsets, index) {
  const position = offsets.indexOf(index)
  return position > 0 ? text.slice(offsets[position - 1], index) : ''
}

/** The eight words the listener reported, plus the two already-pinned words. */
export const WORD_FAMILY = Object.freeze([
  {
    word: '小便宜', char: '便', offset: 1, phone: 'pian2', family: '便宜',
    neutral: '宜',
    contexts: [
      { label: '短句', sentence: '他这个人最爱占小便宜。' },
      { label: '整块', sentence: '他这个人最爱占小便宜，一点点亏都不肯吃，大家背后都懒得跟他计较。' },
    ],
  },
  {
    word: '捡便宜', char: '便', offset: 1, phone: 'pian2', family: '便宜',
    neutral: '宜',
    contexts: [
      { label: '短句', sentence: '他只想捡便宜。' },
      { label: '整块', sentence: '别人打仗他躲得远远的，等到分战利品时倒第一个跑来捡便宜，谁也不傻。' },
    ],
  },
  {
    word: '讨便宜', char: '便', offset: 1, phone: 'pian2', family: '便宜',
    neutral: '宜',
    contexts: [
      { label: '短句', sentence: '不要总想着讨便宜。' },
      { label: '整块', sentence: '徐寿辉本想讨便宜，结果反倒把自己赔了进去，账算得一点也不精。' },
    ],
  },
  {
    word: '贪便宜', char: '便', offset: 1, phone: 'pian2', family: '便宜',
    neutral: '宜',
    contexts: [
      { label: '短句', sentence: '他不肯吃亏，只想贪便宜。' },
      { label: '整块', sentence: '他不肯吃亏，只想贪便宜，讨便宜也没讨着，捡便宜倒是很在行。' },
    ],
  },
  {
    word: '便宜货', char: '便', offset: 0, phone: 'pian2', family: '便宜',
    // Real-WASM A/B (scripts/scratch/ab-word-family.mjs): the neutral `yi` made
    // the first two syllables collapse (93/93/128ms short, 46/93/174ms long),
    // while `yi2` stays 244/256/140 and 244/267/197. Third syllable huo4 breaks
    // the two-rising-tone fusion, so this word is a documented exception.
    neutral: '宜', expectedNeutralPhone: 'yi2',
    contexts: [
      { label: '短句', sentence: '这全是便宜货。' },
      { label: '整块', sentence: '那批便宜货看着光鲜，用不了几天就散了架，账房先生直摇头。' },
    ],
  },
  {
    word: '抢地盘', char: '地', offset: 1, phone: 'di4', family: '地盘',
    contexts: [
      { label: '短句', sentence: '他们又去抢地盘。' },
      { label: '整块', sentence: '朱元璋和张士诚都想抢地盘，谁也不肯先退一步，边境上天天有小仗。' },
    ],
  },
  {
    word: '占地盘', char: '地', offset: 1, phone: 'di4', family: '地盘',
    contexts: [
      { label: '短句', sentence: '陈友谅只想占地盘。' },
      { label: '整块', sentence: '陈友谅一路往东占地盘，地盘越大，要养的兵就越多，粮草先撑不住了。' },
    ],
  },
  {
    word: '地盘', char: '地', offset: 0, phone: 'di4', family: '地盘',
    contexts: [
      // A 4-character sentence is too short for duration ablation (-12ms noise);
      // use the confirmed feedback clause instead (20 chars, 233/256ms normal).
      { label: '短句', sentence: '自己只是占了点地盘；' },
      { label: '整块', sentence: '朱元璋对张士诚极为头疼，自己只是占了点地盘；' },
    ],
  },
])

/**
 * 2026-12-21: 四个典型「便宜」语境，供 DSP 完整性实验（scripts/lab-integrity.mjs）
 * 与读音对照实验（scripts/lab-pianyi.mjs）共用。
 *
 * 四个句子分别覆盖：裸词作形容词、裸词作定语、以及两个三字词。它们不只测读音，
 * 还测句末轻声「宜」与词首「便」在 worker 的 enhancePcm 切边之后是否还完整——DSP
 * 的峰值相对阈值会把安静音节当成静音切掉，正是「便含糊、宜发虚」的另一半原因。
 *
 * word/offset 指向「便」在这个词里的位置；phone 固定为 pian2。
 */
export const PIANYI_CONTEXT_CASES = Object.freeze([
  {
    id: 'py-0001', status: 'needs-listening', advisory: true, word: '便宜', char: '便', offset: 0, phone: 'pian2',
    sentences: ['这东西很便宜。'],
    measureAppSegment: true,
    note: '裸词·形容词：便宜在句末，轻声「宜」紧跟句号，最容易被切边切掉。',
  },
  {
    id: 'py-0002', status: 'needs-listening', advisory: true, word: '便宜', char: '便', offset: 0, phone: 'pian2',
    sentences: ['买点便宜的衣服。'],
    measureAppSegment: true,
    note: '裸词·定语：便宜夹在句中，前有「点」后有「的」；「便宜的」试验行已撤回，按裸词轻声 pian2 yi + 的 de。',
  },
  {
    id: 'py-0003', status: 'needs-listening', advisory: true, word: '小便宜', char: '便', offset: 1, phone: 'pian2',
    sentences: ['贪小便宜吃大亏。'],
    measureAppSegment: true,
    note: '三字词·贪小便宜：整词行 xiao3 pian2 yi2（第十三轮起带调），「小」在词首。',
  },
  {
    id: 'py-0004', status: 'needs-listening', advisory: true, word: '占便宜', char: '便', offset: 1, phone: 'pian2',
    sentences: ['占便宜没够。'],
    measureAppSegment: true,
    note: '三字词·占便宜：整词行带词首静音边界「"」；第十三轮起句首第 0 字符不注前导 "，避免「占」被压 42%。',
  },
])

/** Words that must NOT be touched by the family repair. */
export const EXCLUSIONS = Object.freeze([
  { word: '便宜从事', char: '便', offset: 0, phone: 'bian4' },
  { word: '便宜施行', char: '便', offset: 0, phone: 'bian4' },
  { word: '便宜行事', char: '便', offset: 0, phone: 'bian4' },
  { word: '小便', char: '便', offset: 1, phone: 'bian4' },
  { sentence: '长期地用盐不给钱。', char: '地', occurrence: 1, phone: 'de' },
])

export const FEEDBACK_SENTENCE = '正因如此，一些会占便宜的有钱人长期地用盐不给钱。'
export const BOOK_BLOCK = '正因如此，一些会占便宜的有钱人家长期地用盐不给钱，全“记在账上”。'
export const DIPAN_SENTENCE = '朱元璋对张士诚极为头疼，自己只是占了点地盘；'

export function overlayRows(text) {
  return String(text).split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
}

export function readAsset(relative) {
  return readFileSync(join(ROOT, relative), 'utf8')
}

/**
 * Mirrors worker.patchLexicon(): drop every base line whose word appears in the
 * overlay, then append the overlay rows verbatim. `curatedFirst` reproduces the
 * pre-fix AiModel.ts order ([curated, bookOverlay]); the fixed order is
 * [bookOverlay-without-curated-words, curated].
 *
 * Returns both the runtime map (parseEntries = last line wins, what Matcha does)
 * and the audit map (parseOverlay = first line wins, what the old gates saw).
 */
export function buildRuntimeLexicon({ lexiconText, curatedText, bookText = '', curatedFirst = false }) {
  const curated = overlayRows(curatedText)
  const curatedWords = new Set(curated.map((line) => line.split(/\s+/)[0]))
  const book = overlayRows(bookText).filter(
    (line) => !curatedWords.has(line.split(/\s+/)[0]),
  )
  const overlayLines = curatedFirst ? [...curated, ...book] : [...book, ...curated]
  const overlayText = overlayLines.join('\n')
  const words = new Set(overlayLines.map((line) => line.split(/\s+/)[0]))
  const kept = String(lexiconText).split(/\r?\n/).filter((line) => {
    const trimmed = line.trim()
    return trimmed && !trimmed.startsWith('#') && !words.has(trimmed.split(/\s+/)[0])
  })
  const patchedText = `${kept.join('\n')}\n${overlayLines.join('\n')}\n`
  return {
    patchedText,
    overlayText,
    runtimeMap: parseEntries(patchedText),
    auditMap: parseOverlay(overlayText).entries,
    curatedFirst,
    bookRowsShadowed: overlayRows(bookText).length - book.length,
  }
}

/** Mirror of the sorted word lists in pronunciationGuard.ts. */
export function loadWordLists() {
  const read = (relative) => readAsset(relative)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .sort((a, b) => Array.from(b).length - Array.from(a).length || a.localeCompare(b, 'zh'))
  const seamlessResets = readAsset('src/core/tts/seamlessUtteranceResets.v1.txt')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => {
      const [word, after] = line.split(/\s+/)
      return { word, after: Number(after) }
    })
    .sort((a, b) => Array.from(b.word).length - Array.from(a.word).length)
  return {
    protectedWords: read('src/core/tts/protectedWords.v1.txt'),
    resetWords: read('src/core/tts/utteranceResets.v1.txt'),
    seamlessResets,
  }
}

/** Mirror of protectPronunciations(): U+200B before protected words. */
export function protectPronunciations(text, words) {
  const source = String(text)
  if (!source) return source
  const sorted = [...words].sort(
    (a, b) => Array.from(b).length - Array.from(a).length || a.localeCompare(b, 'zh'),
  )
  const insertions = []
  const covered = []
  const offsets = codePointOffsets(source)
  for (const word of sorted) {
    if (!word) continue
    for (const index of offsets) {
      if (!source.startsWith(word, index)) continue
      if (covered.some(([start, end]) => index >= start && index < end)) continue
      covered.push([index, index + word.length])
      const before = previousCodePoint(source, offsets, index)
      if (!before || !HAN.test(before) || before === WORD_BOUNDARY) continue
      insertions.push(index)
    }
  }
  if (!insertions.length) return source
  insertions.sort((a, b) => b - a)
  let result = source
  for (const index of insertions) {
    result = `${result.slice(0, index)}${WORD_BOUNDARY}${result.slice(index)}`
  }
  return result
}

/** Mirror of applyUtteranceResets(): U+2060 before the U+200B of a reset word. */
export function applyUtteranceResets(text, protectedWords, resetWords) {
  const source = String(text)
  if (!source) return source
  const sortedProtected = [...protectedWords].sort(
    (a, b) => Array.from(b).length - Array.from(a).length || a.localeCompare(b, 'zh'),
  )
  const insertions = new Set()
  const offsets = codePointOffsets(source)
  for (const index of offsets) {
    const boundary = source[index] === WORD_BOUNDARY
    const start = boundary ? index + 1 : index
    const before = previousCodePoint(source, offsets, boundary ? index : start)
    if (!boundary && !PUNCTUATION.test(before)) continue
    const longest = sortedProtected.find((word) => source.startsWith(word, start))
    if (longest && !resetWords.includes(longest)) continue
    const resetWord = resetWords.find((word) => source.startsWith(word, start))
    if (!resetWord) continue
    if (!boundary && sortedProtected.includes(resetWord)) continue
    if (!before || before === UTTERANCE_RESET || before === DIALOGUE_RESET
      || before === LONG_CLAUSE_RESET || before === SEAMLESS_UTTERANCE_RESET) continue
    insertions.add(boundary ? index : start)
  }
  let result = source
  for (const index of [...insertions].sort((a, b) => b - a)) {
    result = `${result.slice(0, index)}${UTTERANCE_RESET}${result.slice(index)}`
  }
  return result
}

/** Mirror of leadSeamIndex() in pronunciationGuard.ts. */
function leadSeamIndex(source, offsets, index, word) {
  const position = offsets.indexOf(index)
  const insertion = position > 0 && source.slice(offsets[position - 1], index) === WORD_BOUNDARY
    ? offsets[position - 1]
    : index
  const insertPosition = offsets.indexOf(insertion)
  const before = insertPosition > 0 ? source.slice(offsets[insertPosition - 1], insertion) : ''
  const blocked = SEAMLESS_LEAD_BLOCKED_BEFORE[word]
  if (blocked && before && blocked.includes(before)) return -1
  let han = 0
  for (let cursor = insertPosition - 1; cursor >= 0; cursor -= 1) {
    const char = source.slice(offsets[cursor], offsets[cursor + 1] ?? source.length)
    if (char === WORD_BOUNDARY) continue
    if (!HAN.test(char)) break
    han += 1
  }
  return han >= 2 ? insertion : -1
}

function prefixHanCount(source, offsets, index) {
  const position = offsets.indexOf(index)
  let count = 0
  for (let cursor = position - 1; cursor >= 0; cursor -= 1) {
    const char = source.slice(offsets[cursor], offsets[cursor + 1] ?? source.length)
    if (char === WORD_BOUNDARY) continue
    if (char === UTTERANCE_RESET || char === DIALOGUE_RESET
      || char === LONG_CLAUSE_RESET || char === SEAMLESS_UTTERANCE_RESET) break
    if (HAN.test(char)) count += 1
  }
  return count
}

export function applySeamlessUtteranceResets(text, rules) {
  const source = String(text)
  if (!source) return source
  const insertions = []
  const covered = []
  const offsets = codePointOffsets(source)
  const sorted = [...rules].sort((a, b) => Array.from(b.word).length - Array.from(a.word).length)
  for (const rule of sorted) {
    const wordChars = Array.from(rule.word)
    if (!rule.word || rule.after < 0 || rule.after >= wordChars.length) continue
    for (const index of offsets) {
      if (source[index] === WORD_BOUNDARY || source[index] === UTTERANCE_RESET
        || source[index] === DIALOGUE_RESET || source[index] === LONG_CLAUSE_RESET
        || source[index] === SEAMLESS_UTTERANCE_RESET) continue
      if (!source.startsWith(rule.word, index)) continue
      if (covered.some(([start, end]) => index >= start && index < end)) continue
      covered.push([index, index + rule.word.length])
      if (rule.after === 0) {
        const insertion = leadSeamIndex(source, offsets, index, rule.word)
        if (insertion >= 0 && source[insertion] !== SEAMLESS_UTTERANCE_RESET) insertions.push(insertion)
        continue
      }
      const minPrefix = SEAMLESS_INTERNAL_MIN_PREFIX_HAN[rule.word] ?? 0
      if (minPrefix > 0 && prefixHanCount(source, offsets, index) < minPrefix) continue
      const split = index + wordChars.slice(0, rule.after).join('').length
      if (source[split] !== SEAMLESS_UTTERANCE_RESET) insertions.push(split)
    }
  }
  let result = source
  for (const index of insertions.sort((a, b) => b - a)) {
    result = `${result.slice(0, index)}${SEAMLESS_UTTERANCE_RESET}${result.slice(index)}`
  }
  return result
}

/**
 * Mirror of preparePronunciationText(). The short-question ID-7 insertion is
 * token-stage in worker.matchaTextToTokens() and mirrored by naturalness.mjs;
 * runtime text stays byte-for-byte unchanged here.
 */
export function prepareRuntimeText(text, lists = loadWordLists()) {
  const punctuationResets = applyUtteranceResets(text, lists.protectedWords, lists.resetWords)
  return applySeamlessUtteranceResets(
    applyUtteranceResets(
      protectPronunciations(punctuationResets, lists.protectedWords),
      lists.protectedWords,
      lists.resetWords,
    ),
    lists.seamlessResets,
  )
}

/** Mirror of worker.utteranceParts(): returns null when no split is needed. */
export function utteranceParts(text) {
  const parts = String(text)
    .split(new RegExp(`[${UTTERANCE_RESET}${DIALOGUE_RESET}${LONG_CLAUSE_RESET}]`))
    .map((part) => part.trim()).filter(Boolean)
  return parts.length > 1 ? parts : null
}

/** Worker synthesis segments, including the join type before each part. */
export function utteranceSegments(text) {
  const source = String(text)
  const segments = []
  let start = 0
  let joinBefore = null
  for (let index = 0; index < source.length; index += 1) {
    const sentinel = source[index]
    if (sentinel !== UTTERANCE_RESET && sentinel !== DIALOGUE_RESET
      && sentinel !== LONG_CLAUSE_RESET && sentinel !== SEAMLESS_UTTERANCE_RESET) continue
    const part = source.slice(start, index).trim()
    if (part) segments.push({ text: part, joinBefore: segments.length ? joinBefore : null })
    joinBefore = sentinel === UTTERANCE_RESET ? 'gap'
      : sentinel === DIALOGUE_RESET ? 'dialogue'
        : sentinel === LONG_CLAUSE_RESET ? 'clause' : 'seamless'
    start = index + 1
  }
  const part = source.slice(start).trim()
  if (part) segments.push({ text: part, joinBefore: segments.length ? joinBefore : null })
  return segments.length > 1 ? segments : null
}

function appSegmentsFromPrepared(prepared, word) {
  const groups = String(prepared)
    .split(new RegExp(`[${UTTERANCE_RESET}${DIALOGUE_RESET}${LONG_CLAUSE_RESET}]`))
    .map((part) => part.trim()).filter(Boolean)
  if (!groups.length) return []
  return groups.map((text, index) => {
    const seamlessParts = text.includes(SEAMLESS_UTTERANCE_RESET)
      ? text.split(SEAMLESS_UTTERANCE_RESET).map((part) => part.trim()).filter(Boolean)
      : null
    const split = groups.length > 1 || Boolean(seamlessParts)
    return {
      label: split
        ? `第 ${index + 1} 段（${seamlessParts ? '无缝拼接' : '语句重置'}）`
        : '整句一次合成',
      text,
      split,
      seamlessParts,
    }
  }).filter((part) => part.text.replaceAll(SEAMLESS_UTTERANCE_RESET, '').includes(word))
}

/**
 * The text the app actually hands the acoustic model. The worker splits at
 * U+2060 and synthesises each part independently, so measuring the WHOLE long
 * sentence is wrong: `min_words_in_sentence=12` then splits a 30-phone stream
 * differently and duration ablation returns noise (negatives, three syllables
 * at >350ms at once). Return only the part containing the target word.
 */
export function appSegments(sentence, word, lists = loadWordLists()) {
  return appSegmentsFromPrepared(prepareRuntimeText(sentence, lists), word)
}

/** Full token stream for a sentence under a given effective lexicon. */
export function streamFor(sentence, word, effective) {
  const { tokens, ranges } = sentenceTokens(
    sentence, effective, maxWordLength(effective),
  )
  const range = ranges.find((item) => item.word === word)
  if (!range) return null
  const reading = effective.get(word) ?? ''
  const phones = phoneticPhones(reading)
  if (!phones.length || phones.length !== Array.from(word).length) return null
  return { tokens, range, phones, count: phones.length, reading }
}

export function coverageOf(sentence, word, effective) {
  return sentenceCoverage(streamFor(sentence, word, effective), sentence)
}

/**
 * Resolve the span that actually covers the nth occurrence of `char`. A longer
 * curated row can legitimately contain the intended word (店里长期 contains
 * 长期; 学会计 contains 会计), so exact-word lookup is too strict for the
 * runtime/protection checks. The returned offset is the char's index inside the
 * covering span, and `phone` is that char's reading.
 */
export function streamForChar(sentence, char, occurrence, effective) {
  const chars = Array.from(sentence)
  let seen = 0
  let target = -1
  for (let index = 0; index < chars.length; index += 1) {
    if (chars[index] !== char) continue
    seen += 1
    if (seen === occurrence) {
      target = index
      break
    }
  }
  if (target < 0) return null
  const { tokens, ranges } = sentenceTokens(sentence, effective, maxWordLength(effective))
  const range = ranges.find((item) => target >= item.startChar && target < item.endChar)
  if (!range) return null
  const reading = effective.get(range.word) ?? ''
  const phones = phoneticPhones(reading)
  if (!phones.length || phones.length !== Array.from(range.word).length) return null
  return {
    tokens,
    range,
    phones,
    count: phones.length,
    reading,
    word: range.word,
    offset: target - range.startChar,
    phone: phones[target - range.startChar],
  }
}

export function spanOf(sentence, word, effective) {
  return tokenizeSpans(sentence, effective, maxWordLength(effective))
    .some((span) => span.word === word)
}

/**
 * 2026-11-11 seventh round: 「X便 + 宜」被更长的 X便 词条抢走「便」。 These are
 * NOT 便宜-family words; the pián reading belongs to the following 便宜. The
 * real Matcha front end (debug=1) resolved each phrase as `stolen` + 宜 before
 * the curated rows were added, so every one needs its own whole-word entry.
 */
export const STEAL_CASES = Object.freeze([
  { phrase: '不便宜', word: '不便宜', stolen: '不便', stolenReading: 'bu2 bian4' },
  { phrase: '就便宜', word: '就便宜', stolen: '就便', stolenReading: 'jiu4 bian4' },
  { phrase: '以便宜', word: '以便宜', stolen: '以便', stolenReading: 'yi3 bian4' },
  { phrase: '得便宜', word: '得便宜', stolen: '得便', stolenReading: 'de2 bian4' },
  { phrase: '趁便宜', word: '趁便宜', stolen: '趁便', stolenReading: 'chen4 bian4' },
])

/**
 * Genuine `X便 + 宜` contexts: the 便 here really is biàn, so they must never be
 * captured by the steal-case rows. Guarding them keeps the diffusion honest.
 */
export const STEAL_EXCLUSIONS = Object.freeze([
  { phrase: '方便宜人', word: '方便', phone: 'bian4' },
  { phrase: '便宜行事', word: '便宜行事', phone: 'bian4' },
  { phrase: '便宜从事', word: '便宜从事', phone: 'bian4' },
])

/**
 * 2026-12-21 eleventh round: two 便 in a row.
 *
 * The steal cases above are single-便 compounds (不便宜 = 不 + 便 + 宜). When the
 * text carries two 便 in a row (即便便宜 = 即 + 便 + 便 + 宜) the longer X便 word
 * is CORRECT and the pián reading belongs to the second 便. Longest match already
 * resolves this; these cases lock it in so a future 便宜-family rule cannot
 * swallow the first 便.
 */
export const DOUBLE_BIAN_CASES = Object.freeze([
  { phrase: '即便便宜', occurrence: 2, phone: 'pian2', firstPhone: 'bian4', stolen: '即便' },
  { phrase: '方便便宜', occurrence: 2, phone: 'pian2', firstPhone: 'bian4', stolen: '方便' },
  { phrase: '顺便便宜', occurrence: 2, phone: 'pian2', firstPhone: 'bian4', stolen: '顺便' },
  { phrase: '简便便宜', occurrence: 2, phone: 'pian2', firstPhone: 'bian4', stolen: '简便' },
])

/**
 * 2026-12-21 eleventh round: genuine X便+宜 words that must keep bian4.
 * They are the only runtime rows that contain 便 and 宜 together while reading
 * biàn; every other such row belongs to the 便宜 family (便=pian2, 宜=轻声 yi).
 */
export const PIANYI_EXCLUSION_WORDS = Object.freeze([
  '便宜从事',
  '便宜施行',
  '便宜行事',
])

/**
 * 2026-12-21 第十三轮：便宜族「宜」的调值按语境分化。
 *
 * 依据是真人盲听（scripts/lab-pianyi.mjs，5 语境 × 4 变体）：
 *   c1 这东西很便宜。    选轻声 —— 句末形容词；yi2 会把整词拉到 801ms（+72%）。
 *   c2 买点便宜的衣服。  选带调 —— 定语；便 185.8→243.8ms、宜 301.9→197.4ms。
 *   c3 贪小便宜吃大亏。  盲听听众选带调，但真实 WASM 复测（lab-pianyi-final）显示带调
 *     会让「讨便宜 / 贪便宜」重新出现第六轮记录的连读合并（便 379/384ms、宜 424ms），
 *     逐词硬检查也判未通过 —— 三字便宜词因此保持轻声，只在「便宜的」定语行上带调。
 *   c4 占便宜没够。      四个变体全否 —— 病根是句首静音边界压掉「占」，不是调值。
 *   c5 便宜。            四个变体全否 —— 孤立词的起音/收尾问题，与调值无关。
 *
 * 2026-12-22 第十五轮（真人听测 listen.html）：小便宜 / 捡便宜 的 yi2 样本分别被听成
 * 「便字没读」与「捡 en 宜」，按听测结论回退轻声；讨便宜 / 贪便宜 保持轻声（带调
 * 便 379.1/384.1ms、宜 424.0ms，双阳平合并复现）。便宜的 / 便宜货 暂保留 yi2 待定。
 *
 * 轻声（裸词 / 虚词 + 裸词 / 句末形容词 / 三字便宜词 / 便宜的）与带调（仅 便宜货，
 * 模型原生稀缺音节极限）并存，所以「便宜」的读音不能全局统一，必须逐词钉死。
 *
 * 这张表是门禁用的「政策」：scripts/audit-word-family.mjs 拿它核对运行时词典，
 * 未登记的便宜族词一律算违规——新增便宜族词必须先在这里表态。
 */
export const PIANYI_YI_TONES = Object.freeze({
  便宜: 'yi',
  占便宜: 'yi',
  大便宜: 'yi',
  不便宜: 'yi',
  就便宜: 'yi',
  以便宜: 'yi',
  得便宜: 'yi',
  趁便宜: 'yi',
  小便宜: 'yi',
  捡便宜: 'yi',
  讨便宜: 'yi',
  贪便宜: 'yi',
  便宜货: 'yi2',
})

/**
 * 2026-11-11 eighth round: single-character 长.
 *
 * The base lexicon's single-char fallback is `zhang3`, and bookLexicon only
 * generates words of >= 2 Han characters, so a standalone/comparative 长 can
 * never be fixed by the per-book overlay. These are the real book contexts
 * (明朝那些事儿, 69 single-char 长 occurrences) that are unambiguously cháng; each
 * needs a multi-character curated row.
 */
export const LONG_CASES = Object.freeze([
  { phrase: '活得比他长就是了。', word: '比他长', phone: 'chang2' },
  { phrase: '活得还要长，也真算是老天开眼。', word: '活得还要长', phone: 'chang2' },
  { phrase: '比明朝的历史还要长，一直到清朝雍正。', word: '历史还要长', phone: 'chang2' },
  { phrase: '待朱允炆年岁稍长，发现他很聪明。', word: '稍长', phone: 'chang2' },
  { phrase: '既然如此，就以己之长，攻彼之短。', word: '之长', phone: 'chang2' },
  { phrase: '时间一长，天也黑了。', word: '时间一长', phone: 'chang2' },
  { phrase: '长此下去怎么得了。', word: '长此下去', phone: 'chang2' },
  { phrase: '时间不长，四处仍然可见。', word: '时间不长', phone: 'chang2' },
  { phrase: '因为她入宫不长，且皇帝之前已。', word: '入宫不长', phone: 'chang2' },
  { phrase: '他们官龄也长，想当年他们中。', word: '官龄也长', phone: 'chang2' },
  { phrase: '而这份合同的年限也实在有点长。', word: '有点长', phone: 'chang2' },
  { phrase: '这场历时极长、影响极大的抗争。', word: '极长', phone: 'chang2' },
  { phrase: '即所谓“一寸长，一寸强”。', word: '一寸长', phone: 'chang2' },
  { phrase: '终于熬了过来，活得比朱元璋长。', word: '比朱元璋长', phone: 'chang2' },
  { phrase: '幸福生活长不了。', word: '长不了', phone: 'chang2' },
  { phrase: '霍维华感觉明熹宗怕是活不长了。', word: '活不长', phone: 'chang2' },
  { phrase: '太有个性的人注定是混不长的。', word: '混不长', phone: 'chang2' },
  { phrase: '因为石部长不但个子高（长八尺）。', word: '长八尺', phone: 'chang2', occurrence: 2 },
  { phrase: '位置险要，东西长十五里，南北宽。', word: '长十五里', phone: 'chang2' },
  { phrase: '这是一列长队，从前到后，长几十里。', word: '长几十里', phone: 'chang2', occurrence: 2 },
  { phrase: '有枪管五个，各长一尺五寸。', word: '长一尺五寸', phone: 'chang2' },
  { phrase: '在漳水两岸筑长堤四十余里。', word: '长堤', phone: 'chang2' },
  { phrase: '拉出了几条长铁索，用火烧红。', word: '长铁索', phone: 'chang2' },
  { phrase: '字长卿，万历二十六年。', word: '长卿', phone: 'chang2' },
  { phrase: '这个女儿，叫做长平公主。', word: '长平公主', phone: 'chang2' },
  { phrase: '怎么从长，喝西北风？', word: '从长', phone: 'chang2' },
])

/**
 * 2026-11-11 ninth round: single-character 地 nouns. The phone is always di4;
 * the failure is acoustic (the final 地 is compressed to 47–81ms and sounds like
 * de). Two or three real contexts per word chose the boundary; 地心/地洞 measured
 * normal with no boundary and are listed to keep them that way.
 */
export const DI_CASES = Object.freeze([
  {
    word: '荒地', boundary: 'tail',
    contexts: ['村里把荒地开垦成了良田。', '这片荒地一直没人耕种。'],
  },
  {
    word: '空地', boundary: 'lead',
    contexts: ['楼前有一片空地可以停车。', '楼后的空地上堆满了杂物。'],
  },
  {
    word: '林地', boundary: 'tail',
    contexts: ['这片林地受到严格保护。', '这片林地归村里所有。'],
  },
  {
    word: '本地', boundary: 'tail',
    contexts: ['这家店只卖本地特产。', '本地特产很受欢迎。'],
  },
  {
    word: '地图', boundary: 'both',
    contexts: ['他打开地图寻找路线。', '墙上挂着一张地图。', '地图上标着路线。'],
  },
  {
    word: '地心', boundary: 'none',
    contexts: ['科学家在研究地心的结构。', '地心的温度非常高。', '地球的地心是滚烫的。'],
  },
  {
    word: '地洞', boundary: 'none',
    contexts: ['兔子钻进地洞里躲了起来。', '这个地洞通向山后。', '地洞里黑漆漆的。'],
  },
])

/** zhǎng contexts that must keep the base reading; broad cháng rows must not eat them. */
export const LONG_EXCLUSIONS = Object.freeze([
  { phrase: '北大校长蒋梦麟', pattern: '^zhang' },
  { phrase: '作为明军总参谋长', pattern: '^zhang' },
  { phrase: '他是机要处处长。', pattern: '^zhang' },
  { phrase: '难道他还长了翅膀？', pattern: '^zhang' },
  { phrase: '复宇，辽东宁远人，生在宁远，长在宁远', pattern: '^zhang' },
  { phrase: '根据明朝规定，皇子长到六岁', pattern: '^zhang' },
  { phrase: '文皇少长习兵，据幽燕形胜', pattern: '^zhang' },
  { phrase: '十几岁正好是少年儿童长身体的时候', pattern: '^zhang' },
  { phrase: '长知识，长见识，长本事', pattern: '^zhang' },
  { phrase: '◆ 不长记性啊', pattern: '^zhang' },
  { phrase: '他指着皇长子', pattern: '^zhang' },
  { phrase: '他成长了，从一个战争的爱好者', pattern: '^zhang' },
])

/**
 * 2026-11-23 tenth round: four listener reports, each fixed as a *word family*.
 *
 * 立刻 is an OOV two-character word (the base lexicon has no row), so the front
 * end reads two lone characters. The phones are correct, which is why every
 * phone-only gate stayed green; the acoustic model still squeezed 立 to 93ms.
 * 长期 is the opposite: the base reading is correct, but the preceding 里 plus
 * its first character form the longer dictionary word 里长, so 长期 is never
 * matched. 陪酒那行 is a 行=háng word (industry sense) whose bare form cannot be
 * pinned because 那行 can also mean "that's OK" (xíng).
 *
 * Real-WASM A/B numbers are in scripts/out/round10-measure.json; the hard gate
 * is scripts/audit-word-family.mjs, which re-measures these contexts every run.
 */
export const ROUND10_CASES = Object.freeze([
  {
    id: 'like', family: 'OOV-立刻', word: '立刻', char: '立', offset: 0,
    phone: 'li4', boundary: 'none', seamless: true,
    contexts: [
      { label: '反馈原句', sentence: '来到此处，你立刻就会明白原因何在。' },
      { label: '短句', sentence: '你立刻就会明白。' },
      { label: '书中整句', sentence: '他立刻站了起来。' },
    ],
    aB: { none: [93, 186], tail: [244, 314], lead: [163, 163], both: [244, 255] },
  },
  {
    id: 'chang', family: '抢词-长期', word: '长期', char: '长', offset: 0,
    phone: 'chang2', boundary: 'none',
    stolen: {
      by: '里长', reading: 'li2 zhang3',
      sentence: '有几家公司在店里长期订餐，必须在十二点之前送到。',
    },
    contexts: [
      { label: '反馈原句', sentence: '有几家公司在店里长期订餐，必须在十二点之前送到。' },
      { label: '短句', sentence: '他们长期保持合作关系。' },
    ],
  },
  {
    id: 'hang', family: '行业-那行', word: '陪酒那行', char: '行', offset: 3,
    phone: 'hang2', boundary: 'tail',
    contexts: [
      { label: '反馈原句', sentence: '你也不能永远干陪酒那行啊，美里也大了，她面子上怕也抹不开。' },
      { label: '短句', sentence: '她说陪酒那行太辛苦。' },
      { label: '书中整句', sentence: '干陪酒那行并不轻松。' },
    ],
    aB: {
      none: [47, 35, 35, 279], tail: [174, 267, 255, 325],
      lead: [337, 290, 279, 465], both: [267, 128, 163, 325],
    },
  },
])

/**
 * 发 = fà（头发义）词族。词库里「秀发」「黑发」「发胶」本身读错，
 * 「染发」「美发」「假发」「发膜」「发带」「发质」「发色」「发量」
 * 「发际线」「染发剂」「洗发水」「护发素」等整词缺失；单字「发」兜底是
 * fa1（发生/发现义），所以这类词只能整词钉住，不能做单字覆盖。
 */
export const HAIR_FA_CASES = Object.freeze([
  { word: '染发', reading: 'ran3 fa4' },
  { word: '美发', reading: 'mei3 fa4' },
  // Real WASM in the round-10 gate: 秀发 measured 371/371ms (merged) without
  // a boundary; tail is 279/291, 209/209, 232/244 across three contexts.
  { word: '秀发', reading: 'xiu4 fa4 "', boundary: 'tail' },
  { word: '黑发', reading: 'hei1 fa4' },
  { word: '假发', reading: 'jia3 fa4' },
  { word: '吹发', reading: 'chui1 fa4' },
  { word: '盘发', reading: 'pan2 fa4' },
  { word: '直发', reading: 'zhi2 fa4' },
  { word: '发胶', reading: 'fa4 jiao1' },
  { word: '发膜', reading: 'fa4 mo2' },
  { word: '发带', reading: 'fa4 dai4' },
  { word: '发际线', reading: 'fa4 ji4 xian4' },
  { word: '发质', reading: 'fa4 zhi4' },
  { word: '发色', reading: 'fa4 se4' },
  { word: '发量', reading: 'fa4 liang4' },
  { word: '染发剂', reading: 'ran3 fa4 ji4' },
  { word: '洗发水', reading: 'xi3 fa4 shui3' },
  { word: '护发素', reading: 'hu4 fa4 su4' },
  // Already correct in the base lexicon or an earlier curated row; kept here
  // so a future base-lexicon update cannot silently regress the family.
  { word: '头发', reading: 'tou2 fa4' },
  { word: '短发', reading: 'duan3 fa4' },
  { word: '长发', reading: 'chang2 fa4' },
  { word: '发夹', reading: 'fa4 jia1' },
  { word: '发丝', reading: 'fa4 si1' },
  { word: '发梢', reading: 'fa4 shao1' },
  { word: '发小', reading: 'fa4 xiao3' },
  { word: '发型', reading: 'fa4 xing2' },
  { word: '发廊', reading: 'fa4 lang2' },
  { word: '理发', reading: 'li3 fa4' },
  { word: '烫发', reading: 'tang4 fa4' },
  { word: '剪发', reading: 'jian3 fa4' },
  { word: '洗发', reading: 'xi3 fa4' },
  { word: '护发', reading: 'hu4 fa4' },
  { word: '卷发', reading: 'juan3 fa4' },
  { word: '白发', reading: 'bai2 fa4' },
  { word: '金发', reading: 'jin1 fa4' },
  { word: '脱发', reading: 'tuo1 fa4' },
  { word: '白发苍苍', reading: 'bai2 fa4 cang1 cang1' },
  { word: '千钧一发', reading: 'qian1 jun1 yi1 fa4' },
  { word: '令人发指', reading: 'ling4 ren2 fa4 zhi3' },
  { word: '怒发冲冠', reading: 'nu4 fa4 chong1 guan1' },
  { word: '披头散发', reading: 'pi1 tou2 san4 fa4' },
  { word: '鹤发童颜', reading: 'he4 fa4 tong2 yan2' },
])

/** 发 = fā（发生/发出义）in the same leading-character shape: must not be touched. */
export const HAIR_FA_EXCLUSIONS = Object.freeze([
  { word: '出发', phone: 'fa1' },
  { word: '发现', phone: 'fa1' },
  { word: '发生', phone: 'fa1' },
  { word: '开发', phone: 'fa1' },
  { word: '发言', phone: 'fa1' },
  { word: '发财', phone: 'fa1' },
  { word: '发放', phone: 'fa1' },
  { word: '发布', phone: 'fa1' },
  { word: '发表', phone: 'fa1' },
  { word: '发射', phone: 'fa1' },
  { word: '发挥', phone: 'fa1' },
  { word: '发行', phone: 'fa1' },
  { word: '发电', phone: 'fa1' },
  { word: '发烧', phone: 'fa1' },
  { word: '发货', phone: 'fa1' },
  { word: '发火', phone: 'fa1' },
  { word: '发起', phone: 'fa1' },
  { word: '发明', phone: 'fa1' },
  { word: '发芽', phone: 'fa1' },
  { word: '发酵', phone: 'fa1' },
  { word: '发光', phone: 'fa1' },
  { word: '发声', phone: 'fa1' },
  { word: '发愁', phone: 'fa1' },
  { word: '发呆', phone: 'fa1' },
  { word: '发愣', phone: 'fa1' },
  { word: '发炎', phone: 'fa1' },
  { word: '发抖', phone: 'fa1' },
  { word: '发问', phone: 'fa1' },
  { word: '发福', phone: 'fa1' },
  { word: '发迹', phone: 'fa1' },
  { word: '发配', phone: 'fa1' },
  { word: '发落', phone: 'fa1' },
  { word: '发难', phone: 'fa1' },
  { word: '发怔', phone: 'fa1' },
  { word: '散发', phone: 'fa1' },
])

/**
 * 行 = háng（行业义）词族。裸词「那行」有歧义（「那行不行」= 那可以吗），
 * 只钉住能由动词/饭/当等语境确定是行业义的搭配；动词义（进行/行动/行人/
 * 行李等）全部保持 xíng。
 */
export const HANG_INDUSTRY_CASES = Object.freeze([
  { word: '陪酒那行', char: '行', offset: 3, phone: 'hang2', reading: 'pei2 jiu3 na4 hang2 "', boundary: 'tail' },
  { word: '陪酒这行', char: '行', offset: 3, phone: 'hang2', reading: 'pei2 jiu3 zhe4 hang2', boundary: 'none' },
  { word: '陪酒那一行', char: '行', offset: 4, phone: 'hang2', reading: 'pei2 jiu3 na4 yi4 hang2', boundary: 'none' },
  { word: '陪酒这一行', char: '行', offset: 4, phone: 'hang2', reading: 'pei2 jiu3 zhe4 yi4 hang2', boundary: 'none' },
  { word: '干那行', char: '行', offset: 2, phone: 'hang2', reading: 'gan4 na4 hang2', boundary: 'none' },
  { word: '干这行', char: '行', offset: 2, phone: 'hang2', reading: 'gan4 zhe4 hang2', boundary: 'none' },
  { word: '干哪行', char: '行', offset: 2, phone: 'hang2', reading: 'gan4 na3 hang2', boundary: 'none' },
  { word: '做那行', char: '行', offset: 2, phone: 'hang2', reading: 'zuo4 na4 hang2', boundary: 'none' },
  { word: '做这行', char: '行', offset: 2, phone: 'hang2', reading: 'zuo4 zhe4 hang2', boundary: 'none' },
  { word: '做哪行', char: '行', offset: 2, phone: 'hang2', reading: 'zuo4 na3 hang2', boundary: 'none' },
  { word: '入那行', char: '行', offset: 2, phone: 'hang2', reading: 'ru4 na4 hang2', boundary: 'none' },
  { word: '入这行', char: '行', offset: 2, phone: 'hang2', reading: 'ru4 zhe4 hang2', boundary: 'none' },
  { word: '入哪行', char: '行', offset: 2, phone: 'hang2', reading: 'ru4 na3 hang2', boundary: 'none' },
  { word: '吃那行饭', char: '行', offset: 2, phone: 'hang2', reading: 'chi1 na4 hang2 fan4', boundary: 'none' },
  { word: '吃这行饭', char: '行', offset: 2, phone: 'hang2', reading: 'chi1 zhe4 hang2 fan4', boundary: 'none' },
  { word: '吃哪行饭', char: '行', offset: 2, phone: 'hang2', reading: 'chi1 na3 hang2 fan4', boundary: 'none' },
  { word: '那行饭', char: '行', offset: 1, phone: 'hang2', reading: 'na4 hang2 fan4', boundary: 'none' },
  { word: '这行饭', char: '行', offset: 1, phone: 'hang2', reading: 'zhe4 hang2 fan4', boundary: 'none' },
  { word: '哪行饭', char: '行', offset: 1, phone: 'hang2', reading: 'na3 hang2 fan4', boundary: 'none' },
  { word: '那行当', char: '行', offset: 1, phone: 'hang2', reading: 'na4 hang2 dang1', boundary: 'none' },
  { word: '这行当', char: '行', offset: 1, phone: 'hang2', reading: 'zhe4 hang2 dang1', boundary: 'none' },
  { word: '哪行当', char: '行', offset: 1, phone: 'hang2', reading: 'na3 hang2 dang1', boundary: 'none' },
  { word: '干一行', char: '行', offset: 2, phone: 'hang2', reading: 'gan4 yi4 hang2', boundary: 'none' },
  { word: '爱一行', char: '行', offset: 2, phone: 'hang2', reading: 'ai4 yi4 hang2', boundary: 'none' },
  { word: '干这一行', char: '行', offset: 3, phone: 'hang2', reading: 'gan4 zhe4 yi4 hang2', boundary: 'none' },
  { word: '干那一行', char: '行', offset: 3, phone: 'hang2', reading: 'gan4 na4 yi4 hang2', boundary: 'none' },
  { word: '干哪一行', char: '行', offset: 3, phone: 'hang2', reading: 'gan4 na3 yi4 hang2', boundary: 'none' },
  { word: '做这一行', char: '行', offset: 3, phone: 'hang2', reading: 'zuo4 zhe4 yi4 hang2', boundary: 'none' },
  { word: '做那一行', char: '行', offset: 3, phone: 'hang2', reading: 'zuo4 na4 yi4 hang2', boundary: 'none' },
  { word: '做哪一行', char: '行', offset: 3, phone: 'hang2', reading: 'zuo4 na3 yi4 hang2', boundary: 'none' },
  { word: '在这一行', char: '行', offset: 3, phone: 'hang2', reading: 'zai4 zhe4 yi4 hang2', boundary: 'none' },
  // Base lexicon already reads háng; pinned here as family guards.
  { word: '行业', char: '行', offset: 0, phone: 'hang2', reading: 'hang2 ye4', boundary: 'none' },
  { word: '行家', char: '行', offset: 0, phone: 'hang2', reading: 'hang2 jia1', boundary: 'none' },
  { word: '行当', char: '行', offset: 0, phone: 'hang2', reading: 'hang2 dang1', boundary: 'none' },
  { word: '行情', char: '行', offset: 0, phone: 'hang2', reading: 'hang2 qing2', boundary: 'none' },
  { word: '行规', char: '行', offset: 0, phone: 'hang2', reading: 'hang2 gui1', boundary: 'none' },
  { word: '行话', char: '行', offset: 0, phone: 'hang2', reading: 'hang2 hua4', boundary: 'none' },
  { word: '同行', char: '行', offset: 1, phone: 'hang2', reading: 'tong2 hang2', boundary: 'none' },
  { word: '内行', char: '行', offset: 1, phone: 'hang2', reading: 'nei4 hang2', boundary: 'none' },
  { word: '外行', char: '行', offset: 1, phone: 'hang2', reading: 'wai4 hang2', boundary: 'none' },
  { word: '改行', char: '行', offset: 1, phone: 'hang2', reading: 'gai3 hang2', boundary: 'none' },
  { word: '转行', char: '行', offset: 1, phone: 'hang2', reading: 'zhuan3 hang2', boundary: 'none' },
  { word: '三百六十行', char: '行', offset: 4, phone: 'hang2', reading: 'san1 bai3 liu4 shi2 hang2', boundary: 'none' },
  { word: '行行出状元', char: '行', offset: 0, phone: 'hang2', reading: 'hang2 hang2 chu1 zhuang4 yuan2', boundary: 'none' },
])

/** 行 = xíng（行走/可以义）: the bare 那行 ambiguity is deliberately preserved. */
export const HANG_INDUSTRY_EXCLUSIONS = Object.freeze([
  { phrase: '那行不行。', char: '行', occurrence: 1, phone: 'xing2' },
  { phrase: '那行吧。', char: '行', occurrence: 1, phone: 'xing2' },
  { phrase: '行不行？', char: '行', occurrence: 1, phone: 'xing2' },
  { phrase: '行行好。', char: '行', occurrence: 1, phone: 'xing2' },
  { phrase: '我们继续进行讨论。', char: '行', occurrence: 1, phone: 'xing2' },
  { phrase: '他们马上开始行动。', char: '行', occurrence: 1, phone: 'xing2' },
  { phrase: '这种行为不合适。', char: '行', occurrence: 1, phone: 'xing2' },
  { phrase: '他在雨中慢慢地行走。', char: '行', occurrence: 1, phone: 'xing2' },
  { phrase: '汽车在公路上行驶。', char: '行', occurrence: 1, phone: 'xing2' },
  { phrase: '行人要走人行道。', char: '行', occurrence: 1, phone: 'xing2' },
  { phrase: '他提着行李走进车站。', char: '行', occurrence: 1, phone: 'xing2' },
  { phrase: '依法行使自己的权利。', char: '行', occurrence: 1, phone: 'xing2' },
  { phrase: '这是行政机关的决定。', char: '行', occurrence: 1, phone: 'xing2' },
  { phrase: '这个办法行之有效。', char: '行', occurrence: 1, phone: 'xing2' },
])

/**
 * Prefix-steal cases are the structural counterpart of the curated rows: a
 * longer dictionary word starting at the *previous* character (里长 / 学会)
 * captures the first character of the intended word (长期 / 会计), so the
 * intended word never reaches longest-match. The runtime fix is U+200B before
 * the intended word; the discovery side is discoverPrefixStealLeads().
 */
export const PREFIX_STEAL_CASES = Object.freeze([
  {
    word: '长期', char: '长', offset: 0, phone: 'chang2',
    stolenBy: '里长', stolenReading: 'li2 zhang3',
    sentence: '有几家公司在店里长期订餐，必须在十二点之前送到。',
  },
  {
    word: '会计', char: '会', offset: 0, phone: 'kuai4',
    stolenBy: '学会', stolenReading: 'xue2 hui4',
    sentence: '可能是学会计出身的。',
    // The runtime already pins the longer 学会计 row, so the raw dictionary
    // resolves this sentence correctly. The detector unit test uses the base
    // lexicon (no overlay) to prove the underlying steal is still discoverable.
    runtimePinned: true,
  },
])

/**
 * Mirror of pronunciationGuard.overlayProtectedWords(): every 2–6 character Han
 * row of the runtime overlay is protected with U+200B, except the bare 便宜
 * (it would split 占便宜). Dynamic rows only ADD words; the static table stays.
 */
export function overlayProtectedWords(overlayEntries, staticWords = []) {
  // 「便宜」与「便宜的」都不能进保护词表：它们会落在「占便宜」的内部
  // （占|便宜的），保护词扫描会在中间插 U+200B，把「占便宜」整词切断。
  const excluded = new Set(['便宜', '便宜的'])
  const words = new Set(staticWords)
  for (const word of overlayEntries.keys()) {
    const chars = Array.from(word)
    if (chars.length < 2 || chars.length > 6) continue
    if (!chars.every((char) => HAN.test(char))) continue
    if (excluded.has(word)) continue
    words.add(word)
  }
  return [...words].sort(
    (left, right) =>
      Array.from(right).length - Array.from(left).length
      || left.localeCompare(right, 'zh'),
  )
}

/** Prepare text exactly like SherpaDriver does for the current overlay. */
export function prepareRuntimeTextWithOverlay(text, assets, lists = loadWordLists()) {
  const words = overlayProtectedWords(assets.overlay.entries, lists.protectedWords)
  const punctuationResets = applyUtteranceResets(text, words, lists.resetWords)
  return applySeamlessUtteranceResets(
    applyUtteranceResets(
      protectPronunciations(punctuationResets, words),
      words,
      lists.resetWords,
    ),
    lists.seamlessResets,
  )
}

/** appSegments() with the real overlay-derived protected-word list. */
export function appSegmentsWithOverlay(sentence, word, assets, lists = loadWordLists()) {
  return appSegmentsFromPrepared(prepareRuntimeTextWithOverlay(sentence, assets, lists), word)
}

