/**
 * F4: read-only "book pronunciation checkup" counters. These NEVER change a
 * reading — they only describe what the reader would encounter, using the same
 * policy as v0.5.0 production so the numbers match what is actually heard.
 *
 * Counters (one pass, no extra model calls):
 *  - rareHan:     GB2312-outside characters with no single-char row, minus the
 *                 six model-gap phones already aliased at runtime and the
 *                 shei2 words fixed in A1.
 *  - nativeFallback: sentences that still hand text to the native frontend
 *                 AFTER expandAllNumbers (kana / residual digits) — plain
 *                 numbers must NOT be counted (A3 + Worker DIGIT_PHONES cover).
 *  - standaloneDe: 落单「地」candidates whose noun/particle reading needs review.
 *  - weakNeutral:  sentence-final 啊/呀/哦/哟/呗 whose neutral phone is untrained.
 *  - polyphoneConflicts: context-polyphone chars falling back to a single-char
 *                 base reading inside the sentence.
 */
import { normalizeSpeechText } from '../text/TextNormalizer'

const HAN = /\p{Script=Han}/u
const KANA = /[\u3040-\u30ff]/u
// Mirrors PHONE_ALIASES in sherpa-tts.worker.js — model-gap chars are covered.
const ALIASED_CHARS = new Set(Array.from('谁这忒哼嗯'))
const WEAK_NEUTRALS = new Set(Array.from('啊呀哦哟呗'))
const CONTEXT_POLYPHONES = new Set(Array.from('了着得地长重行乐处还发觉为好数调降盛一不咳'))

export interface BookDiagnostics {
  rareHan: number
  nativeFallback: number
  standaloneDe: number
  weakNeutral: number
  polyphoneConflicts: number
}

export function emptyDiagnostics(): BookDiagnostics {
  return { rareHan: 0, nativeFallback: 0, standaloneDe: 0, weakNeutral: 0, polyphoneConflicts: 0 }
}

/**
 * @param sentence  raw sentence from the book
 * @param effective the runtime lexicon map (word -> reading)
 * @param knownWord precomputed mask from the book-lexicon tokenize pass (a char
 *                  covered by a multi-char word is not "standalone").
 */
export function diagnoseSentence(
  sentence: string,
  effective: Map<string, string>,
  knownWord: readonly boolean[] = [],
): BookDiagnostics {
  const out = emptyDiagnostics()
  const chars = Array.from(sentence)

  // Native fallback: expand with the production policy, then look for what the
  // application G2P still cannot voice (kana / residual digits). Plain numbers
  // are expanded and therefore NOT counted.
  const expanded = normalizeSpeechText(sentence, { expandAllNumbers: true })
  if (KANA.test(expanded) || (/\d/.test(expanded) && !/[A-Za-z]/.test(expanded))) {
    out.nativeFallback += 1
  }

  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index]!
    if (!HAN.test(char)) continue
    // Rare Han: no single-char row and not already aliased/fixed at runtime.
    if (!effective.has(char) && !ALIASED_CHARS.has(char)) out.rareHan += 1
    // Standalone 地 candidate: a 地 not covered by a multi-char lexicon word.
    if (char === '地' && !knownWord[index]) out.standaloneDe += 1
    // Sentence-final weak neutral particle.
    if (WEAK_NEUTRALS.has(char) && index === chars.length - 1) out.weakNeutral += 1
    // Context polyphone falling back to a single-char base reading.
    if (CONTEXT_POLYPHONES.has(char) && !knownWord[index] && effective.has(char)) {
      out.polyphoneConflicts += 1
    }
  }
  return out
}

export function addDiagnostics(target: BookDiagnostics, delta: BookDiagnostics): void {
  target.rareHan += delta.rareHan
  target.nativeFallback += delta.nativeFallback
  target.standaloneDe += delta.standaloneDe
  target.weakNeutral += delta.weakNeutral
  target.polyphoneConflicts += delta.polyphoneConflicts
}
