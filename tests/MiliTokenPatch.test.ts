import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'

type Syllable = { initial: string | null; final: string; tone: number }
type Overlay = { map: Map<string, Syllable[]>; invalid: number[]; maxLen: number }
type Patch = {
  parsePinyin: (value: string) => Syllable | null
  parseOverlay: (text: string) => Overlay
  applyOverlay: (text: string, sentences: unknown[], overlay: Overlay) => number
}
let patch: Patch

beforeAll(async () => {
  // A variable specifier keeps TypeScript from resolving the classic worker
  // helper as a typed module; the script just installs globalThis.MiliTokenPatch.
  const helper = join(import.meta.dirname, '..', 'public', 'workers', 'mili-token-patch.js')
  await import(/* @vite-ignore */ helper)
  patch = (globalThis as unknown as { MiliTokenPatch: Patch }).MiliTokenPatch
})

function sentenceFor(text: string) {
  // Minimal hand-built zh-l1-1 sentence matching mili.read()'s shape for the
  // words under test: every Han character gets its own span in UTF-16 units.
  const symbols: string[] = ['<bos>']
  const tones: number[] = [0]
  const spans: Array<{ char_start: number; char_end: number; utf16_start: number; utf16_end: number } | null> = [null]
  return { text, symbols, tones, spans }
}

function addSyllable(sentence: ReturnType<typeof sentenceFor>, pos: number, initial: string | null, final: string, tone: number) {
  const span = { char_start: pos, char_end: pos + 1, utf16_start: pos, utf16_end: pos + 1 }
  if (initial) {
    sentence.symbols.push(initial)
    sentence.tones.push(0)
    sentence.spans.push(span)
  }
  sentence.symbols.push(final)
  sentence.tones.push(tone)
  sentence.spans.push(span)
}

function asMili(sentence: ReturnType<typeof sentenceFor>) {
  return {
    symbols: sentence.symbols,
    tones: sentence.tones,
    symbol_spans: sentence.spans,
  }
}

describe('mili token overlay', () => {
  it('maps numbered pinyin onto the zh-l1-1 initial/final inventory', () => {
    expect(patch.parsePinyin('hang2')).toEqual({ initial: 'h', final: 'ang', tone: 2 })
    expect(patch.parsePinyin('yin2')).toEqual({ initial: null, final: 'in', tone: 2 })
    expect(patch.parsePinyin('xing2')).toEqual({ initial: 'x', final: 'ing', tone: 2 })
    expect(patch.parsePinyin('lv4')).toEqual({ initial: 'l', final: 'ü', tone: 4 })
    expect(patch.parsePinyin('lu:4')).toEqual({ initial: 'l', final: 'ü', tone: 4 })
    expect(patch.parsePinyin('ju4')).toEqual({ initial: 'j', final: 'ü', tone: 4 })
    expect(patch.parsePinyin('zhi1')).toEqual({ initial: 'zh', final: 'ir', tone: 1 })
    expect(patch.parsePinyin('zi5')).toEqual({ initial: 'z', final: 'iz', tone: 5 })
    expect(patch.parsePinyin('er2')).toEqual({ initial: null, final: 'er', tone: 2 })
    expect(patch.parsePinyin('yue4')).toEqual({ initial: null, final: 'üe', tone: 4 })
    expect(patch.parsePinyin('le5')).toEqual({ initial: 'l', final: 'e', tone: 5 })
    expect(patch.parsePinyin('not-a-phone')).toBeNull()
  })

  it('replaces the reading of 还掉 with huan2 diao4 while keeping other syllables', () => {
    const text = '把书还掉。'
    const sentence = sentenceFor(text)
    // 把 书 还 掉
    addSyllable(sentence, 0, 'b', 'a', 3)
    addSyllable(sentence, 1, 'sh', 'u', 1)
    addSyllable(sentence, 2, 'h', 'ai', 2)
    addSyllable(sentence, 3, 'd', 'iao', 4)
    sentence.symbols.push('.', '<eos>')
    sentence.tones.push(0, 0)
    sentence.spans.push(null, null)
    const overlay = patch.parseOverlay('还掉 huan2 diao4\n')
    expect(patch.applyOverlay(text, [asMili(sentence)], overlay)).toBe(2)
    // 还 keeps an initial (h) and swaps ai->uan; 掉 stays the same reading.
    expect(sentence.symbols.slice(1, 9)).toEqual(['b', 'a', 'sh', 'u', 'h', 'uan', 'd', 'iao'])
    expect(sentence.tones.slice(1, 9)).toEqual([0, 3, 0, 1, 0, 2, 0, 4])
  })

  it('supports zero-initial syllables and initial changes without corrupting neighbours', () => {
    const text = '他爱她。'
    const sentence = sentenceFor(text)
    addSyllable(sentence, 0, 't', 'a', 1)
    addSyllable(sentence, 1, null, 'ai', 4)
    addSyllable(sentence, 2, 't', 'a', 1)
    const overlay = patch.parseOverlay('爱 ai4\n')
    expect(patch.applyOverlay(text, [asMili(sentence)], overlay)).toBe(1)
    // A zero-initial reading produces a single final symbol (no empty initial).
    expect(sentence.symbols).toEqual(['<bos>', 't', 'a', 'ai', 't', 'a'])
    expect(sentence.tones).toEqual([0, 0, 1, 4, 0, 1])
  })

  it('prefers the longest overlay word and ignores malformed rows', () => {
    const overlay = patch.parseOverlay([
      '# comment',
      '行长 hang2 zhang3',
      '银行 yin2 hang2',
      'bad-word 1',
      '坏 x y',
    ].join('\n'))
    expect(overlay.invalid.length).toBe(2)
    expect(overlay.map.get('行长')?.map((s) => s.final)).toEqual(['ang', 'ang'])
    expect(overlay.map.get('银行')).toHaveLength(2)
    const text = '银行行长'
    const sentence = sentenceFor(text)
    addSyllable(sentence, 0, 'y', 'in', 2)
    addSyllable(sentence, 1, 'x', 'ing', 2)
    addSyllable(sentence, 2, 'h', 'ang', 2)
    addSyllable(sentence, 3, 'zh', 'ang', 3)
    expect(patch.applyOverlay(text, [asMili(sentence)], overlay)).toBe(4)
    // 银 yin2 has no initial in zh-l1-1 (y is dropped, final in); 行 and 长 keep theirs.
    expect(sentence.symbols).toEqual([
      '<bos>', 'in', 'h', 'ang', 'h', 'ang', 'zh', 'ang',
    ])
  })
})
