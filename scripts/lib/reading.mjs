// Dev-only helpers shared by the pronunciation audit scripts. The app never
// imports this file, so manifest/lexicon parsing stays out of the bundle.
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
export const MATCHA_PACK_ID = 'matcha-icefall-zh-baker'

// Neutral phones the Baker acoustic model was trained on. Sharing the data
// file with src/core/tts/bookLexicon.ts keeps the curated table, the automatic
// per-book overlay and the audits under one rule.
export const TRAINED_NEUTRAL_PHONES = new Set(
  readFileSync(join(ROOT, 'src', 'core', 'tts', 'trainedNeutrals.v1.txt'), 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#')),
)

export function parseEntries(text) {
  const entries = new Map()
  for (const line of String(text).split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const [word, ...phones] = trimmed.split(/\s+/)
    // Matcha stores lexicon lines in a map, so the last line for a word wins.
    entries.set(word, phones.join(' '))
  }
  return entries
}

export function parseOverlay(text) {
  const entries = new Map()
  const duplicates = []
  const malformed = []
  for (const [index, line] of String(text).split(/\r?\n/).entries()) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const [word, ...phones] = trimmed.split(/\s+/)
    if (!word || phones.length === 0) {
      malformed.push(`line ${index + 1}: ${trimmed}`)
      continue
    }
    if (entries.has(word)) {
      duplicates.push(`${word} (line ${index + 1})`)
      continue
    }
    entries.set(word, phones.join(' '))
  }
  return { entries, duplicates, malformed }
}

export function parseTokens(text) {
  const tokens = new Set()
  for (const line of String(text).split(/\r?\n/)) {
    const token = line.trim().split(/\s+/)[0]
    if (token) tokens.add(token)
  }
  return tokens
}

// tokens.txt ID 7: the quote token, used as a silent boundary AFTER a word.
// It makes the acoustic model complete the final syllable (jian1: 35ms → 313ms)
// without lengthening the pause, because it merges with the natural pause that
// already followed the word. Do NOT move it inside the word: a comma there
// splits the word ("选、择") and the blank '_' (ID 1) becomes an extra syllable.
// It is not a reading, so every pronunciation check ignores it.
export const BOUNDARY_PHONE = '"'

/**
 * Drop a leading ID-7 silence boundary when the word starts at position 0 of
 * the request being synthesized.
 *
 * The boundary is redundant at the very start of an utterance (it already
 * opens fresh) and the model then compresses the first syllable: in 占便宜没够。
 * the 占 falls to 127.7ms with the boundary and recovers to 220.6ms without it
 * (real WASM, scripts/scratch/probe-zhan-90ms.mjs). Mid-sentence the boundary
 * still earns its keep — dropping it there made pian2 swell to 406ms and merge
 * with its neighbour (polyphones.v1.txt, 第五轮复听) — so only position 0 is
 * exempt.
 *
 * Shared by the audit mirrors (scripts/lib/fusionRisk.mjs,
 * scripts/lib/workerG2p.mjs) so every measurement sees the same token stream
 * as the production worker, which keeps its own copy inside the Worker bundle.
 * 经历 与 谢天谢地 刻意不在名单里：真实 WASM 实测句首去掉前导 " 后第二/第三
 * 音节会被吞（经历 163/70ms vs 198/105ms；谢天谢地 267/174/70/163ms），
 * 见 npm run audit:omission 的 om-0004 / om-0008。
 */
export const REQUEST_START_BOUNDARY_EXEMPT = new Set([
  '占便宜', '地点', '空地', '地图',
])

export function dropLeadBoundaryAtStart(phones, atRequestStart) {
  if (!atRequestStart) return phones
  if (!Array.isArray(phones) || phones.length === 0) return phones
  if (phones[0] !== BOUNDARY_PHONE) return phones
  return phones.slice(1)
}

export function phoneticPhones(reading) {
  return reading.split(/\s+/).filter((phone) => phone && phone !== BOUNDARY_PHONE)
}

export function maxWordLength(entries) {
  let max = 1
  for (const word of entries.keys()) {
    const length = Array.from(word).length
    if (length > max) max = length
  }
  return max
}

/**
 * Longest-match tokenisation that mirrors Matcha's own lexicon lookup: at each
 * character the longest entry wins, otherwise the character stands alone.
 */
export function tokenizeSpans(text, entries, maxLength = maxWordLength(entries)) {
  const chars = Array.from(text)
  const spans = []
  let index = 0
  while (index < chars.length) {
    let matched = ''
    for (let length = Math.min(maxLength, chars.length - index); length >= 1; length -= 1) {
      const candidate = chars.slice(index, index + length).join('')
      if (entries.has(candidate)) {
        matched = candidate
        break
      }
    }
    if (matched) {
      const length = Array.from(matched).length
      spans.push({ word: matched, start: index, end: index + length })
      index += length
    } else {
      spans.push({ word: chars[index], start: index, end: index + 1 })
      index += 1
    }
  }
  return spans
}

const HAN_CHAR = /^\p{Script=Han}$/u

/** Han characters that reach Matcha's single-character fallback without a reading. */
export function findUncoveredHan(text, entries) {
  const chars = Array.from(String(text))
  const maxLength = maxWordLength(entries)
  const uncovered = []
  const scan = (start, end) => {
    for (const span of tokenizeSpans(chars.slice(start, end).join(''), entries, maxLength)) {
      if (Array.from(span.word).length !== 1 || !HAN_CHAR.test(span.word)) continue
      if (entries.has(span.word)) continue
      const charOffset = start + span.start
      uncovered.push({
        char: span.word,
        charOffset,
        context: chars
          .slice(Math.max(0, charOffset - 18), Math.min(chars.length, charOffset + 19))
          .join('')
          .replace(/\s+/g, ' ')
          .trim(),
      })
    }
  }

  let rangeStart = 0
  for (let index = 0; index < chars.length; index += 1) {
    if (chars[index] !== '\u200b' && chars[index] !== '\u2060') continue
    scan(rangeStart, index)
    rangeStart = index + 1
  }
  scan(rangeStart, chars.length)
  return uncovered
}

/** Resolves the reading of the nth occurrence of `char` in `text`. */
export function readingAt(text, char, occurrence, entries) {
  const chars = Array.from(text)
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
  if (target < 0) {
    throw new Error(`“${char}”第 ${occurrence} 次未出现在 ${JSON.stringify(text)}`)
  }
  const span = tokenizeSpans(text, entries).find(
    (item) => target >= item.start && target < item.end,
  )
  if (!span) {
    throw new Error(`无法定位 ${JSON.stringify(text)} 第 ${target + 1} 个字`)
  }
  const reading = entries.get(span.word)
  if (!reading) {
    throw new Error(`词条 ${span.word} 没有读音`)
  }
  return {
    phone: phoneticPhones(reading)[target - span.start],
    word: span.word,
    fallback: Array.from(span.word).length === 1,
  }
}

export async function loadMatchaAssets(overlayText) {
  const manifest = JSON.parse(
    await readFile(join(ROOT, 'public', 'models', 'manifest.json'), 'utf8'),
  )
  const pack = manifest.packs?.find((item) => item.id === MATCHA_PACK_ID)
  if (!pack) throw new Error(`manifest 中找不到 ${MATCHA_PACK_ID}`)
  const lexiconName = pack.model?.config?.lexicon
  const lexiconFile = pack.files?.find((file) => file.name === lexiconName)
  const tokensFile = pack.files?.find((file) => file.name === 'tokens.txt')
  if (!lexiconFile || !tokensFile) {
    throw new Error('manifest 中找不到词典或 tokens.txt')
  }

  const lexiconText = await readFile(
    join(ROOT, 'public', lexiconFile.url.replace(/^\/+/, '')),
    'utf8',
  )
  const tokensText = await readFile(
    join(ROOT, 'public', tokensFile.url.replace(/^\/+/, '')),
    'utf8',
  )
  const lexicon = parseEntries(lexiconText)
  const tokens = parseTokens(tokensText)
  const source =
    overlayText ??
    (await readFile(join(ROOT, 'src', 'core', 'tts', 'polyphones.v1.txt'), 'utf8'))
  const overlay = parseOverlay(source)
  const effective = new Map(lexicon)
  for (const [word, reading] of overlay.entries) effective.set(word, reading)

  return {
    manifest,
    pack,
    lexicon,
    lexiconText,
    tokens,
    tokensText,
    overlay,
    overlayText: source,
    effective,
    maxLength: maxWordLength(effective),
    neutrals: TRAINED_NEUTRAL_PHONES,
  }
}
