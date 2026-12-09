import { describe, expect, it } from 'vitest'
import { buildAudioBatch, segmentIndexAt } from '../src/core/tts/AudioBatch'

function clip(seconds: number, sampleRate = 22050): AudioBuffer {
  const samples = new Float32Array(Math.round(seconds * sampleRate))
  for (let i = 0; i < samples.length; i += 1) samples[i] = 1
  return {
    sampleRate,
    length: samples.length,
    duration: seconds,
    getChannelData: () => samples,
  } as unknown as AudioBuffer
}

function factory() {
  const created: Array<{ length: number; sampleRate: number; data: Float32Array }> = []
  const create = (length: number, sampleRate: number): AudioBuffer => {
    const data = new Float32Array(length)
    created.push({ length, sampleRate, data })
    return {
      sampleRate,
      length,
      duration: length / sampleRate,
      getChannelData: () => data,
    } as unknown as AudioBuffer
  }
  return { create, created }
}

describe('buildAudioBatch', () => {
  it('concatenates clips and keeps the pause between them', () => {
    const { create, created } = factory()
    const batch = buildAudioBatch(
      [
        { buffer: clip(1), gapAfterMs: 200 },
        { buffer: clip(0.5), gapAfterMs: 0 },
      ],
      create,
    )

    expect(created[0]!.sampleRate).toBe(22050)
    expect(created[0]!.length).toBe(22050 + 4410 + 11025)
    expect(batch.durationSec).toBeCloseTo(1.7, 5)
    expect(batch.segments).toEqual([
      { startSec: 0, endSec: 1 },
      { startSec: 1.2, endSec: 1.7 },
    ])
  })

  it('leaves the silence between clips silent', () => {
    const { create, created } = factory()
    buildAudioBatch(
      [
        { buffer: clip(0.1), gapAfterMs: 100 },
        { buffer: clip(0.1), gapAfterMs: 0 },
      ],
      create,
    )

    const data = created[0]!.data
    expect(data[0]).toBe(1)
    expect(data[2205 + 5]).toBe(0)
    expect(data[2205 + 2205 + 5]).toBe(1)
  })

  it('stretches pauses by the playback rate so they keep their length', () => {
    const { create, created } = factory()
    buildAudioBatch([{ buffer: clip(0.1), gapAfterMs: 200 }], create, 1.5)

    // 200ms at 1.5x needs 300ms of media to stay 200ms on the clock.
    expect(created[0]!.length).toBe(2205 + Math.round(0.3 * 22050))
  })

  it('rejects clips that do not share a sample rate', () => {
    const { create } = factory()
    expect(() =>
      buildAudioBatch(
        [
          { buffer: clip(0.1, 22050), gapAfterMs: 0 },
          { buffer: clip(0.1, 24000), gapAfterMs: 0 },
        ],
        create,
      ),
    ).toThrow(/采样率/)
  })

  it('rejects an empty batch', () => {
    expect(() => buildAudioBatch([], factory().create)).toThrow()
  })
})

describe('segmentIndexAt', () => {
  const segments = [
    { startSec: 0, endSec: 1 },
    { startSec: 1.2, endSec: 1.7 },
    { startSec: 1.9, endSec: 2.4 },
  ]

  it('keeps the finished sentence during its pause', () => {
    expect(segmentIndexAt(segments, 0.5)).toBe(0)
    expect(segmentIndexAt(segments, 1.1)).toBe(0)
    expect(segmentIndexAt(segments, 1.25)).toBe(1)
    expect(segmentIndexAt(segments, 1.8)).toBe(1)
    expect(segmentIndexAt(segments, 5)).toBe(2)
  })

  it('clamps to the first sentence', () => {
    expect(segmentIndexAt(segments, -1)).toBe(0)
    expect(segmentIndexAt(segments, Number.NaN)).toBe(0)
    expect(segmentIndexAt([], 1)).toBe(-1)
  })
})
