import { beforeEach, describe, expect, it, vi } from 'vitest'

const { state, fakeDb } = vi.hoisted(() => {
  const state = {
    books: new Map<string, any>(),
    progress: new Map<string, any>(),
    bookLexicons: new Map<string, any>(),
    covers: new Map<string, any>(),
    pronunciationReports: new Map<string, any>(),
    ops: [] as string[],
    failPut: false,
  }
  const fakeDb = {
    get: async (name: 'books' | 'progress', key: string) => state[name].get(key),
    getAll: async (name: 'books') => [...state[name].values()],
    put: async (name: 'progress' | 'pronunciationReports', value: any) => {
      const map = state[name] as Map<string, any>
      map.set(value.id ?? value.bookId, value)
    },
    transaction() {
      return {
        done: Promise.resolve(),
        objectStore(name: keyof typeof state) {
          if (name === 'ops' || name === 'failPut') throw new Error('not a store')
          const map = state[name] as Map<string, any>
          return {
            get: async (key: string) => map.get(key),
            getAll: async () => [...map.values()],
            delete: (key: string) => {
              state.ops.push(`delete:${name}`)
              map.delete(key)
            },
            put: (value: any) => {
              if (state.failPut) throw new DOMException('full', 'QuotaExceededError')
              state.ops.push(`put:${name}`)
              map.set(value.id ?? value.bookId, value)
            },
          }
        },
      }
    },
  }
  return { state, fakeDb }
})

vi.mock('idb', () => ({ openDB: vi.fn(async () => fakeDb) }))

import {
  clearQuickListen,
  listBooks,
  QUICK_LISTEN_ID,
  replaceQuickListen,
  saveProgress,
  savePronunciationReport,
} from '@/core/db/LibraryDB'
import { libraryWriteError } from '@/core/library/importBook'
import {
  QUICK_LISTEN_MAX_CHARS,
  readQuickListen,
  saveQuickListen,
  stageQuickListen,
} from '@/core/library/quickListen'

function bytes(text: string): ArrayBuffer {
  return new TextEncoder().encode(text).buffer
}

function storedBook(contentKey: string, body: string): any {
  return {
    id: QUICK_LISTEN_ID,
    title: '旧随手听',
    author: '',
    format: 'txt',
    fileName: '旧随手听.txt',
    size: body.length,
    addedAt: 1,
    lastOpenedAt: 2,
    chapterCount: 1,
    source: 'clipboard',
    contentKey,
    file: bytes(body),
  }
}

function seedOld(contentKey = 'old-key', body = '旧内容') {
  state.books.set(QUICK_LISTEN_ID, storedBook(contentKey, body))
  state.progress.set(QUICK_LISTEN_ID, {
    bookId: QUICK_LISTEN_ID,
    percent: 0.42,
    chapterIndex: 0,
    sentenceIndex: 2,
    updatedAt: 1,
  })
  state.bookLexicons.set(QUICK_LISTEN_ID, { bookId: QUICK_LISTEN_ID, overlay: 'old' })
  state.covers.set(QUICK_LISTEN_ID, null)
  state.pronunciationReports.set('r-quick', {
    id: 'r-quick',
    book: { id: QUICK_LISTEN_ID },
  })
  state.pronunciationReports.set('r-other', {
    id: 'r-other',
    book: { id: 'book-other' },
  })
}

beforeEach(() => {
  for (const key of [
    'books',
    'progress',
    'bookLexicons',
    'covers',
    'pronunciationReports',
    'ops',
  ] as const) {
    if (key === 'ops') state.ops.length = 0
    else state[key].clear()
  }
  state.failPut = false
})

describe('stageQuickListen', () => {
  it('uses the first non-empty line and truncates by Unicode code points', () => {
    const text = '\n\n  😀一二三四五六七八九十甲乙丙丁戊己庚辛  \n第二行'
    const staged = stageQuickListen(text)
    expect(staged.title).toBe('😀一二三四五六七八九十甲乙丙丁戊')
    expect(Array.from(staged.title)).toHaveLength(16)
    expect(staged.fileName).toBe(`${staged.title}.txt`)
    expect(staged.text.startsWith('😀')).toBe(true)
    expect(staged.contentKey).toMatch(/^q1:/)
  })

  it('normalizes line endings and trims the persisted body', () => {
    const staged = stageQuickListen(' \r\n第一行\r\n第二行 \r ')
    expect(staged.text).toBe('第一行\n第二行')
    expect(new TextDecoder().decode(staged.buffer)).toBe('第一行\n第二行')
  })

  it('rejects empty and oversized text', () => {
    expect(() => stageQuickListen(' \n\r\n ')).toThrow('请先粘贴要朗读的内容')
    expect(() => stageQuickListen('字'.repeat(QUICK_LISTEN_MAX_CHARS + 1))).toThrow(
      '粘贴内容太长',
    )
  })

  it('produces the same key only for the same normalized body', () => {
    const a = stageQuickListen('甲\r\n乙')
    const b = stageQuickListen('甲\n乙')
    const c = stageQuickListen('甲\n丙')
    expect(a.contentKey).toBe(b.contentKey)
    expect(a.contentKey).not.toBe(c.contentKey)
  })
})

describe('quick-listen single slot lifecycle', () => {
  it('clears old progress, cover, lexicon and reports before writing different content', async () => {
    seedOld()
    state.ops.length = 0
    const next = storedBook('new-key', '新内容')
    const result = await replaceQuickListen(next, { keepIfContentKey: 'new-key' })
    expect(result).toMatchObject({ replaced: true, reused: false })
    expect(result.book).toMatchObject({ id: QUICK_LISTEN_ID, source: 'clipboard' })
    expect(state.books.get(QUICK_LISTEN_ID)?.contentKey).toBe('new-key')
    expect(state.progress.has(QUICK_LISTEN_ID)).toBe(false)
    expect(state.bookLexicons.has(QUICK_LISTEN_ID)).toBe(false)
    expect(state.covers.has(QUICK_LISTEN_ID)).toBe(false)
    expect(state.pronunciationReports.has('r-quick')).toBe(false)
    expect(state.pronunciationReports.has('r-other')).toBe(true)

    const putAt = state.ops.indexOf('put:books')
    expect(putAt).toBeGreaterThan(-1)
    for (const store of [
      'progress',
      'bookLexicons',
      'covers',
      'pronunciationReports',
      'books',
    ]) {
      expect(state.ops.indexOf(`delete:${store}`)).toBeGreaterThan(-1)
      expect(state.ops.indexOf(`delete:${store}`)).toBeLessThan(putAt)
    }
  })

  it('keeps every old association when contentKey and bytes both match', async () => {
    seedOld('same-key', '同样内容')
    state.ops.length = 0
    const result = await replaceQuickListen(storedBook('same-key', '同样内容'), {
      keepIfContentKey: 'same-key',
    })
    expect(result).toMatchObject({ replaced: false, reused: true })
    expect(state.ops).toEqual([])
    expect(state.progress.get(QUICK_LISTEN_ID)?.sentenceIndex).toBe(2)
    expect(state.bookLexicons.has(QUICK_LISTEN_ID)).toBe(true)
    expect(state.covers.has(QUICK_LISTEN_ID)).toBe(true)
    expect(state.pronunciationReports.has('r-quick')).toBe(true)
    expect(state.books.get(QUICK_LISTEN_ID)?.title).toBe('旧随手听')
  })

  it('does not reuse on a key collision when the bytes differ', async () => {
    seedOld('collision', '旧内容')
    const result = await replaceQuickListen(storedBook('collision', '另一段内容'), {
      keepIfContentKey: 'collision',
    })
    expect(result.reused).toBe(false)
    expect(result.replaced).toBe(true)
    expect(state.progress.has(QUICK_LISTEN_ID)).toBe(false)
    expect(state.pronunciationReports.has('r-quick')).toBe(false)
  })

  it('clears leftovers even when the book record itself is missing', async () => {
    state.progress.set(QUICK_LISTEN_ID, { bookId: QUICK_LISTEN_ID, percent: 0.5 })
    state.pronunciationReports.set('r-quick', {
      id: 'r-quick',
      book: { id: QUICK_LISTEN_ID },
    })
    expect(await clearQuickListen()).toBe(false)
    expect(state.progress.has(QUICK_LISTEN_ID)).toBe(false)
    expect(state.pronunciationReports.has('r-quick')).toBe(false)
  })

  it('only clears the fixed quick-listen slot', async () => {
    seedOld()
    state.books.set('normal-book', { ...storedBook('x', '普通书'), id: 'normal-book' })
    expect(await clearQuickListen('normal-book')).toBe(false)
    expect(state.books.has('normal-book')).toBe(true)
    expect(state.books.has(QUICK_LISTEN_ID)).toBe(true)
    expect(await clearQuickListen()).toBe(true)
    expect(state.books.has(QUICK_LISTEN_ID)).toBe(false)
  })

  it('hides quick-listen from the normal shelf only when requested', async () => {
    seedOld()
    state.books.set('normal-book', {
      ...storedBook('x', '普通书'),
      id: 'normal-book',
      source: 'local',
      title: '普通书',
    })
    expect((await listBooks({ includeQuickListen: false })).map((b) => b.id)).toEqual([
      'normal-book',
    ])
    expect((await listBooks()).map((b) => b.id).sort()).toEqual([
      'normal-book',
      QUICK_LISTEN_ID,
    ])
  })
})

describe('saveQuickListen and readQuickListen', () => {
  it('reuses the same body and preserves progress, but resets on a new body', async () => {
    seedOld()
    const staged = stageQuickListen('第一段内容。\n第二段内容。')
    const first = await saveQuickListen(staged)
    expect(first).toMatchObject({ replaced: true, reused: false })
    expect(first.book).toMatchObject({ format: 'txt', source: 'clipboard' })
    await saveProgress({
      bookId: QUICK_LISTEN_ID,
      percent: 0.65,
      chapterIndex: 0,
      chapterLabel: '',
      sentenceIndex: 0,
      sentenceCount: 2,
      updatedAt: 1,
    })
    await savePronunciationReport({ id: 'r-new', book: { id: QUICK_LISTEN_ID } } as any)

    const again = await saveQuickListen(stageQuickListen('第一段内容。\r\n第二段内容。'))
    expect(again).toMatchObject({ replaced: false, reused: true })
    expect(again.book.id).toBe(QUICK_LISTEN_ID)
    expect(state.progress.get(QUICK_LISTEN_ID)?.percent).toBe(0.65)
    expect(state.pronunciationReports.has('r-new')).toBe(true)
    expect(await readQuickListen()).toMatchObject({
      book: { id: QUICK_LISTEN_ID },
      progressPercent: 65,
    })

    const changed = await saveQuickListen(stageQuickListen('完全不同的正文。'))
    expect(changed).toMatchObject({ replaced: true, reused: false })
    expect(state.progress.has(QUICK_LISTEN_ID)).toBe(false)
    expect(state.pronunciationReports.has('r-new')).toBe(false)
    expect(await readQuickListen()).toMatchObject({ progressPercent: 0 })
  })

  it('maps storage quota and permission failures through the shared writer error', async () => {
    const staged = stageQuickListen('要保存的文字。')
    state.failPut = true
    await expect(saveQuickListen(staged)).rejects.toThrow('浏览器存储空间不足')
    state.failPut = false
    expect(libraryWriteError(new DOMException('denied', 'SecurityError')).message).toContain(
      '无法写入本地书架',
    )
  })
})
