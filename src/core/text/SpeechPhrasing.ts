/**
 * Rule-based semantic pause planning for long Chinese clauses.
 *
 * The model already reads a comma as a natural pause. This planner inserts one
 * after a direct family/title address and before a contrast/consequence
 * conjunction when the preceding clause is long and no punctuation already
 * marks the boundary. It is deliberately conservative: short clauses,
 * sentence-initial connectives, and positions that already have punctuation are
 * never touched, and at most one semantic pause is added.
 *
 * Only `speechText` is changed; the displayed book text stays byte-for-byte the
 * same. The goal is a listener-friendly breath at the semantic seam, not a new
 * sentence or a model-level prosody claim.
 */
export const SEMANTIC_CONNECTIVES = [
  // Contrast: the highest-value pause and the least ambiguous.
  '但是', '可是', '然而', '而是',
  // Consequence / sequence.
  '因此', '因而', '于是', '那么', '然后', '接着', '随后',
  // Condition / concession.
  '如果', '假如', '要是', '虽然', '尽管', '即使', '无论', '不管',
  '只要', '只有', '除非', '由于',
  // Addition / example.
  '而且', '并且', '况且', '何况', '否则', '不然',
  '例如', '比如', '譬如', '尤其是', '特别是',
  '也就是说', '换句话说',
].sort((left, right) => right.length - left.length)

const CLAUSE_END = /[。！？!?；;…\n]/
const ANY_PAUSE = /[，,、：:]/
const HAN = /\p{Script=Han}/gu
const HAN_CHAR = /\p{Script=Han}/u
// C4 long-clause protection: U+2063 is a dedicated fixed 35ms micro-gap,
// independent of the dialogue U+2062 setting (40–80ms). It changes only
// speechText, never the displayed book text.
const LONG_CLAUSE_RESET = '\u2063'
const ASPECT_PARTICLE = /[了过着]/
const DEMONSTRATIVE = /[此之其该]/
const ASPECT_COMPOUNDS = new Set([
  // 了
  '了解', '了结', '为了', '除了', '算了', '罢了',
  // 过
  '过去', '过来', '经过', '通过', '不过', '难过', '超过',
  '透过', '路过', '越过', '度过', '走过',
  // 着
  '着急', '着迷', '接着', '沿着', '随着', '朝着', '向着',
  '当着', '意味着',
])
// D2: the high-value aspect + demonstrative seam (了/过/着 + 此/之/其/该)
// keeps the original 12/6 gate. The generic aspect + 4-char-tail seam is
// tightened to 16/8 so ordinary long sentences are no longer split needlessly
// (听测确认 35ms 微气口对普通句无明显收益甚至有微卡顿).
const LONG_CLAUSE_MIN_CHARS = 12
const LONG_CLAUSE_MIN_BEFORE = 6
const LONG_CLAUSE_MIN_AFTER = 4
const GENERIC_MIN_CHARS = 16
const GENERIC_MIN_BEFORE = 8
const SEMANTIC_COMMA = '，'
const VOCATIVE = /(^|[“”‘’「」『』（）()\s])((?:叔叔|阿姨|爷爷|奶奶|外公|外婆|舅舅|姑姑|老师|师傅|医生|先生|女士|大哥|大姐|同志|同学|小朋友))(您|你)(?![的])/u

export interface SpeechPhrasingOptions {
  /** Minimum Han characters before the conjunction. */
  minCharsBefore?: number
  /** Minimum Han characters after the conjunction. */
  minCharsAfter?: number
  /** Never insert more than this many commas in one speech unit. */
  maxBreaths?: number
}

const DEFAULTS: Required<SpeechPhrasingOptions> = {
  minCharsBefore: 14,
  minCharsAfter: 8,
  maxBreaths: 1,
}

function countHan(text: string): number {
  return text.match(HAN)?.length ?? 0
}

function isPause(char: string): boolean {
  return CLAUSE_END.test(char) || ANY_PAUSE.test(char)
}

function findWordAt(text: string, index: number): string | null {
  for (const word of SEMANTIC_CONNECTIVES) {
    if (text.startsWith(word, index)) return word
  }
  return null
}

/**
 * C4: protect one unpaused long clause at an aspect+demonstrative (or aspect+
 * four-character phrase) boundary. The worker turns the marker into a separate
 * Matcha request joined by the dialogue short-gap setting; the marker is OOV
 * for the G2P front end and never reaches the model as a token.
 *
 * Deliberately generic: no single character is hard-coded as the target, and
 * short/already-paused clauses are left untouched. At most one seam is added.
 */
export function planLongClauseBreak(input: string): string {
  const text = String(input)
  if (!text || text.includes(LONG_CLAUSE_RESET)) return text
  // A comma/semicolon is a clause boundary, not a reason to skip the whole
  // sentence: each sub-clause gets its own independent long-clause check.
  return text.split(/([，,；;])/u).map((part) => planOneClauseBreak(part)).join('')
}

function planOneClauseBreak(part: string): string {
  const chars = Array.from(part)
  const totalHan = chars.filter((char) => HAN_CHAR.test(char)).length
  // Lowest gate: a demonstrative seam can be as short as 12 Han. Generic seams
  // require more (GENERIC_MIN_CHARS), checked per candidate below.
  if (totalHan < LONG_CLAUSE_MIN_CHARS) return part

  let generic: string | null = null
  for (let index = 0; index < chars.length - 1; index += 1) {
    if (!ASPECT_PARTICLE.test(chars[index]!)) continue
    const next = chars[index + 1]!
    if (!HAN_CHAR.test(next) || ASPECT_PARTICLE.test(next)) continue
    // 了解/了结/为了、过去/过来/经过/通过、着急/着迷/接着 等固定词不能拆。
    // Some compounds have the aspect character in the second slot (为了/经过/通过).
    if (ASPECT_COMPOUNDS.has(`${chars[index]}${next}`)) continue
    if (index > 0 && ASPECT_COMPOUNDS.has(`${chars[index - 1]}${chars[index]}`)) continue
    let before = 0
    for (let cursor = 0; cursor <= index; cursor += 1) {
      if (HAN_CHAR.test(chars[cursor]!)) before += 1
    }
    const split = `${chars.slice(0, index + 1).join('')}${LONG_CLAUSE_RESET}${chars.slice(index + 1).join('')}`
    // A following demonstrative is the highest-value seam: keep the original
    // 12/6 gate so e.g. "…看穿了此偷梁换柱之法" still gets U+2063.
    if (DEMONSTRATIVE.test(next)) {
      if (before >= LONG_CLAUSE_MIN_BEFORE) return split
      continue
    }
    // Generic aspect + 4-char-tail seam: tightened to 16/8. Ordinary long
    // sentences no longer get a low-value 35ms micro-gap (D2 listening result).
    if (before < GENERIC_MIN_BEFORE || totalHan < GENERIC_MIN_CHARS) continue
    let after = 0
    for (let cursor = index + 1; cursor < chars.length && !CLAUSE_END.test(chars[cursor]!); cursor += 1) {
      if (HAN_CHAR.test(chars[cursor]!)) after += 1
    }
    if (after >= LONG_CLAUSE_MIN_AFTER && !generic) generic = split
  }
  return generic ?? part
}

/**
 * Adds a comma after a conservative direct address, or at most one semantic
 * comma before a safe conjunction. Both transformations only affect speechText
 * and are idempotent.
 */
export function planSpeechPhrasing(
  input: string,
  options: SpeechPhrasingOptions = {},
): string {
  const text = String(input)
  if (!text) return text
  const { minCharsBefore, minCharsAfter, maxBreaths } = {
    ...DEFAULTS,
    ...options,
  }
  if (maxBreaths <= 0) return text
  const addressed = text.replace(VOCATIVE, '$1$2，$3')
  if (addressed !== text) return planLongClauseBreak(addressed)
  // A clause that already has any pause punctuation is left alone. This keeps
  // the planner from stacking a second pause in an already-phrased sentence and
  // also makes a second pass idempotent: the inserted comma is now a pause.
  if (ANY_PAUSE.test(text)) return planLongClauseBreak(text)

  const insertions: number[] = []
  let lastBoundary = 0
  let index = 0
  while (index < text.length) {
    const char = text[index]!
    if (isPause(char)) {
      lastBoundary = index + 1
      index += 1
      continue
    }

    const word = findWordAt(text, index)
    if (!word) {
      index += 1
      continue
    }

    const before = text.slice(lastBoundary, index)
    if (countHan(before) < minCharsBefore) {
      index += word.length
      continue
    }

    let afterEnd = index + word.length
    while (afterEnd < text.length && !isPause(text[afterEnd]!)) afterEnd += 1
    const after = text.slice(index + word.length, afterEnd)
    if (countHan(after) < minCharsAfter) {
      index += word.length
      continue
    }

    insertions.push(index)
    if (insertions.length >= maxBreaths) break
    index += word.length
  }

  if (!insertions.length) return planLongClauseBreak(text)
  let result = text
  for (let cursor = insertions.length - 1; cursor >= 0; cursor -= 1) {
    const position = insertions[cursor]!
    result = `${result.slice(0, position)}${SEMANTIC_COMMA}${result.slice(position)}`
  }
  return planLongClauseBreak(result)
}
