#!/usr/bin/env node
// B2 (evaluation only): rank context-polyphone characters by pinyin-pro
// accuracy on the dev-only g2pContext corpus. Lists high-confidence candidates
// (accuracy >=98% AND samples >=20) for human review. NEVER auto-adds a char to
// CONTEXT_POLYPHONES — that remains a listening-approved decision.
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pinyin } from 'pinyin-pro'
import { ROOT } from './lib/reading.mjs'
import { normalizeExternalReading } from './lib/externalData.mjs'

const CONTEXT_PATH = resolve(ROOT, 'scripts/data/bytedance-zh-wiki/g2pContext.v1.jsonl')
const FREQ_PATH = resolve(ROOT, 'scripts/data/bytedance-zh-wiki/polyphoneFreq.v1.json')
const OUT = resolve(ROOT, 'scripts/out/b2-context-candidates.json')
const MD = resolve(ROOT, 'scripts/out/b2-context-candidates.md')
// Mirrors CONTEXT_POLYPHONES in the Worker/mirror — already covered, skip.
const ALREADY = new Set(Array.from('了着得长重行乐处还发觉为好数调降盛一不咳'))

function parseJsonl(path) {
  return readFileSync(path, 'utf8').split(/\r?\n/)
    .map((line) => line.trim()).filter((line) => line && !line.startsWith('#'))
    .map((line) => JSON.parse(line))
}

function contextReading(text, index) {
  try {
    const arr = pinyin(text, { type: 'array', toneType: 'num', v: true })
    return normalizeExternalReading(arr[index] ?? '')
  } catch {
    return ''
  }
}

const samples = parseJsonl(CONTEXT_PATH)
const byChar = new Map()
for (const item of samples) {
  if (ALREADY.has(item.char)) continue
  const chars = Array.from(item.text)
  if (chars[item.index] !== item.char) continue
  const predicted = contextReading(item.text, item.index)
  const expected = normalizeExternalReading(item.reading)
  if (!predicted || !expected) continue
  let stat = byChar.get(item.char)
  if (!stat) { stat = { char: item.char, total: 0, correct: 0 }; byChar.set(item.char, stat) }
  stat.total += 1
  if (predicted === expected) stat.correct += 1
}

let freq = {}
try { freq = JSON.parse(readFileSync(FREQ_PATH, 'utf8')).frequencies ?? {} } catch { /* optional */ }
const rows = [...byChar.values()]
  .map((stat) => ({
    ...stat,
    accuracy: Math.round((stat.correct / stat.total) * 1000) / 10,
    corpusFrequency: freq[stat.char]
      ? Object.values(freq[stat.char]).reduce((a, b) => a + b, 0)
      : null,
  }))
  .sort((a, b) => b.accuracy - a.accuracy || b.total - a.total)
const qualified = rows.filter((row) => row.accuracy >= 98 && row.total >= 20)

writeFileSync(OUT, `${JSON.stringify({
  generatedAt: new Date().toISOString(),
  policy: { minAccuracy: 98, minSamples: 20, alreadyCovered: Array.from(ALREADY) },
  note: 'Evaluation only. Adding a char to CONTEXT_POLYPHONES requires listening approval.',
  qualified: qualified.length,
  rows,
}, null, 2)}\n`, 'utf8')

const lines = [
  '# B2 上下文多音字评估榜（仅评测，不自动加运行字）',
  '',
  '- 数据源：开发期 g2pContext.v1.jsonl（2,000 条，不进运行时）。',
  '- 口径：pinyin-pro 在上下文取音 vs 语料标注；已覆盖的 19 个字已排除。',
  '- 准入线：准确率 ≥98% 且样本 ≥20（报告 B2）。达标只是候选，仍须盲听确认。',
  `- 达标候选：${qualified.length} 个。`,
  '',
  '| 字 | 准确率 | 样本 | 语料频次 | 达标 |',
  '| --- | ---: | ---: | ---: | --- |',
]
for (const row of rows.slice(0, 40)) {
  lines.push(`| ${row.char} | ${row.accuracy}% | ${row.total} | ${row.corpusFrequency ?? '—'} | ${row.accuracy >= 98 && row.total >= 20 ? '✅' : ''} |`)
}
writeFileSync(MD, `${lines.join('\n')}\n`, 'utf8')
console.log(`B2 评估：${rows.length} 字，达标候选 ${qualified.length} 个`)
console.log(`榜单 ${MD}`)
