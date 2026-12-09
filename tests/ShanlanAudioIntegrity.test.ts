import { describe, expect, it } from 'vitest'
import {
  loadWorkerAudio,
  seamlessTrimOffsets,
  traceEnhancePcm,
} from '../scripts/lib/workerAudio.mjs'

const RATE = 22050
const W = (ms: number) => Math.round((RATE * ms) / 1000)

describe('Shanlan Audio Integrity Lab', () => {
  it('从生产 worker 读取真实的 DSP 常量与函数', () => {
    const worker = loadWorkerAudio()
    expect(worker.TRIM_THRESHOLD).toBe(0.0005)
    expect(worker.SILENCE_WINDOW_MS).toBe(15)
    expect(worker.ZERO_LEAD_MS).toBe(40)
    expect(worker.ZERO_TAIL_MS).toBe(50)
    expect(worker.FADE_MS).toBe(8)
    expect(worker.LIMIT_KNEE).toBeGreaterThanOrEqual(0.8)
    expect(worker.SEAMLESS_FADE_MS).toBe(8)
    expect(worker.SEAMLESS_TRIM_RATIO).toBe(0.004)
    expect(worker.UTTERANCE_RESET_GAP_MS).toBe(120)
    expect(worker.enhancePcm).toBeTypeOf('function')
  })

  it('首尾补真零静音，淡入淡出绝不触碰有效语音', () => {
    const worker = loadWorkerAudio()
    const input = new Float32Array(RATE * 0.12)
    for (let i = W(20); i < W(90); i += 1) input[i] = Math.sin(i * 0.1) * 0.05
    const { samples, trace } = traceEnhancePcm(input, RATE, 1, worker)

    expect(trace.fadeAppliesToSpeechEdge).toBe(false)
    expect(trace.addedLeadingBufferMs).toBeCloseTo(40, 6)
    expect(trace.addedTrailingBufferMs).toBeGreaterThan(49.9)
    expect(trace.fadeMs).toBeGreaterThan(7.9)
    expect(trace.fadeInEnd).toBe(trace.speechStartOut)
    expect(trace.fadeOutStart).toBe(trace.speechEndOut)
    for (let i = 0; i < trace.zeroLeadSamples; i += 1) {
      expect(samples[i]).toBe(0)
    }
    for (let i = trace.speechEndOut; i < samples.length; i += 1) {
      expect(samples[i]).toBe(0)
    }
  })

  it('短音频不再回退裸奔，同样获得零垫片', () => {
    const worker = loadWorkerAudio()
    const input = new Float32Array(W(30))
    input.fill(0.1)
    const { samples, trace } = traceEnhancePcm(input, RATE, 1, worker)
    expect(trace.fallbackToFullInput).toBe(false)
    expect(trace.case).toContain('zero padding')
    expect(trace.addedLeadingBufferMs).toBeCloseTo(40, 6)
    expect(trace.addedTrailingBufferMs).toBeGreaterThan(49.9)
    expect(samples.length).toBe(
      input.length + trace.zeroLeadSamples + trace.zeroTailSamples,
    )
  })

  it('弱尾音（0.0006）不会被 0.0018 门限削掉', () => {
    const worker = loadWorkerAudio()
    const input = new Float32Array(RATE * 0.12)
    for (let i = W(20); i < W(90); i += 1) input[i] = 0.1
    for (let i = W(90); i < W(100); i += 1) input[i] = 0.0006
    const { trace } = traceEnhancePcm(input, RATE, 1, worker)
    // The 15ms window keeps a full window past the weak tail before padding.
    expect(trace.removedTrailingSamples).toBeLessThanOrEqual(W(6) + 1)
    expect(trace.retainedTailSamples).toBeGreaterThan(0)
  })

  it('seamless trim 保住低于旧 2% 门限的弱辅音', () => {
    const worker = loadWorkerAudio()
    const input = new Float32Array(W(100))
    for (let i = W(40); i < W(80); i += 1) input[i] = 0.3
    // 0.002 < old peak*2% (0.006), but above the new conservative floor.
    for (let i = 0; i < W(40); i += 1) input[i] = 0.002
    const trimmed = worker.trimForSeamlessJoin(input, RATE)
    const { from, to } = seamlessTrimOffsets(input, trimmed)
    expect(from).toBe(0)
    expect(to).toBeGreaterThan(W(80))
  })

  it('seamless trim 的 from/to 来自 worker 自己的子数组视图', () => {
    const worker = loadWorkerAudio()
    const input = new Float32Array(W(100))
    input.fill(0.05)
    const trimmed = worker.trimForSeamlessJoin(input, RATE)
    const { from, to } = seamlessTrimOffsets(input, trimmed)
    expect(from).toBeGreaterThanOrEqual(0)
    expect(to).toBeLessThanOrEqual(input.length)
    expect(trimmed.length).toBe(to - from)
  })
})
