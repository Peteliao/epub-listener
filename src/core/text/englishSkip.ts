export interface SpeechChunkLike {
  engine: 'ai' | 'system'
  lang: 'zh' | 'en'
  text?: string
}

// Short Latin/alphanumeric fragments that are part of Chinese lexicalised
// terms (X光 / B超 / A4纸 / 3D电影). Dropping them on an iOS lock screen
// removes a syllable the listener still needs; speaking them with the system
// English voice is awkward but far better than silence. Do not force them
// into the Chinese G2P path with invented homophones.
const LOCK_SCREEN_KEEP = new Set(['X', 'B', 'A4', '3D'])

export interface EnglishSkipContext {
  /** User preference. */
  enabled: boolean
  /** The offline AI engine carries Chinese while locked. */
  aiMode: boolean
  hidden: boolean
  ios: boolean
}

/**
 * iOS suspends speechSynthesis the moment the screen locks, while the offline
 * voice keeps playing through the media element. Skipping English chunks is
 * the only way to keep the reading chain moving on-device.
 */
export function shouldSkipEnglishChunk(
  chunk: SpeechChunkLike,
  context: EnglishSkipContext,
): boolean {
  const text = chunk.text?.trim().toUpperCase()
  if (text && LOCK_SCREEN_KEEP.has(text)) return false
  return (
    context.enabled &&
    context.aiMode &&
    context.hidden &&
    context.ios &&
    chunk.engine === 'system' &&
    chunk.lang === 'en'
  )
}
