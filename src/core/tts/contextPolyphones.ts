/**
 * Single source of truth for context-dependent polyphone characters.
 *
 * The production worker keeps an inline copy (classic Worker script, no
 * imports); tests/SherpaWorker.test.ts asserts that copy stays byte-identical
 * to CONTEXT_POLYPHONES below. Dev mirrors read this file directly.
 *
 * 地 is intentionally NOT in the worker context set: noun/particle 地 is
 * resolved by nounDeReading(), while the per-book lexicon quota needs to
 * recognise 地 as a high-risk character. Hence the two derived sets.
 */
export const CONTEXT_POLYPHONE_CHARS =
  '了着得长重行乐处还发觉为好数调降盛一不咳地应露单差转藏空相背种中会将难舍兴落几看塞度鲜当传分曲挑剥宁都参量作干薄间弹散解卷似'

/** G2P fallback: single-character lexicon hits that may need context. */
export const CONTEXT_POLYPHONES = new Set(
  Array.from(CONTEXT_POLYPHONE_CHARS.replace('地', '')),
)

/** Per-book lexicon quota: also protects 地 rows. */
export const BOOK_CONTEXT_POLYPHONES = new Set(
  Array.from(CONTEXT_POLYPHONE_CHARS),
)
