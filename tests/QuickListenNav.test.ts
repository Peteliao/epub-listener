import { afterEach, describe, expect, it } from 'vitest'
import {
  clearReaderLaunchIntent,
  navigateToLibrary,
  navigateToReader,
  peekReaderLaunchIntent,
  setReaderLaunchIntent,
  takeReaderLaunchIntent,
} from '../src/ui/nav'

afterEach(() => {
  clearReaderLaunchIntent()
  window.location.hash = ''
})

describe('one-shot reader launch intent', () => {
  it('keeps a token, content key and autoPlay flag until consumed', () => {
    const first = setReaderLaunchIntent({
      bookId: 'quick-listen',
      contentKey: 'q1:abc:10',
    })
    const second = setReaderLaunchIntent({
      bookId: 'quick-listen',
      contentKey: 'q1:def:10',
    })
    expect(second.token).toBeGreaterThan(first.token)
    expect(peekReaderLaunchIntent()).toMatchObject({
      bookId: 'quick-listen',
      contentKey: 'q1:def:10',
      autoPlay: true,
    })

    expect(takeReaderLaunchIntent('other-book', 'q1:def:10')).toBeNull()
    expect(peekReaderLaunchIntent()).not.toBeNull()
    expect(takeReaderLaunchIntent('quick-listen', 'q1:abc:10')).toBeNull()
    expect(peekReaderLaunchIntent()).toBeNull()
  })

  it('consumes exactly once for the matching book and body', () => {
    setReaderLaunchIntent({ bookId: 'quick-listen', contentKey: 'q1:abc:10' })
    expect(takeReaderLaunchIntent('quick-listen', 'q1:abc:10')).toMatchObject({
      bookId: 'quick-listen',
      autoPlay: true,
    })
    expect(takeReaderLaunchIntent('quick-listen', 'q1:abc:10')).toBeNull()
  })

  it('drops an unmatched intent when navigating to another book or leaving', () => {
    setReaderLaunchIntent({ bookId: 'quick-listen', contentKey: 'q1:abc:10' })
    navigateToReader('normal-book')
    expect(peekReaderLaunchIntent()).toBeNull()

    setReaderLaunchIntent({ bookId: 'quick-listen', contentKey: 'q1:abc:10' })
    navigateToLibrary()
    expect(peekReaderLaunchIntent()).toBeNull()
  })
})
