// Token-level pronunciation overlay for the mili worker (P1).
//
// mili's Rust frontend produces a `zh-en-l1-1` token stream per sentence
// (v0.3.x; `zh-l1-1` had the same Mandarin initial/final symbols for Han):
// `{ symbols: string[], tones: number[], pinyin: string[], symbol_spans }`.
// Every Chinese syllable is one optional initial symbol + one final symbol; the
// final carries the tone (5 = neutral). This file maps the app's overlay rows
// (`词 pinyin...`, the same text patched into Matcha's lexicon) onto that token
// stream by splicing the symbols/tones covered by a word's character spans.
//
// Pure, DOM-free and shared by the worker (import) and unit tests.
;(function (root) {
  'use strict'

  const INITIALS = [
    'b', 'p', 'm', 'f', 'd', 't', 'n', 'l', 'g', 'k', 'h', 'j', 'q', 'x',
    'zh', 'ch', 'sh', 'r', 'z', 'c', 's',
  ]
  const FINALS = [
    'a', 'o', 'e', 'i', 'u', 'ü', 'ai', 'ei', 'ao', 'ou', 'ia', 'ie', 'iao',
    'iu', 'ua', 'uo', 'uai', 'ui', 'üe', 'an', 'en', 'ang', 'eng', 'ong',
    'ian', 'in', 'iang', 'ing', 'iong', 'uan', 'un', 'uang', 'ueng', 'üan',
    'ün', 'er', 'ir', 'iz',
  ]
  const INITIAL_SET = new Set(INITIALS)
  const FINAL_SET = new Set(FINALS)
  const HAN = /^\p{Script=Han}+$/u

  function finishSyllable(initial, final, tone) {
    if (!FINAL_SET.has(final)) return null
    if (initial !== null && !INITIAL_SET.has(initial)) return null
    return { initial, final, tone }
  }

  function parseBase(raw, tone) {
    const specials = {
      'ê': ['e', 'e'],
      hm: ['h', 'eng'],
      hng: ['h', 'eng'],
      m: ['m', 'o'],
      n: [null, 'en'],
      ng: [null, 'eng'],
      wong: [null, 'ueng'],
    }
    if (Object.prototype.hasOwnProperty.call(specials, raw)) {
      const [initial, final] = specials[raw]
      return { initial, final, tone }
    }
    if (raw.startsWith('y')) {
      const rem = raw.slice(1)
      let final
      if (rem === 'i' || rem === 'in' || rem === 'ing') final = rem
      else if (rem === 'ou') final = 'iu'
      else if (rem === 'o') final = 'o'
      else if (rem.startsWith('u')) final = `ü${rem.slice(1)}`
      else if (rem.startsWith('ü')) final = rem
      else final = `i${rem}`
      return finishSyllable(null, final, tone)
    }
    if (raw.startsWith('w')) {
      const rem = raw.slice(1)
      let final
      if (rem === 'u') final = 'u'
      else if (rem === 'ei') final = 'ui'
      else if (rem === 'en') final = 'un'
      else final = `u${rem}`
      return finishSyllable(null, final, tone)
    }
    let initial = null
    let rest = raw
    if (raw.startsWith('zh') || raw.startsWith('ch') || raw.startsWith('sh')) {
      initial = raw.slice(0, 2)
      rest = raw.slice(2)
    } else if (INITIAL_SET.has(raw[0])) {
      initial = raw[0]
      rest = raw.slice(1)
    }
    let final = rest
    if ((initial === 'j' || initial === 'q' || initial === 'x') && final.startsWith('u')) {
      final = `ü${final.slice(1)}`
    } else if (
      (initial === 'zh' || initial === 'ch' || initial === 'sh' || initial === 'r') &&
      final === 'i'
    ) {
      final = 'ir'
    } else if ((initial === 'z' || initial === 'c' || initial === 's') && final === 'i') {
      final = 'iz'
    }
    if (final === 'iou') final = 'iu'
    else if (final === 'uei') final = 'ui'
    else if (final === 'uen') final = 'un'
    else if (final === 'io') final = 'o'
    return finishSyllable(initial, final, tone)
  }

  /** Numbered pinyin (`yin2`, `hang2`, `lu:4`, `nv3`, `le5`) → syllable tokens. */
  function parsePinyin(input) {
    let text = String(input == null ? '' : input).trim().toLowerCase()
    if (!text) return null
    let tone = 5
    const last = text[text.length - 1]
    if (last >= '1' && last <= '5') {
      tone = Number(last)
      text = text.slice(0, -1)
    } else if (last === '0') {
      tone = 5
      text = text.slice(0, -1)
    }
    if (!text) return null
    text = text.replace(/u:/g, 'ü').replace(/v/g, 'ü')
    return parseBase(text, tone)
  }

  /**
   * Parse overlay rows into `{ map: Map<word, syllable[]>, invalid, maxLen }`.
   * Bad rows (non-Han words, wrong phone count, unknown phone) are skipped
   * instead of failing the whole runtime — the same tolerance as before.
   */
  function parseOverlay(text) {
    const map = new Map()
    const invalid = []
    let maxLen = 0
    const lines = String(text == null ? '' : text).split(/\r?\n/)
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index].trim()
      if (!line || line.startsWith('#')) continue
      const parts = line.split(/\s+/)
      const word = parts[0]
      // Overlay splices work per UTF-16 unit; only BMP Han words qualify.
      if (!HAN.test(word) || word.length !== Array.from(word).length) {
        invalid.push(index + 1)
        continue
      }
      if (parts.length - 1 !== word.length) {
        invalid.push(index + 1)
        continue
      }
      const syllables = parts.slice(1).map(parsePinyin)
      if (syllables.some((item) => !item)) {
        invalid.push(index + 1)
        continue
      }
      map.set(word, syllables)
      if (word.length > maxLen) maxLen = word.length
      // The same word can appear twice (curated + per-book overlay): last wins,
      // matching the worker lexicon patch where the app appends book rows last.
    }
    return { map, invalid, maxLen }
  }

  /** Greedy longest-left overlay matches over `text` (UTF-16 indices). */
  function matchWords(text, overlay) {
    const matches = []
    const { map, maxLen } = overlay
    if (!map.size || maxLen < 1) return matches
    let index = 0
    while (index < text.length) {
      let matched = false
      const longest = Math.min(maxLen, text.length - index)
      for (let length = longest; length >= 1; length -= 1) {
        const candidate = text.substr(index, length)
        const syllables = map.get(candidate)
        if (syllables) {
          matches.push({ start: index, end: index + length, syllables })
          index += length
          matched = true
          break
        }
      }
      if (!matched) index += 1
    }
    return matches
  }

  function sentenceRange(sentence) {
    const spans = sentence.symbol_spans || []
    let start = Infinity
    let end = -1
    for (let index = 0; index < spans.length; index += 1) {
      const span = spans[index]
      if (!span) continue
      if (span.utf16_start < start) start = span.utf16_start
      if (span.utf16_end > end) end = span.utf16_end
    }
    return end < start ? null : { start, end }
  }

  function spanIndex(sentence) {
    const index = new Map()
    const spans = sentence.symbol_spans || []
    for (let i = 0; i < spans.length; i += 1) {
      const span = spans[i]
      if (!span || span.utf16_end !== span.utf16_start + 1) continue
      let list = index.get(span.utf16_start)
      if (!list) {
        list = []
        index.set(span.utf16_start, list)
      }
      list.push(i)
    }
    return index
  }

  /**
   * Splice overlay readings into the sentences returned by `mili.read(text)`.
   * Mutates `sentences` in place and returns the number of syllables replaced.
   */
  function applyOverlay(text, sentences, overlay) {
    if (!overlay || !overlay.map || !overlay.map.size) return 0
    const matches = matchWords(String(text), overlay)
    if (!matches.length) return 0
    let patched = 0
    for (const sentence of sentences) {
      const range = sentenceRange(sentence)
      if (!range) continue
      const local = matches.filter((match) => match.start >= range.start && match.end <= range.end)
      if (!local.length) continue
      const spans = spanIndex(sentence)
      // Descending position order keeps earlier span indices valid after a
      // splice (the overlay does not change `symbol_spans`, which mili only
      // uses at frontend time).
      local.sort((a, b) => b.start - a.start)
      for (const match of local) {
        for (let k = match.syllables.length - 1; k >= 0; k -= 1) {
          const position = match.start + k
          const indices = spans.get(position)
          if (!indices || !indices.length) continue
          let contiguous = true
          for (let i = 1; i < indices.length; i += 1) {
            if (indices[i] !== indices[0] + i) contiguous = false
          }
          if (!contiguous) continue
          const syllable = match.syllables[k]
          const symbols = syllable.initial
            ? [syllable.initial, syllable.final]
            : [syllable.final]
          const tones = syllable.initial ? [0, syllable.tone] : [syllable.tone]
          const at = indices[0]
          sentence.symbols.splice(at, indices.length, ...symbols)
          sentence.tones.splice(at, indices.length, ...tones)
          patched += 1
        }
      }
    }
    return patched
  }

  root.MiliTokenPatch = { parsePinyin, parseOverlay, applyOverlay, matchWords }
})(typeof globalThis !== 'undefined' ? globalThis : self)
