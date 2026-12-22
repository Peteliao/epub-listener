import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick } from 'vue'

const mocks = vi.hoisted(() => ({
  listBooks: vi.fn(),
  readQuickListen: vi.fn(),
  getProgress: vi.fn(),
  getBookCover: vi.fn(),
  getBook: vi.fn(),
  removeBook: vi.fn(),
  saveBookCover: vi.fn(),
  touchBook: vi.fn(),
  clearQuickListen: vi.fn(),
  importBookFile: vi.fn(),
  importSampleBook: vi.fn(),
  stageQuickListen: vi.fn(),
  saveQuickListen: vi.fn(),
  primeMediaForNavigation: vi.fn(),
  cancelNavigationMedia: vi.fn(),
  primeSpeechForNavigation: vi.fn(),
  setReaderLaunchIntent: vi.fn(),
  clearReaderLaunchIntent: vi.fn(),
  navigateToReader: vi.fn(),
  navigateToLibrary: vi.fn(),
  showToast: vi.fn(),
}))

vi.mock('@/core/db/LibraryDB', () => ({
  QUICK_LISTEN_ID: 'quick-listen',
  listBooks: mocks.listBooks,
  readQuickListen: mocks.readQuickListen,
  getProgress: mocks.getProgress,
  getBookCover: mocks.getBookCover,
  getBook: mocks.getBook,
  removeBook: mocks.removeBook,
  saveBookCover: mocks.saveBookCover,
  touchBook: mocks.touchBook,
  clearQuickListen: mocks.clearQuickListen,
}))
vi.mock('@/core/library/importBook', () => ({
  importBookFile: mocks.importBookFile,
  importSampleBook: mocks.importSampleBook,
}))
vi.mock('@/core/library/quickListen', () => ({
  readQuickListen: mocks.readQuickListen,
  stageQuickListen: mocks.stageQuickListen,
  saveQuickListen: mocks.saveQuickListen,
}))
vi.mock('@/core/tts/MediaAudioSink', () => ({
  primeMediaForNavigation: mocks.primeMediaForNavigation,
  cancelNavigationMedia: mocks.cancelNavigationMedia,
}))
vi.mock('@/core/tts/WebSpeechDriver', () => ({
  primeSpeechForNavigation: mocks.primeSpeechForNavigation,
}))
vi.mock('@/ui/nav', () => ({
  setReaderLaunchIntent: mocks.setReaderLaunchIntent,
  clearReaderLaunchIntent: mocks.clearReaderLaunchIntent,
  navigateToReader: mocks.navigateToReader,
  navigateToLibrary: mocks.navigateToLibrary,
}))
vi.mock('@/ui/toast', () => ({ showToast: mocks.showToast }))
vi.mock('@/ui/pwa', () => ({
  appBuildId: { value: 'test-build' },
  checkForUpdate: vi.fn(),
  checkingUpdate: { value: false },
  installAvailable: { value: false },
  isStandalone: { value: false },
  promptInstall: vi.fn(),
}))
vi.mock('@/ui/tour', () => ({
  LIBRARY_TOUR_KEY: 'library',
  READER_TOUR_KEY: 'reader',
  resetTour: vi.fn(),
  startLibraryTour: vi.fn(),
  stopTour: vi.fn(),
  tourSeen: () => true,
}))
vi.mock('@/components/ReadingStatsSheet.vue', () => ({
  default: { template: '<div />' },
}))

import LibraryView from '../src/views/LibraryView.vue'

const apps: Array<{ unmount: () => void }> = []
let quickState: { id: string; title: string; contentKey: string } | null = null

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

async function settleTransition(): Promise<void> {
  await settle()
  await new Promise((resolve) => setTimeout(resolve, 360))
  await settle()
}

function installClipboard(value: string | null): ReturnType<typeof vi.fn> {
  const readText = vi.fn(async () => {
    if (value === null) throw new Error('denied')
    return value
  })
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { readText },
  })
  return readText
}

function button(label: string): HTMLButtonElement {
  const found = Array.from(document.querySelectorAll('button')).find(
    (item) => item.textContent?.trim() === label,
  )
  if (!found) throw new Error(`button not found: ${label}`)
  return found
}

async function mountLibrary(): Promise<void> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp(LibraryView)
  app.mount(host)
  apps.push(app)
  await settle()
}

beforeEach(() => {
  quickState = null
  mocks.listBooks.mockResolvedValue([])
  mocks.getProgress.mockResolvedValue(undefined)
  mocks.getBookCover.mockResolvedValue(undefined)
  mocks.getBook.mockResolvedValue(undefined)
  mocks.touchBook.mockResolvedValue(undefined)
  mocks.clearQuickListen.mockImplementation(async () => {
    quickState = null
    return true
  })
  mocks.readQuickListen.mockImplementation(async () =>
    quickState ? { book: quickState, progressPercent: 42 } : null,
  )
  mocks.stageQuickListen.mockReturnValue({ contentKey: 'q1:new' })
  mocks.saveQuickListen.mockResolvedValue({
    book: { id: 'quick-listen', title: '新随手听', contentKey: 'q1:new' },
    replaced: true,
    reused: false,
  })
  mocks.setReaderLaunchIntent.mockReturnValue({ token: 1 })
})

afterEach(() => {
  for (const app of apps.splice(0)) app.unmount()
  document.body.innerHTML = ''
  delete (navigator as { clipboard?: unknown }).clipboard
})

describe('LibraryView quick listen entry', () => {
  it('requests only normal books and shows the dedicated quick-listen strip', async () => {
    quickState = {
      id: 'quick-listen',
      title: '上次的随手听',
      contentKey: 'q1:old',
    }
    await mountLibrary()

    expect(mocks.listBooks).toHaveBeenCalledWith({ includeQuickListen: false })
    expect(document.body.textContent).toContain('上次随手听 · 42%')
    expect(document.body.textContent).toContain('上次的随手听')
    expect(button('继续朗读')).toBeTruthy()
    expect(button('清空')).toBeTruthy()

    button('继续朗读').click()
    expect(mocks.primeMediaForNavigation).toHaveBeenCalledTimes(1)
    expect(mocks.primeSpeechForNavigation).toHaveBeenCalledTimes(1)
    expect(mocks.touchBook).toHaveBeenCalledWith('quick-listen')
    expect(mocks.setReaderLaunchIntent).toHaveBeenCalledWith({
      bookId: 'quick-listen',
      contentKey: 'q1:old',
    })
    expect(mocks.navigateToReader).toHaveBeenCalledWith('quick-listen')
  })

  it('starts directly from a non-empty clipboard inside the click gesture', async () => {
    const readText = installClipboard('直接粘贴的正文。\n第二段。')
    await mountLibrary()

    button('粘贴朗读').click()
    await settle()

    expect(mocks.primeMediaForNavigation).toHaveBeenCalledTimes(1)
    expect(mocks.primeSpeechForNavigation).toHaveBeenCalledTimes(1)
    expect(readText).toHaveBeenCalledTimes(1)
    expect(mocks.stageQuickListen).toHaveBeenCalledWith('直接粘贴的正文。\n第二段。')
    expect(mocks.saveQuickListen).toHaveBeenCalledWith({ contentKey: 'q1:new' })
    expect(mocks.setReaderLaunchIntent).toHaveBeenCalledWith({
      bookId: 'quick-listen',
      contentKey: 'q1:new',
    })
    expect(mocks.navigateToReader).toHaveBeenCalledWith('quick-listen')
    expect(document.querySelector('textarea')).toBeNull()
  })

  it('opens the fallback sheet on denied clipboard and cancel keeps the old slot', async () => {
    quickState = {
      id: 'quick-listen',
      title: '保留的随手听',
      contentKey: 'q1:old',
    }
    installClipboard(null)
    await mountLibrary()

    button('粘贴朗读').click()
    await settle()
    expect(document.querySelector('textarea')).not.toBeNull()
    expect(mocks.cancelNavigationMedia).not.toHaveBeenCalled()

    button('取消').click()
    await settleTransition()
    expect(document.querySelector('textarea')).toBeNull()
    expect(mocks.cancelNavigationMedia).toHaveBeenCalledTimes(1)
    expect(mocks.clearQuickListen).not.toHaveBeenCalled()
    expect(mocks.saveQuickListen).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain('保留的随手听')
  })

  it('submits textarea text from the sheet and clears the quick slot explicitly', async () => {
    quickState = {
      id: 'quick-listen',
      title: '旧随手听',
      contentKey: 'q1:old',
    }
    installClipboard(null)
    await mountLibrary()

    button('粘贴朗读').click()
    await settle()
    const input = document.querySelector('textarea')!
    input.value = '手动输入的正文。'
    input.dispatchEvent(new Event('input'))
    await nextTick()
    button('开始朗读').click()
    await settleTransition()

    expect(mocks.stageQuickListen).toHaveBeenCalledWith('手动输入的正文。')
    expect(mocks.navigateToReader).toHaveBeenCalledWith('quick-listen')
    expect(document.querySelector('textarea')).toBeNull()

    mocks.navigateToReader.mockClear()
    button('清空').click()
    await settle()
    expect(mocks.clearQuickListen).toHaveBeenCalledWith('quick-listen')
    expect(mocks.clearReaderLaunchIntent).toHaveBeenCalledWith('quick-listen')
    expect(document.body.textContent).not.toContain('上次随手听 ·')
    expect(mocks.showToast).toHaveBeenCalledWith('已清空上次随手听。')
  })
})
