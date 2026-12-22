import type { StoredBook } from '@/types'
import { parseTextBook } from '@/core/reader/formats/textBook'
import {
  getBook,
  getProgress,
  QUICK_LISTEN_ID,
  replaceQuickListen,
} from '@/core/db/LibraryDB'
import { libraryWriteError } from './importBook'

export const QUICK_LISTEN_MAX_CHARS = 250_000
export const QUICK_LISTEN_MAX_BYTES = 1024 * 1024

export interface StagedQuickListen {
  readonly buffer: ArrayBuffer
  readonly title: string
  readonly fileName: string
  readonly contentKey: string
  readonly text: string
}

export interface QuickListenResult {
  readonly book: StoredBook
  readonly replaced: boolean
  readonly reused: boolean
}

export function quickListenTitle(text: string): string {
  const line = text.split(/\r\n|[\r\n\u2028\u2029]/).find((item) => item.trim())
  return line ? Array.from(line.trim()).slice(0, 16).join('') : ''
}

/** Compute the identity of the persisted body, not of titles or typing whitespace. */
export function quickListenContentKey(text: string, buffer: ArrayBuffer): string {
  // cyrb53: a synchronous, compact 53-bit fingerprint. A collision on one slot
  // must not keep stale progress; compare the persisted bytes to confirm reuse.
  let hash = 0xdeadbeef
  const bytes = new Uint8Array(buffer)
  for (let i = 0; i < bytes.length; i += 1) {
    hash = Math.imul(hash ^ bytes[i]!, 0x85ebca6b)
    hash ^= hash >>> 13
  }
  for (let i = 0; i < text.length; i += 1) {
    hash = Math.imul(hash ^ text.charCodeAt(i), 0xc2b2ae35)
    hash ^= hash >>> 16
  }
  return `q1:${(hash >>> 0).toString(36)}:${buffer.byteLength}`
}

/** The synchronous part is safe to call inside the paste-click gesture. */
export function stageQuickListen(text: string): StagedQuickListen {
  if (Array.from(text).length > QUICK_LISTEN_MAX_CHARS) {
    throw new Error('粘贴内容太长，请分几次朗读。')
  }
  const body = text.replace(/\r\n?/g, '\n').trim()
  const title = quickListenTitle(body)
  if (!title) throw new Error('请先粘贴要朗读的内容。')
  const buffer = new TextEncoder().encode(body).buffer
  if (buffer.byteLength > QUICK_LISTEN_MAX_BYTES) {
    throw new Error('粘贴内容太长，请分几次朗读。')
  }
  return Object.freeze({
    buffer,
    text: body,
    title,
    fileName: `${title}.txt`,
    contentKey: quickListenContentKey(body, buffer),
  })
}

export async function saveQuickListen(staged: StagedQuickListen): Promise<QuickListenResult> {
  let sections: ReturnType<typeof parseTextBook>['sections']
  try {
    sections = parseTextBook(staged.buffer, staged.title).sections
  } catch {
    throw new Error('无法读取粘贴的文字，请检查内容后重试。')
  }
  const book: StoredBook = {
    id: QUICK_LISTEN_ID,
    title: staged.title,
    author: '',
    format: 'txt',
    fileName: staged.fileName,
    size: staged.buffer.byteLength,
    addedAt: Date.now(),
    lastOpenedAt: null,
    chapterCount: Math.max(1, sections.length),
    source: 'clipboard',
    contentKey: staged.contentKey,
    file: staged.buffer,
  }
  try {
    const saved = await replaceQuickListen(book, {
      keepIfContentKey: staged.contentKey,
    })
    return {
      book: saved.book ?? book,
      replaced: saved.replaced,
      reused: saved.reused,
    }
  } catch (error) {
    throw libraryWriteError(error)
  }
}

export async function readQuickListen(): Promise<{
  book: StoredBook
  progressPercent: number
} | null> {
  const book = await getBook(QUICK_LISTEN_ID)
  if (!book || book.source !== 'clipboard') return null
  const progress = await getProgress(QUICK_LISTEN_ID)
  const percent = progress && progress.bookId === book.id
    ? Math.max(0, Math.min(100, Math.round(progress.percent * 100)))
    : 0
  return { book, progressPercent: percent }
}
