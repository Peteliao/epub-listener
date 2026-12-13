/**
 * Single source of truth for inter-utterance pauses.
 *
 * Previously the player, the remaining-time estimator and the model's own
 * silenceScale each carried a different set of numbers. Anything that needs a
 * pause duration must go through sentenceGapMs so the estimate matches what
 * the listener actually hears.
 */
const CLOSERS = new Set([
  '”', '’', '」', '』', '）', '】', '》', '〉', '〕',
  '］', '｝', '"', "'", ')', ']', '}',
])

export const TERMINAL = /[。！？!?.…]/
export const CLAUSE = /[，,、；;：:—–―]/

export const PAUSE_MS = {
  terminal: 210,
  clause: 120,
  default: 170,
  paragraph: 280,
  group: 110,
  groupParagraph: 320,
} as const

/**
 * D1: Worker-side utterance-join gaps. Single source for the three constants
 * duplicated in SherpaDriver / settings.ts / sherpa-tts.worker.js. The Worker is
 * a classic script and cannot import TS, so it keeps a mirrored copy — keep the
 * two in sync (see F2 for the eventual TS extraction).
 */
export const WORKER_GAP_MS = {
  dialogueDefault: 60,
  dialogueMin: 40,
  dialogueMax: 80,
  utteranceReset: 120,
  longClause: 35,
} as const

/**
 * D1: scale a Worker join gap by the pause preset and speech rate. Uses the
 * same scale / sqrt(rate) rule as sentenceGapMs, with safety bounds. At the
 * default scale=1 and rate=1 the result is byte-identical to the raw gap.
 */
export function scaledWorkerGapMs(
  baseMs: number,
  scale = 1,
  rate = 1,
  bounds: { min?: number; max?: number } = {},
): number {
  const preference = Math.min(1.5, Math.max(0.5, scale || 1))
  const speechRate = Math.min(2, Math.max(0.5, rate || 1))
  const rateScale = speechRate === 1 ? 1 : Math.sqrt(speechRate)
  const scaled = (baseMs * preference) / rateScale
  const min = bounds.min ?? 0
  const max = bounds.max ?? Number.POSITIVE_INFINITY
  return Math.round(Math.min(max, Math.max(min, scaled)))
}

/**
 * Returns the final character that carries prosody, skipping closing quotes and
 * brackets so `他说：“好。”` is recognised as a full stop, not a quote mark.
 */
export function lastSpeechChar(text: string): string {
  let index = text.length - 1
  while (index >= 0) {
    const char = text[index]!
    if (!/\s/.test(char) && !CLOSERS.has(char)) return char
    index -= 1
  }
  return ''
}

export interface SentenceGapOptions {
  paragraphEnd?: boolean
  /** Playback speed; the model's own pauses shrink with it, so ours must too. */
  rate?: number
  /** The text was spoken as one grouped utterance, not a single sentence. */
  grouped?: boolean
  /** User preference from the pause preset. */
  scale?: number
}

/** Silence the player inserts after a sentence. */
export function sentenceGapMs(
  text: string,
  options: SentenceGapOptions = {},
): number {
  let gap: number
  if (options.grouped) {
    gap = options.paragraphEnd ? PAUSE_MS.groupParagraph : PAUSE_MS.group
  } else {
    const last = lastSpeechChar(text)
    gap = PAUSE_MS.default
    if (TERMINAL.test(last)) gap = PAUSE_MS.terminal
    else if (CLAUSE.test(last)) gap = PAUSE_MS.clause
    if (options.paragraphEnd) gap += PAUSE_MS.paragraph
  }

  const preference = Math.min(1.5, Math.max(0.5, options.scale ?? 1))
  gap *= preference

  // A fixed gap feels twice as long at 2x. Dividing by sqrt(rate) keeps it
  // proportionate without making fast playback sound clipped together.
  const rate = Math.min(2, Math.max(0.5, options.rate ?? 1))
  const rateScale = rate === 1 ? 1 : Math.sqrt(rate)
  return Math.round(gap / rateScale)
}
