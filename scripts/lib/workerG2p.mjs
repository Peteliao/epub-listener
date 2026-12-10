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
  Array.from('了着得长重行乐处还发觉为好数调降盛一不'),
)
const FALLBACK_CONTEXT_CHARS = 4
const HAN_CHAR = /^\p{Script=Han}$/u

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
