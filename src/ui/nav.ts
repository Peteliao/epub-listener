export type Route =
  | { name: 'library' }
  | { name: 'reader'; bookId: string }

export interface ReaderLaunchIntent {
  bookId: string
  token: number
  contentKey: string
  autoPlay: true
}

let launchSequence = 0
let launchIntent: ReaderLaunchIntent | null = null

/** Pure in-memory, single-use intent; never persisted across reloads. */
export function setReaderLaunchIntent(input: {
  bookId: string
  contentKey: string
}): ReaderLaunchIntent {
  launchIntent = {
    bookId: input.bookId,
    contentKey: input.contentKey,
    token: ++launchSequence,
    autoPlay: true,
  }
  return launchIntent
}

export function peekReaderLaunchIntent(): ReaderLaunchIntent | null {
  return launchIntent
}

/** Consumes only the matching book and exact clipboard body. */
export function takeReaderLaunchIntent(
  bookId: string,
  contentKey?: string,
): ReaderLaunchIntent | null {
  const intent = launchIntent
  if (!intent || intent.bookId !== bookId) return null
  launchIntent = null
  if (!contentKey || intent.contentKey !== contentKey) return null
  return intent
}

export function clearReaderLaunchIntent(bookId?: string): void {
  if (bookId && launchIntent?.bookId !== bookId) return
  launchIntent = null
}

const READER_PREFIX = '#/read/'

export function parseRoute(hash: string): Route {
  if (hash.startsWith(READER_PREFIX)) {
    const raw = hash.slice(READER_PREFIX.length)
    if (raw) {
      try {
        return { name: 'reader', bookId: decodeURIComponent(raw) }
      } catch {
        return { name: 'library' }
      }
    }
  }
  return { name: 'library' }
}

export function navigateToReader(bookId: string): void {
  if (launchIntent && launchIntent.bookId !== bookId) launchIntent = null
  window.location.hash = `${READER_PREFIX}${encodeURIComponent(bookId)}`
}

export function navigateToLibrary(): void {
  launchIntent = null
  window.location.hash = '#/'
}
