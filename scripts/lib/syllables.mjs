// Dev-only: syllable segmentation + F0 window analysis.
//
// The segmentation is the 10ms-energy + zero-crossing dynamic program that
// scripts/lab-diji.mjs has been using: a boundary must sit at a low-energy dip
// (or inside a pause shorter than 150ms), gets a discount when speech bursts
// right after it (fricative/stop onset) and pays a penalty for deviating from
// the typical 160ms syllable. It reproduces the dip structure verified by hand
// on the 10ms envelope; co-articulated pairs can still be split inside one
// voiced stretch, and such a segment is flagged 'tailOf'.
//
// It lives here so the DSP labs share one implementation instead of copying it.
import { analyzeF0 } from './f0.mjs'

export const SEGMENT_DEFAULTS = Object.freeze({
  frameMs: 10,
  floorDb: -46,
  lambda: 0.9,
  jumpWeight: 22,
  targetSyllableMs: 160,
})

/**
 * Segment a sample buffer into k syllables.
 *
 * options.range  [startSample, endSample) restricts the analysis window.
 * options.frameMs / floorDb / lambda / jumpWeight override the defaults.
 */
export function segmentSyllables(samples, rate, k, options = {}) {
  const frameMs = options.frameMs ?? SEGMENT_DEFAULTS.frameMs
  const frame = Math.max(1, Math.round(rate * frameMs / 1000))
  const offsetSamples = options.range?.[0] ?? 0
  const endSamples = options.range?.[1] ?? samples.length
  const offsetMs = (offsetSamples / rate) * 1000
  const view = samples.subarray(offsetSamples, endSamples)
  const windows = Math.floor(view.length / frame)
  const db = new Float64Array(windows)
  const zcr = new Float64Array(windows)
  for (let index = 0; index < windows; index += 1) {
    let sum = 0
    let crossings = 0
    const offset = index * frame
    for (let i = 0; i < frame; i += 1) {
      const value = view[offset + i] ?? 0
      sum += value * value
      if (i > 0 && (value >= 0) !== ((view[offset + i - 1] ?? 0) >= 0)) crossings += 1
    }
    const rms = Math.sqrt(sum / frame)
    db[index] = rms > 0 ? Math.max(-80, 20 * Math.log10(rms)) : -80
    zcr[index] = crossings / frame
  }
  const floorDb = options.floorDb ?? SEGMENT_DEFAULTS.floorDb
  let first = -1
  let last = -1
  for (let index = 0; index < windows; index += 1) if (db[index] >= floorDb) { first = index; break }
  for (let index = windows - 1; index >= 0; index -= 1) if (db[index] >= floorDb) { last = index; break }
  if (first < 0) {
    first = 0
    last = Math.max(0, windows - 1)
  }
  const from = Math.max(0, first - 1)
  const to = Math.min(windows, last + 2)
  const n = to - from
  const millisPerFrame = frameMs
  const minDur = Math.max(6, Math.round(60 / millisPerFrame))
  const maxDur = Math.round(700 / millisPerFrame)
  const target = Math.round((options.targetSyllableMs ?? SEGMENT_DEFAULTS.targetSyllableMs) / millisPerFrame)
  const lambda = options.lambda ?? SEGMENT_DEFAULTS.lambda
  const jumpWeight = options.jumpWeight ?? SEGMENT_DEFAULTS.jumpWeight

  const cut = new Float64Array(n + 1).fill(0)
  const usable = new Uint8Array(n + 1)
  for (let position = 1; position < n; position += 1) {
    const index = from + position
    let nextLoud = -80
    for (let d = 1; d <= 15 && index + d < windows; d += 1) {
      nextLoud = Math.max(nextLoud, db[index + d])
    }
    if (db[index] < floorDb && nextLoud < floorDb) continue
    const jump = zcr[Math.min(windows - 1, index + 1)] - zcr[Math.max(0, index - 1)]
    cut[position] = db[index] - jumpWeight * Math.max(0, jump)
    usable[position] = 1
  }

  const INF = Number.POSITIVE_INFINITY
  const dp = Array.from({ length: k + 1 }, () => new Float64Array(n + 1).fill(INF))
  const back = Array.from({ length: k + 1 }, () => new Int32Array(n + 1).fill(-1))
  dp[0][0] = 0
  for (let j = 1; j <= k; j += 1) {
    for (let i = j * minDur; i <= n - (k - j) * minDur; i += 1) {
      for (let length = minDur; length <= maxDur; length += 1) {
        const prev = i - length
        if (prev < (j - 1) * minDur) break
        if (dp[j - 1][prev] === INF) continue
        if (j !== k && !usable[i]) continue
        const extra = (j === k ? 0 : cut[i]) + lambda * ((length - target) / 10) ** 2
        const value = dp[j - 1][prev] + extra
        if (value < dp[j][i]) {
          dp[j][i] = value
          back[j][i] = length
        }
      }
    }
  }
  let boundaries
  if (dp[k][n] === INF) {
    boundaries = []
    for (let index = 0; index <= k; index += 1) boundaries.push(Math.round((n * index) / k))
  } else {
    boundaries = [n]
    let position = n
    for (let j = k; j >= 1; j -= 1) {
      position -= back[j][position]
      boundaries.unshift(position)
    }
  }

  const segments = []
  for (let index = 0; index < k; index += 1) {
    const startWindow = from + boundaries[index]
    const endWindow = from + boundaries[index + 1]
    const startSample = startWindow * frame
    const endSample = Math.min(view.length, endWindow * frame)
    let sum = 0
    let segPeak = 0
    for (let i = startSample; i < endSample; i += 1) {
      sum += view[i] ** 2
      const magnitude = Math.abs(view[i])
      if (magnitude > segPeak) segPeak = magnitude
    }
    const count = Math.max(1, endSample - startSample)
    const segRms = Math.sqrt(sum / count)
    segments.push({
      startSample: offsetSamples + startSample,
      endSample: offsetSamples + endSample,
      startMs: offsetMs + startWindow * millisPerFrame,
      endMs: offsetMs + endWindow * millisPerFrame,
      ms: (count / rate) * 1000,
      rms: segRms,
      db: segRms > 0 ? 20 * Math.log10(segRms) : -120,
      peak: segPeak,
    })
  }
  for (let index = 1; index < segments.length; index += 1) {
    const current = segments[index]
    const previous = segments[index - 1]
    if (current.ms < 100 && current.db < previous.db - 5) current.tailOf = index - 1
  }
  return segments
}

/**
 * F0 summary of one time window, plus the number of rising runs.
 *
 * The 便宜 family is the project's reference case for "two 阳平 syllables fuse
 * into one long rising gesture": the fused word shows ONE rising run, the
 * 轻声 reading shows TWO. Counting runs over the word window is therefore a
 * direct, reproducible measure of the fusion.
 */
export function analyzeWindowF0(samples, rate, startMs, endMs, options = {}) {
  const from = Math.max(0, Math.round((startMs / 1000) * rate))
  const to = Math.min(samples.length, Math.round((endMs / 1000) * rate))
  const window = samples.subarray(from, to)
  if (window.length < rate * 0.04) {
    return {
      windowStartMs: startMs, windowEndMs: endMs,
      frames: 0, voicedFrames: 0, risingRuns: 0,
      meanF0: null, minF0: null, maxF0: null, slopeHzPerSec: null,
    }
  }
  const report = analyzeF0(window, rate, options)
  const frames = report.frames ?? []
  const voiced = frames.filter((frame) => frame.f0 !== null)
  // A rising run is a maximal voiced stretch whose F0 climbs by more than
  // 15Hz in total; the fuse shows one long climb, the separated reading two.
  const minRise = options.minRiseHz ?? 15
  const runs = []
  let current = null
  for (const frame of voiced) {
    if (current === null) {
      current = { start: frame.timeMs, end: frame.timeMs, from: frame.f0, to: frame.f0 }
      continue
    }
    if (frame.f0 > current.to) {
      current.to = frame.f0
      current.end = frame.timeMs
    } else {
      if (current.to - current.from >= minRise) runs.push(current)
      current = { start: frame.timeMs, end: frame.timeMs, from: frame.f0, to: frame.f0 }
    }
  }
  if (current && current.to - current.from >= minRise) runs.push(current)
  // 「回落」= F0 在上行之后明显掉头。便+宜 若融成一段长升调，窗口内没有回落；
  // 若是两个独立阳平，宜的起音落在便的调尾之下，窗口内至少有一次回落。
  const resetDropRatio = options.resetDropRatio ?? 0.08
  let resets = 0
  let peak = voiced.length ? voiced[0].f0 : null
  for (const frame of voiced) {
    if (peak === null) { peak = frame.f0; continue }
    if (frame.f0 > peak) { peak = frame.f0; continue }
    if (peak > 0 && (peak - frame.f0) / peak > resetDropRatio) {
      resets += 1
      peak = frame.f0
    }
  }
  const contour = voiced.map((frame) => ({ t: Math.round(frame.timeMs * 10) / 10, f0: Math.round(frame.f0 * 10) / 10 }))
  const first = voiced[0]
  const last = voiced[voiced.length - 1]
  const slope = first && last && last.timeMs > first.timeMs
    ? (last.f0 - first.f0) / ((last.timeMs - first.timeMs) / 1000)
    : null
  return {
    windowStartMs: startMs,
    windowEndMs: endMs,
    frames: frames.length,
    voicedFrames: voiced.length,
    risingRuns: runs.length,
    riseMs: runs.map((run) => Math.round(run.end - run.start)),
    resets,
    contour,
    meanF0: voiced.length ? voiced.reduce((sum, frame) => sum + frame.f0, 0) / voiced.length : null,
    minF0: voiced.length ? Math.min(...voiced.map((frame) => frame.f0)) : null,
    maxF0: voiced.length ? Math.max(...voiced.map((frame) => frame.f0)) : null,
    slopeHzPerSec: slope,
  }
}
