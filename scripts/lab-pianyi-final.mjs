#!/usr/bin/env node
// 「便宜」语境分化定稿包（2026-12-21 第十三轮）。
//
// 把新配置（按语境分化的读音 + 句首第 0 字符不注前导静音边界）与几个对照放进
// 同一批真实 WASM 音频：
//   1. 占便宜没够。：新配置 / 占便宜改带调 yi2 / 带调且保留词首边界 / 第六轮旧配置
//      —— 用来定「占便宜」的最终读音。
//   2. 便宜族三字词：新配置（带调）vs 第六轮旧配置（轻声）—— 复核第六轮记录过的
//      「pian2 + yi2 两个阳平连读合并成一个长升调」是否在新语境下复现。
//   3. c1 / c2 / c3 / c5：新配置的回归对照。
//
// 音频是过完 worker enhancePcm 的成品（= App 实际播放的波形）。
// 时长口径：消融（整句时长 − 去掉该音素后时长），3 次独立采样取中位数。
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ROOT, BOUNDARY_PHONE, loadMatchaAssets, maxWordLength } from './lib/reading.mjs'
import { sentenceTokens } from './lib/fusionRisk.mjs'
import { createMatchaSynth } from './lib/matchaSynth.mjs'
import { writeWav } from './lib/wav.mjs'
import { loadWorkerDsp } from './lib/workerDsp.mjs'
import {
  applySeamlessUtteranceResets,
  applyUtteranceResets,
  buildRuntimeLexicon,
  loadWordLists,
  overlayProtectedWords,
  protectPronunciations,
} from './lib/wordFamily.mjs'

const OUT = resolve(ROOT, 'scripts/out/lab-pianyi-final')
const DRAWS = 3

const VARIANTS = {
  new: {
    label: '方案A：定语行带调 + 三字词带调',
    mode: 'current', leadQuote: false,
  },
  old: {
    label: '方案B：三字词轻声、无定语行',
    mode: 'old', leadQuote: false,
  },
  oldProd: {
    label: '旧生产全貌（三字词轻声 + 保留词首静音边界）',
    mode: 'old', leadQuote: true,
  },
  zhanYi2: {
    label: '占便宜改带调 yi2（无词首边界）',
    mode: 'zhan-yi2', leadQuote: false,
  },
  zhanYi2Quote: {
    label: '占便宜改带调 yi2 + 保留词首静音边界',
    mode: 'zhan-yi2', leadQuote: true,
  },
}

const CASES = [
  { id: 'c1', label: '裸词·形容词', sentence: '这东西很便宜。', word: '便宜', variants: ['new'] },
  { id: 'c2', label: '裸词·定语', sentence: '买点便宜的衣服。', word: '便宜', variants: ['new'] },
  { id: 'c3', label: '三字词·贪小便宜', sentence: '贪小便宜吃大亏。', word: '小便宜', variants: ['new', 'old'] },
  { id: 'c4', label: '三字词·占便宜', sentence: '占便宜没够。', word: '占便宜', variants: ['new', 'zhanYi2', 'zhanYi2Quote', 'oldProd'] },
  { id: 'c5', label: '孤立词', sentence: '便宜。', word: '便宜', variants: ['new'] },
  { id: 'f1', label: '族·小便宜', sentence: '他这个人最爱占小便宜。', word: '小便宜', variants: ['new', 'old'] },
  { id: 'f2', label: '族·捡便宜', sentence: '他只想捡便宜。', word: '捡便宜', variants: ['new', 'old'] },
  { id: 'f3', label: '族·讨便宜', sentence: '不要总想着讨便宜。', word: '讨便宜', variants: ['new', 'old'] },
  { id: 'f4', label: '族·贪便宜', sentence: '他不肯吃亏，只想贪便宜。', word: '贪便宜', variants: ['new', 'old'] },
  { id: 'f5', label: '族·便宜货', sentence: '这全是便宜货。', word: '便宜货', variants: ['new', 'old'] },
]

// 第六轮旧读音：便宜族三字词全部轻声。
const OLD_ROWS = new Map([
  ['小便宜', '小便宜 xiao3 pian2 yi'],
  ['捡便宜', '捡便宜 jian3 pian2 yi'],
  ['讨便宜', '讨便宜 tao3 pian2 yi'],
  ['贪便宜', '贪便宜 tan1 pian2 yi'],
])

function rewriteOverlay(text, mode) {
  if (mode === 'current') return text
  const out = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) { out.push(line); continue }
    const word = trimmed.split(/\s+/)[0]
    if (mode === 'old') {
      if (OLD_ROWS.has(word)) { out.push(OLD_ROWS.get(word)); continue }
      if (word === '便宜的') continue
    }
    if (mode === 'zhan-yi2' && word === '占便宜') {
      out.push('占便宜 zhan4 pian2 yi2')
      continue
    }
    out.push(line)
  }
  return out.join('\n')
}

/** 与 worker / pronunciationGuard 一致的运行时文本准备顺序。 */
function prepareRuntimeText(text, protectedWords, lists) {
  const punctuationResets = applyUtteranceResets(text, protectedWords, lists.resetWords)
  return applySeamlessUtteranceResets(
    applyUtteranceResets(
      protectPronunciations(punctuationResets, protectedWords),
      protectedWords,
      lists.resetWords,
    ),
    lists.seamlessResets,
  )
}

/** 目标词落在更长的整词行里时按字符位置定位（例：「便宜」被「便宜的」吸收）。 */
function planCase(runtimeText, effective, maxLength, word) {
  const { tokens, ranges } = sentenceTokens(runtimeText, effective, maxLength)
  const chars = Array.from(runtimeText)
  const target = Array.from(word)
  for (let index = 0; index + target.length <= chars.length; index += 1) {
    if (!target.every((char, offset) => chars[index + offset] === char)) continue
    const range = ranges.find((item) => index >= item.startChar && index < item.endChar)
    if (!range) continue
    const phoneIdx = []
    for (let i = range.start; i < range.end; i += 1) {
      if (tokens[i] !== BOUNDARY_PHONE) phoneIdx.push(i)
    }
    const offset = index - range.startChar
    if (phoneIdx.length < offset + 2) continue
    return { tokens, bian: phoneIdx[offset], yi: phoneIdx[offset + 1] }
  }
  return { tokens, bian: null, yi: null }
}

function durationMs(samples, sampleRate) {
  return samples.length / sampleRate * 1000
}

function median(values) {
  const sorted = values.slice().sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

function round1(value) {
  return Math.round(value * 10) / 10
}

async function main() {
  const startedAt = Date.now()
  const wavDir = join(OUT, 'wav')
  mkdirSync(wavDir, { recursive: true })
  const assets = await loadMatchaAssets()
  const lists = loadWordLists()
  const dsp = loadWorkerDsp()
  const synth = await createMatchaSynth({ quiet: true })

  const overlays = new Map()
  for (const [id, variant] of Object.entries(VARIANTS)) {
    const overlayText = rewriteOverlay(assets.overlayText, variant.mode)
    const runtime = buildRuntimeLexicon({
      lexiconText: assets.lexiconText,
      curatedText: overlayText,
      bookText: '',
    })
    const protectedWords = overlayProtectedWords(runtime.auditMap, lists.protectedWords)
    overlays.set(id, {
      ...variant,
      effective: runtime.runtimeMap,
      maxLength: maxWordLength(runtime.runtimeMap),
      protectedWords,
    })
  }

  const rows = []
  for (const item of CASES) {
    for (const variantId of item.variants) {
      const variant = overlays.get(variantId)
      const runtimeText = prepareRuntimeText(item.sentence, variant.protectedWords, lists)
      const planned = planCase(runtimeText, variant.effective, variant.maxLength, item.word)
      let tokens = planned.tokens.slice()
      let bian = planned.bian
      let yi = planned.yi
      if (variant.leadQuote) {
        tokens = [BOUNDARY_PHONE, ...tokens]
        if (bian !== null) bian += 1
        if (yi !== null) yi += 1
      }
      const unknown = tokens.filter((token) => !assets.tokens.has(token))
      const bianValues = []
      const yiValues = []
      const lengths = []
      let written = false
      for (let draw = 0; draw < DRAWS; draw += 1) {
        const full = synth.generate(tokens)
        const noBian = synth.generate(tokens.filter((_, index) => index !== bian))
        const noYi = synth.generate(tokens.filter((_, index) => index !== yi))
        const fullMs = durationMs(dsp.enhancePcm(full.samples, full.sampleRate, 1), full.sampleRate)
        const bianMs = durationMs(dsp.enhancePcm(noBian.samples, noBian.sampleRate, 1), noBian.sampleRate)
        const yiMs = durationMs(dsp.enhancePcm(noYi.samples, noYi.sampleRate, 1), noYi.sampleRate)
        bianValues.push(fullMs - bianMs)
        yiValues.push(fullMs - yiMs)
        lengths.push(fullMs)
        if (!written) {
          writeWav(join(wavDir, item.id + '-' + variantId + '.wav'),
            dsp.enhancePcm(full.samples, full.sampleRate, 1), full.sampleRate)
          written = true
        }
      }
      rows.push({
        id: item.id, label: item.label, sentence: item.sentence, word: item.word,
        variant: variantId, variantLabel: variant.label,
        tokens: tokens.join(' '), runtimeText,
        lengthMs: round1(median(lengths)),
        bianMs: round1(median(bianValues)),
        yiMs: round1(median(yiValues)),
        unknown,
      })
      console.log(item.id + ' ' + variantId + '  ' + tokens.join(' ')
        + '  ' + round1(median(lengths)) + 'ms  便=' + round1(median(bianValues))
        + '  宜=' + round1(median(yiValues)))
    }
  }

  writeFileSync(join(OUT, 'report.json'), JSON.stringify({
    generatedAt: new Date().toISOString(),
    elapsedMs: Date.now() - startedAt,
    rows,
  }, null, 2), 'utf8')
  writeFileSync(join(OUT, 'report.md'), renderMarkdown(rows), 'utf8')
  writeFileSync(join(OUT, 'listen.html'), renderHtml(rows), 'utf8')
  console.log('完成：' + OUT)
}

function renderMarkdown(rows) {
  const lines = [
    '# 「便宜」语境分化定稿包',
    '',
    '- 时长口径：过 worker enhancePcm 后，整句时长 − 去掉该音素后的时长，3 次独立采样取中位数。',
    '- 当前生产配置 = 裸词/占便宜/三字便宜词（小便宜/捡便宜/讨便宜/贪便宜）轻声；「便宜的」与「便宜货」带调 pian2 yi2（两者仍待 f5 raw 核查后定夺）；句首没有任何语音 token 时对白名单 4 词不注前导 "（经历、谢天谢地 除外）。',
    '- 方案A / 方案B 同时差「三字词读音」与「定语行」两项；c1 / c4 / c5 两者读音一致。',
    '',
    '| 语境 | 变体 | tokens | 整句 ms | 便 ms | 宜 ms |',
    '| --- | --- | --- | ---: | ---: | ---: |',
  ]
  for (const row of rows) {
    lines.push('| ' + row.id + ' ' + row.label + ' | ' + row.variant + ' | `' + row.tokens
      + '` | ' + row.lengthMs + ' | ' + row.bianMs + ' | ' + row.yiMs + ' |')
  }
  return lines.join('\n') + '\n'
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function renderHtml(rows) {
  const byCase = new Map()
  for (const row of rows) {
    if (!byCase.has(row.id)) byCase.set(row.id, [])
    byCase.get(row.id).push(row)
  }
  const letters = 'ABCDEFGH'
  const sections = []
  for (const [id, group] of byCase) {
    const samples = []
    const reveal = []
    group.forEach((row, index) => {
      const letter = letters[index]
      samples.push('<div class=\'sample\'><span class=\'tag\'>样本 ' + letter + '</span>'
        + '<audio controls preload=\'none\' src=\'wav/' + row.id + '-' + row.variant + '.wav\'></audio>'
        + '<span class=\'dur\'>' + row.lengthMs + ' ms（过 DSP）</span></div>')
      reveal.push('<tr><td>样本 ' + letter + '</td><td>' + row.variantLabel + '</td><td><code>'
        + escapeHtml(row.tokens) + '</code></td><td>' + row.lengthMs + '</td><td>' + row.bianMs,
        + '</td><td>' + row.yiMs + '</td></tr>')
    })
    const first = group[0]
    sections.push('<h2>' + escapeHtml(id + ' ' + first.label + ' · ' + first.sentence) + '</h2>'
      + '<p class=\'hint\'>先盲听上面的样本，记下你认为最清楚的一组；揭晓在下方。</p>'
      + '<div class=\'players\'>' + samples.join('') + '</div>'
      + '<details><summary>揭晓（读音 / tokens / 时长）</summary><table><tr><th>样本</th><th>变体</th>'
      + '<th>tokens</th><th>整句 ms</th><th>便 ms</th><th>宜 ms</th></tr>' + reveal.join('')
      + '</table></details>')
  }
  return '<!doctype html>\n<html lang=\'zh-CN\'><head><meta charset=\'utf-8\'>'
    + '<title>「便宜」语境分化定稿包</title><style>'
    + 'body{font-family:system-ui,sans-serif;background:#f6f3ec;color:#2b2721;padding:24px;max-width:1100px;margin:auto}'
    + 'h1{font-size:22px}h2{font-size:17px;margin-top:34px;border-bottom:1px solid #d8d2c4;padding-bottom:6px}'
    + '.chip{font-size:12px;color:#6b6455}.hint{font-size:12px;color:#6b6455}'
    + '.players{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin:10px 0 6px}'
    + '.sample{background:#fffdf8;border:1px solid #ddd6c8;border-radius:10px;padding:10px 12px}'
    + '.tag{display:block;font-size:13px;font-weight:600;margin-bottom:6px}'
    + '.dur{display:block;font-size:11px;color:#8a8272;margin-top:4px}'
    + 'audio{width:100%;height:34px}table{width:100%;border-collapse:collapse;margin-top:10px;font-size:12px}'
    + 'th,td{border-bottom:1px solid #eee7d8;padding:4px 6px;text-align:left}'
    + 'code{background:#e9e4d8;border-radius:3px;padding:0 4px}summary{cursor:pointer;font-size:13px;color:#7a4a00}'
    + '</style></head><body>\n<h1>「便宜」语境分化定稿包 · 山岚</h1>\n'
    + '<p class=\'chip\'>真实 WASM · 过 worker enhancePcm · ' + rows.length + ' 个样本</p>\n'
    + sections.join('\n') + '\n</body></html>\n'
}

main().catch((error) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : error)
  process.exitCode = 1
})
