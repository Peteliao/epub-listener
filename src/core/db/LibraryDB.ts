import { openDB, type DBSchema, type IDBPDatabase } from 'idb'
import type { BookSummary, StoredBook, StoredProgress } from '@/types'
import type { PronunciationReport } from '@/core/feedback/types'

export interface StoredBookLexicon {
  bookId: string
  overlay: string
  entries: number
  version: number
  /** Unified cache fingerprint; old records without it are invalidated. */
  fingerprint?: string
  packId: string
  packVersion: string
  lexiconName: string
  curatedHash: string
  /** Fingerprint of the compiled approved-reading whitelist. */
  approvedHash?: string
  /** Candidates omitted by the per-book overlay cap. */
  truncated?: number
  createdAt: number
}

interface LibrarySchema extends DBSchema {
  books: {
    key: string
    value: StoredBook
  }
  progress: {
    key: string
    value: StoredProgress
  }
  bookLexicons: {
    key: string
    value: StoredBookLexicon
  }
  covers: {
    key: string
    value: Blob | null
  }
  pronunciationReports: {
    key: string
    value: PronunciationReport
    indexes: { 'by-createdAt': number }
  }
}

const DB_NAME = 'shusheng-library'
const DB_VERSION = 4

let database: Promise<IDBPDatabase<LibrarySchema>> | null = null

function getDatabase(): Promise<IDBPDatabase<LibrarySchema>> {
  if (!database) {
    database = openDB<LibrarySchema>(DB_NAME, DB_VERSION, {
      upgrade(db, oldVersion) {
        if (oldVersion < 1) {
          db.createObjectStore('books', { keyPath: 'id' })
          db.createObjectStore('progress', { keyPath: 'bookId' })
        }
        if (oldVersion < 2) {
          db.createObjectStore('bookLexicons', { keyPath: 'bookId' })
        }
        if (oldVersion < 3) {
          db.createObjectStore('covers')
        }
        if (oldVersion < 4) {
          const reports = db.createObjectStore('pronunciationReports', {
            keyPath: 'id',
          })
          reports.createIndex('by-createdAt', 'createdAt')
        }
      },
    })
  }
  return database
}

function toSummary(book: StoredBook): BookSummary {
  const { file: _file, ...summary } = book
  return summary
}

export const QUICK_LISTEN_ID = 'quick-listen'
const QUICK_LISTEN_STORES = [
  'books',
  'progress',
  'bookLexicons',
  'covers',
  'pronunciationReports',
] as const

export interface ListBooksOptions {
  /** Unfiltered when explicitly true, useful for the dedicated quick-listen strip. */
  includeQuickListen?: boolean
}

export async function listBooks(options: ListBooksOptions = {}): Promise<BookSummary[]> {
  const db = await getDatabase()
  const books =
    options.includeQuickListen === false
      ? (await db.getAll('books')).filter((book) => book.source !== 'clipboard')
      : await db.getAll('books')
  return books
    .map(toSummary)
    .sort(
      (a, b) =>
        (b.lastOpenedAt ?? 0) - (a.lastOpenedAt ?? 0) || b.addedAt - a.addedAt,
    )
}

export async function getBook(id: string): Promise<StoredBook | undefined> {
  const db = await getDatabase()
  return db.get('books', id)
}

export async function findBookByFile(
  fileName: string,
  size: number,
): Promise<BookSummary | undefined> {
  const books = await listBooks({ includeQuickListen: false })
  return books.find((book) => book.fileName === fileName && book.size === size)
}

export async function saveBook(book: StoredBook): Promise<void> {
  const db = await getDatabase()
  await db.put('books', book)
}

export async function touchBook(id: string, timestamp = Date.now()): Promise<void> {
  const db = await getDatabase()
  const book = await db.get('books', id)
  if (!book) return
  await db.put('books', { ...book, lastOpenedAt: timestamp })
}

export async function removeBook(id: string): Promise<void> {
  const db = await getDatabase()
  const transaction = db.transaction(
    ['books', 'progress', 'bookLexicons', 'covers'],
    'readwrite',
  )
  await Promise.all([
    transaction.objectStore('books').delete(id),
    transaction.objectStore('progress').delete(id),
    transaction.objectStore('bookLexicons').delete(id),
    transaction.objectStore('covers').delete(id),
    transaction.done,
  ])
}

export interface ReplaceQuickListenResult {
  replaced: boolean
  reused: boolean
  book: StoredBook | null
}

function sameBookBody(left: ArrayBuffer, right: ArrayBuffer): boolean {
  if (left.byteLength !== right.byteLength) return false
  const a = new Uint8Array(left)
  const b = new Uint8Array(right)
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false
  return true
}

/**
 * One readwrite transaction: old progress, cover, lexicon and reports go
 * before a new slot is written. Only the exact same clipboard body reuses it.
 */
export async function replaceQuickListen(
  book: StoredBook | null,
  options: { keepIfContentKey?: string } = {},
): Promise<ReplaceQuickListenResult> {
  const db = await getDatabase()
  const tx = db.transaction(QUICK_LISTEN_STORES, 'readwrite')
  const store = tx.objectStore('books')
  const progress = tx.objectStore('progress')
  const lexicons = tx.objectStore('bookLexicons')
  const covers = tx.objectStore('covers')
  const reports = tx.objectStore('pronunciationReports')
  const [old, reportSnapshot] = await Promise.all([
    store.get(QUICK_LISTEN_ID),
    reports.getAll(),
  ])
  if (
    old?.source === 'clipboard' &&
    options.keepIfContentKey &&
    old.contentKey === options.keepIfContentKey &&
    (!book || sameBookBody(old.file, book.file))
  ) {
    await tx.done
    return { replaced: false, reused: true, book: old }
  }

  // Queue every write before awaiting again. This keeps the transaction active
  // even in older Safari builds, and deletes precede the replacement put.
  for (const id of reportIdsForBook(reportSnapshot, QUICK_LISTEN_ID)) {
    reports.delete(id)
  }
  progress.delete(QUICK_LISTEN_ID)
  lexicons.delete(QUICK_LISTEN_ID)
  covers.delete(QUICK_LISTEN_ID)
  store.delete(QUICK_LISTEN_ID)
  let stored: StoredBook | null = null
  if (book) {
    stored = { ...book, id: QUICK_LISTEN_ID, source: 'clipboard' }
    store.put(stored)
  }
  await tx.done
  return { replaced: Boolean(old), reused: false, book: stored }
}

export async function clearQuickListen(id = QUICK_LISTEN_ID): Promise<boolean> {
  if (id !== QUICK_LISTEN_ID) return false
  return (await replaceQuickListen(null)).replaced
}

export async function getBookCover(id: string): Promise<Blob | null | undefined> {
  const db = await getDatabase()
  return db.get('covers', id)
}

export async function saveBookCover(id: string, cover: Blob | null): Promise<void> {
  const db = await getDatabase()
  await db.put('covers', cover, id)
}

export async function getProgress(bookId: string): Promise<StoredProgress | undefined> {
  const db = await getDatabase()
  return db.get('progress', bookId)
}

/** Report ids that belong to a book; separated for lifecycle unit tests. */
export function reportIdsForBook(
  reports: readonly PronunciationReport[],
  bookId: string,
): string[] {
  return reports
    .filter((report) => report?.book?.id === bookId)
    .map((report) => report.id)
}

export async function removeBookProgressAndLexicon(bookId: string): Promise<void> {
  const db = await getDatabase()
  const transaction = db.transaction(
    ['progress', 'bookLexicons', 'pronunciationReports'],
    'readwrite',
  )
  const reportsStore = transaction.objectStore('pronunciationReports')
  const reports = await reportsStore.getAll()
  // Live corrections are persisted separately from the scan cache. Deleting a
  // book must remove them too, or reopening a book with the same id would
  // inherit another book's feedback overlay.
  const deletes = reportIdsForBook(reports, bookId)
    .map((id) => reportsStore.delete(id))
  await Promise.all([
    transaction.objectStore('progress').delete(bookId),
    transaction.objectStore('bookLexicons').delete(bookId),
    ...deletes,
    transaction.done,
  ])
}

export async function saveProgress(progress: StoredProgress): Promise<void> {
  const db = await getDatabase()
  await db.put('progress', progress)
}

export async function getBookLexicon(
  bookId: string,
): Promise<StoredBookLexicon | undefined> {
  const db = await getDatabase()
  return db.get('bookLexicons', bookId)
}

export async function saveBookLexicon(entry: StoredBookLexicon): Promise<void> {
  const db = await getDatabase()
  await db.put('bookLexicons', entry)
}

export async function savePronunciationReport(
  report: PronunciationReport,
): Promise<void> {
  const db = await getDatabase()
  await db.put('pronunciationReports', report)
}

export async function listPronunciationReports(): Promise<PronunciationReport[]> {
  const db = await getDatabase()
  return db.getAllFromIndex('pronunciationReports', 'by-createdAt')
}

export async function countPronunciationReports(): Promise<number> {
  const db = await getDatabase()
  return db.count('pronunciationReports')
}

export async function removePronunciationReport(id: string): Promise<void> {
  const db = await getDatabase()
  await db.delete('pronunciationReports', id)
}
