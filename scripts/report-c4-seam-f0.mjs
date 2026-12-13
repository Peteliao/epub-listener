#!/usr/bin/env node
// C4 (data only): seam F0 jump table for the 3 seamless words × 5 renders,
// comparing the current 7ms crossfade against a candidate 20–40ms adaptive
// fade. Emits WAVs for A/B listening. Never changes production fade length.
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ROOT } from './lib/reading.mjs'
import { createMatchaSynth } from './lib/matchaSynth.mjs'
import { analyzeF0 } from './lib/f0.mjs'
import { normalizeLoudness, writeWav } from './lib/wav.mjs'

const OUT = resolve(ROOT, 'scripts/out/acceptance/c4-seams')
mkdirSync(OUT, { recursive: true })

// word -> two independently rendered parts (the production U+2061 split).
const SEAMS = [
  { id: 'xietian-xiedi', word: '谢天谢地', parts: ['谢天', '谢地'] },
  { id: 'like', word: '立刻', parts: ['立', '刻'] },
  { id: 'digei', word: '递给', parts: ['递', '给'] },
]
const RENDERS = 5
const FADES = [7, 30]

function trim(samples, rate) {
  const thr = 0.0004
  let start = 0; let end = samples.length
  while (start < end && Math.abs(samples[start]) < thr) start += 1
  while (end > start && Math.abs(samples[end - 1]) < thr) end -= 1
  return samples.slice(start, Math.max(start + 1, end))
}

function joinEqualPower(parts, rate, fadeMs) {
  const prepared = parts.map((p) => trim(new Float32Array(p), rate)).filter((p) => p.length)
  const fade = Math.min(Math.round(rate * fadeMs / 1000), Math.floor(Math.min(...prepared.map((p) => p.length)) / 2))
  const total = prepared.reduce((s, p) => s + p.length, 0) - fade * (prepared.length - 1)
  const out = new Float32Array(total)
  let offset = 0
  prepared.forEach((part, index) => {
    if (index === 0) { out.set(part, 0); offset = part.length; return }
    const overlap = offset - fade
    for (let i = 0; i < fade; i += 1) {
      const t = fade <= 1 ? 1 : i / (fade - 1)
      out[overlap + i] = out[overlap + i] * Math.cos(t * Math.PI / 2) + part[i] * Math.sin(t * Math.PI / 2)
    }
    out.set(part.subarray(fade), offset)
    offset += part.length - fade
  })
  return out
}

const synth = await createMatchaSynth()
const rows = []
for (const seam of SEAMS) {
  for (let render = 0; render < RENDERS; render += 1) {
    const parts = seam.parts.map((text) => synth.generateText(text).samples)
    for (const fadeMs of FADES) {
      const joined = joinEqualPower(parts, synth.sampleRate, fadeMs)
      const name = `${seam.id}-r${render + 1}-fade${fadeMs}.wav`
      writeWav(resolve(OUT, name), normalizeLoudness(joined, synth.sampleRate), synth.sampleRate)
      const f0 = analyzeF0(joined, synth.sampleRate)
      rows.push({
        word: seam.word, render: render + 1, fadeMs,
        wav: name,
        jumpRatio: Math.round(f0.jumpRatio * 1000) / 1000,
        maxJump: Math.round(f0.maxJump * 1000) / 1000,
        voicedRatio: Math.round(f0.voicedRatio * 1000) / 1000,
      })
    }
  }
}
synth.free()
writeFileSync(resolve(OUT, 'f0-table.json'), `${JSON.stringify(rows, null, 2)}\n`, 'utf8')

const avg = (xs) => Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 1000) / 1000
const md = [
  '# C4 接缝 F0 跳变表（advisory · 3 词 × 5 渲染 × 2 淡化）',
  '',
  '- 现值 7ms；候选 30ms（自适应 20–40ms 区间代表点）。波形随机，表看分布不看单次。',
  '- F0 跳变比例/最大值越低越平滑；但指标≠听感，须配合 WAV 盲听。',
  '',
  '| 词 | 淡化 | 平均跳变比例 | 平均最大跳变 | 平均浊音比 |',
  '| --- | ---: | ---: | ---: | ---: |',
]
for (const seam of SEAMS) {
  for (const fade of FADES) {
    const rs = rows.filter((r) => r.word === seam.word && r.fadeMs === fade)
    md.push(`| ${seam.word} | ${fade}ms | ${avg(rs.map((r) => r.jumpRatio))} | ${avg(rs.map((r) => r.maxJump))} | ${avg(rs.map((r) => r.voicedRatio))} |`)
  }
}
md.push('', 'WAV 在 `scripts/out/acceptance/c4-seams/`，文件名 `-fade7` vs `-fade30` 即 A/B。')
writeFileSync(resolve(OUT, 'f0-table.md'), `${md.join('\n')}\n`, 'utf8')
console.log(`C4: ${rows.length} 条接缝测量，表 ${resolve(OUT, 'f0-table.md')}`)
