// Dev-only mirror of sherpa-tts.worker.js's Matcha G2P core. Keep the
// boundary policy and pinyin fallback in lockstep with the production worker:
// U+2062/U+2063 are acoustic breaths (transparent to lookup), while U+200B,
// U+2060 and U+2061 are hard barriers that split a fresh lookup.
import { pinyin } from 'pinyin-pro'

export const WORD_JOINER = '\u200b'
export const UTTERANCE_RESET = '\u2060'
export const DIALOGUE_RESET = '\u2062'
export const LONG_CLAUSE_RESET = '\u2063'
export const SEAMLESS_UTTERANCE_RESET = '\u2061'

export const HARD_BOUNDARIES = new Set([
  WORD_JOINER, UTTERANCE_RESET, SEAMLESS_UTTERANCE_RESET,
])
export const SOFT_BOUNDARIES = new Set([DIALOGUE_RESET, LONG_CLAUSE_RESET])
export const CONTEXT_POLYPHONES = new Set(
  Array.from('了着得长重行乐处还发觉为好数调降盛一不咳'),
)
const FALLBACK_CONTEXT_CHARS = 4
const HAN_CHAR = /^\p{Script=Han}$/u

// Three-insurance adverbial 地: never a bare pinyin-pro override.
const PLACE_NOUN_SUFFIXES = new Set([
  '营地', '发地', '基地', '场地', '驻地', '圣地', '盆地', '坡地', '湿地', '沙地',
  '草地', '雪地', '荒地', '空地', '土地', '山地', '高地', '耕地', '田地', '宅基地',
  '根据地', '目的地', '原地', '当地', '实地',
])
const DE_BLOCKING_PREFIXES = new Set(['的', '之', '这', '那', '哪', '某', '一', '半', '满', '遍'])
const DE_VERB_HEADS = new Set(Array.from(
  '说问叫喊笑哭叹走跑跳冲看望盯摇点站坐躺跪扑挥拍抓拉推抱指转抬低皱睁闭骂吼道答回向往把从交',
))
const NAME_SURNAMES = new Set(['盖', '朴', '繁', '洗', '任', '华', '纪', '宁', '曾'])
const BLOCKED_AFTER_LAO = new Set(['化', '旧', '练', '实', '年', '婆', '公', '妈'])

function isBlockedNameEntityWord(word, chars, end) {
  const body = Array.from(word)
  return body.length === 2 && body[1] === '老'
    && NAME_SURNAMES.has(body[0])
    && BLOCKED_AFTER_LAO.has(chars[end] ?? '')
}

export function adverbialDeReading({ chars, index, tokens, readings, target }) {
  if (chars[index] !== '地' || !tokens.has('de')) return null
  const contextReading = String(readings?.[target] ?? '').toLowerCase().replace(/0$/, '')
  if (contextReading !== 'de') return null
  const previous = chars[index - 1] ?? ''
  const previous2 = chars[index - 2] ?? ''
  if (DE_BLOCKING_PREFIXES.has(previous)) return null
  if (PLACE_NOUN_SUFFIXES.has(`${previous}地`) || PLACE_NOUN_SUFFIXES.has(`${previous2}${previous}地`)) return null
  const next = chars[index + 1] ?? ''
  const reduplicated = Boolean(previous && previous2 && previous === previous2)
  if (!reduplicated && !DE_VERB_HEADS.has(next)) return null
  return ['de']
}

export function contextWindow(chars, index) {
  const left = []
  for (let cursor = index - 1; cursor >= 0 && left.length < FALLBACK_CONTEXT_CHARS; cursor -= 1) {
    const char = chars[cursor]
    if (HARD_BOUNDARIES.has(char)) break
    if (SOFT_BOUNDARIES.has(char)) continue
    left.unshift(char)
  }
  const right = []
  for (let cursor = index + 1; cursor < chars.length && right.length < FALLBACK_CONTEXT_CHARS; cursor += 1) {
    const char = chars[cursor]
    if (HARD_BOUNDARIES.has(char)) break
    if (SOFT_BOUNDARIES.has(char)) continue
    right.push(char)
  }
  return { text: [...left, chars[index], ...right].join(''), target: left.length }
}

export function logicalWordCandidates(chars, index, maxLength) {
  const candidates = []
  let cursor = index
  while (cursor < chars.length && candidates.length < maxLength) {
    const char = chars[cursor]
    if (HARD_BOUNDARIES.has(char)) break
    if (SOFT_BOUNDARIES.has(char)) {
      cursor += 1
      continue
    }
    candidates.push({ char, index: cursor, end: cursor + 1 })
    cursor += 1
  }
  return candidates
}

export function whitelistedReading(reading, tokens) {
  if (!reading || typeof reading !== 'string') return null
  for (const candidate of [reading, reading.replace(/0$/, '')]) {
    if (tokens.has(candidate)) return [candidate]
  }
  return null
}

function pinyinReadings(text) {
  try {
    return pinyin(text, { type: 'array', toneType: 'num', v: true })
  } catch {
    return null
  }
}

/**
 * Resolve one lexicon lookup exactly as the worker does.
 * Returns null when the worker would report uncovered/unsupported text.
 */
export function resolveWorkerPhones({
  chars,
  index,
  entries,
  tokens,
  maxLength,
  coverageOnly = false,
}) {
  const char = chars[index]
  const candidates = logicalWordCandidates(chars, index, maxLength)
  let word = ''
  let wordEnd = index
  let charOffsets = [index]
  let phones = null
  let invalidEntry = false
  for (let length = candidates.length; length >= 1; length -= 1) {
    const used = candidates.slice(0, length)
    word = used.map((item) => item.char).join('')
    charOffsets = used.map((item) => item.index)
    wordEnd = candidates[length - 1].end
    if (isBlockedNameEntityWord(word, chars, wordEnd)) continue
    const reading = entries.get(word)
    if (reading === undefined) continue
    if (reading === null) invalidEntry = true
    // Keep the ID-7 quote boundary when the lexicon row carries one.
    phones = reading.split(/\s+/).filter(Boolean)
    break
  }

  let matchedLength = wordEnd - index
  if (!phones) {
    if (invalidEntry) return null
    if (coverageOnly && !HAN_CHAR.test(char)) {
      return { word: char, phones: [], end: index + 1, charOffsets: [index], source: 'skipped' }
    }
    if (!HAN_CHAR.test(char)) return null
    const window = contextWindow(chars, index)
    const reading = pinyinReadings(window.text)?.[window.target]
    const fallback = whitelistedReading(reading, tokens)
    if (!fallback) return null
    phones = fallback
    matchedLength = 1
  } else if (Array.from(word).length === 1 && !coverageOnly && char === '地') {
    const window = contextWindow(chars, index)
    const readings = pinyinReadings(window.text)
    const de = adverbialDeReading({ chars, index, tokens, readings, target: window.target })
    if (de) phones = de
  } else if (Array.from(word).length === 1 && !coverageOnly
    && CONTEXT_POLYPHONES.has(char)) {
    const window = contextWindow(chars, index)
    const reading = pinyinReadings(window.text)?.[window.target]
    const contextual = whitelistedReading(reading, tokens)
    if (contextual) phones = contextual
  }

  return {
    word,
    phones,
    end: index + matchedLength,
    charOffsets,
    source: Array.from(word).length === 1 ? 'single' : 'word',
  }
}
