/**
 * Merges several synthesized sentences into one media resource.
 *
 * Every sentence boundary used to cost a src swap plus a JavaScript callback,
 * and iOS suspends both while the screen is locked. Folding the sentence
 * audio and the pauses between them into a single clip keeps the reading chain
 * inside the media element, so a locked screen only has to keep one resource
 * playing.
 */

export interface BatchClip {
  buffer: AudioBuffer
  /** Silence after the clip, in milliseconds of listening time. */
  gapAfterMs: number
}

export interface BatchSegment {
  /** Media seconds where the clip starts. */
  startSec: number
  /** Media seconds where the clip's audio ends and its pause begins. */
  endSec: number
}

export interface AudioBatch {
  buffer: AudioBuffer
  segments: BatchSegment[]
  durationSec: number
}

export type BufferFactory = (length: number, sampleRate: number) => AudioBuffer

export function buildAudioBatch(
  clips: BatchClip[],
  createBuffer: BufferFactory,
  rate = 1,
): AudioBatch {
  if (clips.length === 0) throw new Error('批次内没有可合并的音频。')

  const sampleRate = clips[0]!.buffer.sampleRate
  // The element plays the batch at `rate`, so a pause has to be stretched by
  // the same factor to keep its listening length.
  const speed = Number.isFinite(rate) && rate > 0 ? rate : 1
  const gapSamples = (ms: number): number =>
    Number.isFinite(ms) && ms > 0
      ? Math.round(((ms * speed) / 1000) * sampleRate)
      : 0

  let total = 0
  for (const clip of clips) {
    if (clip.buffer.sampleRate !== sampleRate) {
      throw new Error('批次内的音频采样率不一致。')
    }
    total += clip.buffer.length + gapSamples(clip.gapAfterMs)
  }

  const buffer = createBuffer(total, sampleRate)
  const data = buffer.getChannelData(0)
  const segments: BatchSegment[] = []
  let offset = 0

  for (const clip of clips) {
    const samples = clip.buffer.getChannelData(0)
    data.set(samples, offset)
    const startSec = offset / sampleRate
    offset += samples.length
    segments.push({ startSec, endSec: offset / sampleRate })
    offset += gapSamples(clip.gapAfterMs)
  }

  return { buffer, segments, durationSec: total / sampleRate }
}

/**
 * Index of the sentence a media position belongs to. A position inside a pause
 * still belongs to the sentence that just ended, so the highlight does not
 * flicker to the next sentence before it starts.
 */
export function segmentIndexAt(
  segments: BatchSegment[],
  seconds: number,
): number {
  if (segments.length === 0) return -1
  if (!Number.isFinite(seconds) || seconds <= segments[0]!.startSec) return 0

  let index = 0
  for (let i = 0; i < segments.length; i += 1) {
    if (seconds >= segments[i]!.startSec) index = i
    else break
  }
  return index
}
