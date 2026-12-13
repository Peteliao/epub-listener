import { describe, expect, it } from 'vitest'
import {
  FlightRecorder,
  describeFailure,
  describeMediaError,
} from '../src/core/system/FlightRecorder'

function memoryStorage(): Storage {
  const map = new Map<string, string>()
  return {
    get length() {
      return map.size
    },
    clear: () => {
      map.clear()
    },
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => [...map.keys()][index] ?? null,
    removeItem: (key: string) => {
      map.delete(key)
    },
    setItem: (key: string, value: string) => {
      map.set(key, value)
    },
  } as Storage
}

describe('FlightRecorder', () => {
  it('keeps only the newest events in the ring', () => {
    const recorder = new FlightRecorder(null)
    recorder.clear()
    for (let i = 0; i < 300; i += 1) {
      recorder.record('test:event', { i })
    }
    const events = recorder.snapshot()
    expect(events).toHaveLength(240)
    expect(events[0]?.d?.i).toBe(60)
    expect(events[239]?.d?.i).toBe(299)
  })

  it('persists events and reloads them into another instance', () => {
    const storage = memoryStorage()
    const first = new FlightRecorder(storage)
    first.clear()
    first.record('sink:fallback', { error: 'NotAllowedError', code: 4 })
    first.flush()

    const second = new FlightRecorder(storage)
    const events = second.snapshot()
    expect(events.some((event) => event.k === 'sink:fallback')).toBe(true)
    const fallback = events.find((event) => event.k === 'sink:fallback')
    expect(fallback?.d).toMatchObject({ error: 'NotAllowedError', code: 4 })
  })

  it('formats a copyable report with the build id', () => {
    const recorder = new FlightRecorder(null)
    recorder.clear()
    recorder.record('sink:fallback', { error: 'NotAllowedError' })
    const report = recorder.formatReport({ buildId: '0.4.4.test' })
    expect(report).toContain('书声 · 断播黑匣子')
    expect(report).toContain('0.4.4.test')
    expect(report).toContain('sink:fallback')
    expect(report).toContain('NotAllowedError')
  })

  it('clears the persisted ring', () => {
    const storage = memoryStorage()
    const recorder = new FlightRecorder(storage)
    recorder.record('page:hidden')
    expect(recorder.size).toBeGreaterThan(0)
    recorder.clear()
    expect(recorder.size).toBe(0)
    expect(storage.getItem('shusheng:flight-recorder:v1')).toBeNull()
  })

  it('describes an error name and media error code', () => {
    const failure = describeFailure(
      Object.assign(new Error('blocked'), { name: 'NotAllowedError' }),
    )
    expect(failure).toEqual({ name: 'NotAllowedError', message: 'blocked' })
    expect(describeMediaError({ code: 4, message: 'unsupported' } as MediaError))
      .toEqual({ code: 4, message: 'unsupported' })
    expect(describeMediaError(null)).toEqual({ code: null, message: null })
  })
})

describe('FlightRecorder.multiPartRatio (D2)', () => {
  it('computes the share of multi-part synthesis without changing thresholds', () => {
    const recorder = new FlightRecorder(null)
    recorder.clear()
    recorder.record('synth:done', { parts: 1 })
    recorder.record('synth:done', { parts: 3 })
    recorder.record('synth:done', { parts: 1 })
    recorder.record('synth:done', { parts: 2 })
    expect(recorder.multiPartRatio()).toEqual({ ratio: 0.5, multi: 2, total: 4 })
  })

  it('returns zero when there is no synthesis event', () => {
    const recorder = new FlightRecorder(null)
    recorder.clear()
    expect(recorder.multiPartRatio()).toEqual({ ratio: 0, multi: 0, total: 0 })
  })
})
