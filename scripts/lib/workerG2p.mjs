// Dev-only mirror of sherpa-tts.worker.js's Matcha G2P core. Keep the
// boundary policy and pinyin fallback in lockstep with the production worker:
// U+2062/U+2063 are acoustic breaths (transparent to lookup), while U+200B,
// U+2060 and U+2061 are hard barriers that split a fresh lookup.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pinyin } from 'pinyin-pro'
import {
  dropLeadBoundaryAtStart, REQUEST_START_BOUNDARY_EXEMPT, ROOT, TRAINED_NEUTRAL_PHONES,
} from './reading.mjs'

export const WORD_JOINER = '\u200b'
export const UTTERANCE_RESET = '\u2060'
export const DIALOGUE_RESET = '\u2062'
export const LONG_CLAUSE_RESET = '\u2063'
export const SEAMLESS_UTTERANCE_RESET = '\u2061'

// U+200B stays a hard boundary for lexicon longest-match, but it is transparent
// to pinyin context. Sync with LOOKUP_HARD_BOUNDARIES / CONTEXT_HARD_BOUNDARIES
// in sherpa-tts.worker.js.
export const HARD_BOUNDARIES = new Set([
  WORD_JOINER, UTTERANCE_RESET, SEAMLESS_UTTERANCE_RESET,
])
export const LOOKUP_HARD_BOUNDARIES = HARD_BOUNDARIES
export const CONTEXT_HARD_BOUNDARIES = new Set([
  UTTERANCE_RESET, SEAMLESS_UTTERANCE_RESET,
])
export const SOFT_BOUNDARIES = new Set([DIALOGUE_RESET, LONG_CLAUSE_RESET])
// Read the canonical source so the dev mirror can never drift from the app's
// policy. 地 stays out of the worker set (nounDeReading owns it).
const CANONICAL_SOURCE = readFileSync(
  resolve(ROOT, 'src/core/tts/contextPolyphones.ts'), 'utf8',
)
const canonicalMatch = /CONTEXT_POLYPHONE_CHARS\s*=\s*'([^']+)'/.exec(CANONICAL_SOURCE)
if (!canonicalMatch) throw new Error('contextPolyphones.ts: 找不到 CONTEXT_POLYPHONE_CHARS')
export const CONTEXT_POLYPHONE_CHARS = canonicalMatch[1]
export const CONTEXT_POLYPHONES = new Set(
  Array.from(CONTEXT_POLYPHONE_CHARS.replace('地', '')),
)
const FALLBACK_CONTEXT_CHARS = 6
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

// B1: mirror of the runtime's high-precision noun 地 test. The default stays
// `de` (particle); only these unambiguous noun contexts flip to `di4`.
// Keep this list byte-for-byte in sync with sherpa-tts.worker.js nounDeReading.
const DE_NOUN_FOLLOWERS = new Set(Array.from('上下里面方中边带界势形点步'))
const DE_NOUN_PREFIXES = new Set(Array.from('之扫种落占荒天田整工山本空驻基阵盆'))
const DE_ANCIENT_STATES = new Set(Array.from('鲁晋秦卫赵'))
const DE_ADVERBIAL_STEMS = new Set([
  ...Array.from('猛啪忽倏霍蓦突怎恁'),
  '剧烈', '拼命', '小心', '平静', '详细', '耐心', '本能', '艰难', '吃力', '认真',
  '突兀', '缓慢', '清脆', '痛苦', '呆滞', '局促', '迟钝', '狰狞', '默契', '整齐',
  '无力', '残破', '笨拙', '坚定', '犹豫', '兴奋', '疲惫', '温柔', '愤怒', '惊讶',
  '疑惑', '尴尬', '无奈', '轻松', '沉重', '迅速', '果断', '从容', '熟练', '仔细',
  '马虎', '随意', '刻意', '故意', '连忙', '赶忙', '立即', '马上', '立刻', '徐徐',
  '冉冉', '翩翩', '风霜', '悄悄', '慢慢', '勇敢', '优雅',
  '奇迹般', '孤零零', '硬邦邦', '颤巍巍', '扑簌簌', '慢吞吞', '湿漉漉', '黑压压',
  '亮晶晶', '绿油油', '红彤彤', '白茫茫', '金灿灿', '沉甸甸', '轻飘飘', '热腾腾',
  '冷冰冰', '急匆匆', '懒洋洋', '气冲冲', '兴冲冲', '笑眯眯', '醉醺醺', '毛茸茸',
  '雾蒙蒙', '水汪汪', '光秃秃', '脏兮兮', '香喷喷',
  '小心翼翼', '生机勃勃', '气喘吁吁', '严丝合缝', '不厌其烦', '无精打采',
  '声嘶力竭', '紧锣密鼓', '欢天喜地', '乱七八糟', '不知所措', '毫不犹豫',
  '情不自禁', '不由自主', '专心致志', '聚精会神', '全神贯注', '漫不经心',
  '若无其事', '若有所思', '意味深长', '语重心长', '兴高采烈', '心平气和',
  '目不转睛', '屏息凝神', '蹑手蹑脚', '慢条斯理', '有条不紊', '从容不迫',
  '镇定自若', '手忙脚乱', '惊慌失措', '狼狈不堪', '筋疲力尽', '精疲力竭',
  '汗流浃背', '泪流满面', '热泪盈眶', '咬牙切齿', '勃然大怒', '暴跳如雷',
  '心满意足', '如释重负', '恍然大悟', '茅塞顿开', '目瞪口呆', '面面相觑',
  '异口同声', '不约而同', '煞有介事', '旁若无人', '目中无人', '自得其乐',
  '悠然自得', '怡然自得', '心安理得', '理直气壮', '义正词严', '苦口婆心',
  '循循善诱', '孜孜不倦', '锲而不舍', '持之以恒', '坚持不懈', '全心全意',
  '竭尽全力', '不遗余力', '费尽心机', '绞尽脑汁', '冥思苦想', '左思右想',
  '胡思乱想', '异想天开', '想入非非', '心不在焉', '三心二意', '一心一意',
  '半信半疑', '深信不疑', '毫无疑问', '不可否认', '不言而喻', '显而易见',
  '理所当然', '顺理成章', '水到渠成', '瓜熟蒂落', '一气呵成', '一鼓作气',
  '一蹴而就', '一劳永逸', '一举两得', '一箭双雕', '一石二鸟', '事半功倍',
  '事倍功半', '适得其反', '弄巧成拙', '画蛇添足', '多此一举', '锦上添花',
  '雪中送炭', '雨后春笋', '层出不穷', '络绎不绝', '川流不息', '人山人海',
  '门庭若市', '车水马龙', '鸦雀无声', '万籁俱寂', '寂静无声', '悄无声息',
  '轻手轻脚', '大步流星', '健步如飞', '风驰电掣', '电光石火', '瞬息万变',
  '变化多端', '五花八门', '各式各样', '各种各样', '形形色色', '林林总总',
])
const DE_NOUN_PHRASE_BLOCKLIST = new Set([
  '面对', '面向', '面露', '点头', '步入', '步出', '带来', '带着', '带领',
  '上楼', '上去', '上来', '下楼', '下去', '下来', '方便', '方向', '方式',
])

function isAdverbialStemBefore(chars, index) {
  // Skip U+200B: it is a lexicon boundary, not a semantic one, so 坚定\u200b地点头
  // still sees 坚定 as the adverbial stem. Keep in sync with the worker.
  let end = index
  let one = ''
  while (end > 0) {
    one = chars[end - 1] ?? ''
    if (one === WORD_JOINER) { end -= 1; continue }
    break
  }
  if (!one) return false
  let cursor = end - 1
  let twoBefore = ''
  while (cursor > 0) {
    const ch = chars[cursor - 1] ?? ''
    if (ch === WORD_JOINER) { cursor -= 1; continue }
    twoBefore = ch
    break
  }
  if (one === twoBefore && one) return true
  if (DE_ADVERBIAL_STEMS.has(one) || DE_ADVERBIAL_STEMS.has(twoBefore + one)) return true
  return false
}

function adjacentChar(chars, index, step) {
  let cursor = index + step
  while (cursor >= 0 && cursor < chars.length && chars[cursor] === WORD_JOINER) {
    cursor += step
  }
  return chars[cursor] ?? ''
}

export function nounDeReading({ chars, index, tokens }) {
  if (chars[index] !== '地' || !tokens.has('di4')) return null
  const previous = adjacentChar(chars, index, -1)
  const next = adjacentChar(chars, index, 1)
  const nextTwo = next + adjacentChar(chars, index, 2)
  if (DE_ANCIENT_STATES.has(previous)) return ['di4']
  if (DE_NOUN_PREFIXES.has(previous)) return ['di4']
  if (previous === '、' || next === '、') return ['di4']
  if (isAdverbialStemBefore(chars, index)) return null
  if (DE_NOUN_PHRASE_BLOCKLIST.has(nextTwo)) return null
  if (DE_NOUN_FOLLOWERS.has(next)) return ['di4']
  return null
}

// Kept for the audit mirror; no longer called by the runtime (B1).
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
    if (CONTEXT_HARD_BOUNDARIES.has(char)) break
    if (char === WORD_JOINER || SOFT_BOUNDARIES.has(char)) continue
    left.unshift(char)
  }
  const right = []
  for (let cursor = index + 1; cursor < chars.length && right.length < FALLBACK_CONTEXT_CHARS; cursor += 1) {
    const char = chars[cursor]
    if (CONTEXT_HARD_BOUNDARIES.has(char)) break
    if (char === WORD_JOINER || SOFT_BOUNDARIES.has(char)) continue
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

export function whitelistedReading(reading, tokens, strict = false) {
  if (!reading || typeof reading !== 'string') return null
  for (const candidate of [reading, reading.replace(/0$/, '')]) {
    if (!tokens.has(candidate)) continue
    if (strict && !/[1-4]$/.test(candidate)
      && !TRAINED_NEUTRAL_PHONES.has(String(candidate).toLowerCase())) continue
    return [candidate]
  }
  return null
}

const TONED_FALLBACKS = new Map([['er', 'er2']])

export function safeReading(reading, tokens, strict = true) {
  const direct = whitelistedReading(reading, tokens, strict)
  if (direct) return direct
  const toned = TONED_FALLBACKS.get(String(reading ?? '').toLowerCase())
  return toned ? whitelistedReading(toned, tokens, strict) : null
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
  atRequestStart = true,
  atSpokenStart = true,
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
    // B1 fix: don't let a 地-initial lexicon word (地面/地点/地上 …) steal a
    // particle 地 after an adverbial stem (勇敢地面对 → 勇敢 + 地 + 面对).
    if (length > 1 && word[0] === '地' && isAdverbialStemBefore(chars, index)) continue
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
    const fallback = safeReading(reading, tokens, true)
    if (!fallback) return null
    phones = fallback
    matchedLength = 1
  } else if (Array.from(word).length === 1 && !coverageOnly && char === '地') {
    // B1: default `de`; only high-precision noun contexts flip to `di4`.
    const noun = nounDeReading({ chars, index, tokens })
    if (noun) phones = noun
  } else if (Array.from(word).length === 1 && !coverageOnly
    && CONTEXT_POLYPHONES.has(char)) {
    const window = contextWindow(chars, index)
    const reading = pinyinReadings(window.text)?.[window.target]
    const contextual = safeReading(reading, tokens, true)
    if (contextual) phones = contextual
  }

  // A leading ID-7 silence boundary at the very start of the request is
  // redundant and compresses the first syllable; mirror the worker's rule.
  // Only the request start is exempt — a U+2060/U+2061 reset deliberately opens
  // a fresh unit in front of the words whose omission was confirmed.
  // "Request start" is tracked by the caller as "no spoken token emitted yet",
  // not char index 0: leading OOV punctuation or U+200B still opens fresh.
  phones = dropLeadBoundaryAtStart(
    phones,
    atRequestStart !== false && atSpokenStart && REQUEST_START_BOUNDARY_EXEMPT.has(word),
  )

  return {
    word,
    phones,
    end: index + matchedLength,
    charOffsets,
    source: Array.from(word).length === 1 ? 'single' : 'word',
  }
}
