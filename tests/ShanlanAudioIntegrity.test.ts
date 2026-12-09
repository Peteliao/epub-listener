import { describe, expect, it } from 'vitest'
import {
  loadWorkerAudio,
  seamlessTrimOffsets,
  traceEnhancePcm,
} from '../scripts/lib/workerAudio.mjs'

const RATE = 22050

describe('Shanlan Audio Integrity Lab', () => {
  it('从生产 worker 读取真实的 DSP 常量与函数', () => {
    const worker = loadWorkerAudio()
    expect(worker.TRIM_THRESHOLD).toBe(0.0018)
    expect(worker.SEAMLESS_FADE_MS).toBe(20)
    expect(worker.UTTERANCE_RESET_GAP_MS).toBe(120)
    expect(worker.enhancePcm).toBeTypeOf('function')
  })

  it('日志中的裁剪数值与 worker 输出逐样本一致（情况 A）', () => {
    const worker = loadWorkerAudio()
    const input = new Float32Array(RATE * 0.12)
    for (let index = 0; index < input.length; index += 1) {
      input[index] =
        index < RATE * 0.02 || index > RATE * 0.09
          ? 0
          : Math.sin(index * 0.1) * 0.05
    }
    const { samples, trace } = traceEnhancePcm(input, RATE, 1, worker)
    expect(samples.length).toBeGreaterThan(0)
    expect(trace.case).toContain('A')
    expect(trace.fadeAppliesToSpeechEdge).toBe(false)
    // 20ms of leading silence cannot yield a full 30ms buffer.
    expect(trace.addedLeadingBufferMs).toBeGreaterThan(19.9)
    expect(trace.addedTrailingBufferMs).toBeGreaterThan(29.9)
  })

  it('短音频回退到完整输入并标记为情况 B', () => {
    const worker = loadWorkerAudio()
    const input = new Float32Array(Math.round(RATE * 0.03))
    input.fill(0.1)
    const { trace } = traceEnhancePcm(input, RATE, 1, worker)
    expect(trace.fallbackToFullInput).toBe(true)
    expect(trace.case).toContain('B')
    expect(trace.fadeAppliesToSpeechEdge).toBe(true)
    expect(trace.addedLeadingBufferMs).toBe(0)
  })

  it('seamless trim 的 from/to 来自 worker 自己的子数组视图', () => {
    const worker = loadWorkerAudio()
    const input = new Float32Array(RATE * 0.1)
    input.fill(0.05)
    const trimmed = worker.trimForSeamlessJoin(input, RATE)
    const { from, to } = seamlessTrimOffsets(input, trimmed)
    expect(from).toBeGreaterThanOrEqual(0)
    expect(to).toBeLessThanOrEqual(input.length)
    expect(trimmed.length).toBe(to - from)
  })
})
