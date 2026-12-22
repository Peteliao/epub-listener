#!/usr/bin/env node
// 两项只读审计（2026-12-21 第十三轮后续）：
//   A. 多音字上下文窗口截断 —— worker 的 contextWindow 只有左右各 4 字，
//      U+200B / U+2060 / U+2061 是硬边界会把窗口切断；保护词在运行时会在词前插
//      U+200B，于是紧挨保护词的多音字失去上下文，只能回落到单字基础读音。
//   B. OOV_PUNCTUATION 静默丢弃盘点 —— worker 把 P/S/Z/C 类字符无声丢掉。
// 语料：scripts/data/bytedance-zh-wiki（2000 条多音字语境 + 600 条韵律边界句）。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ROOT, loadMatchaAssets } from './lib/reading.mjs'
import { contextWindow, CONTEXT_POLYPHONES } from './lib/workerG2p.mjs'
import {
  applySeamlessUtteranceResets,
  applyUtteranceResets,
  loadWordLists,
  overlayProtectedWords,
  protectPronunciations,
} from './lib/wordFamily.mjs'

const OUT = resolve(ROOT, 'scripts/out/audit-ts-boundaries')
const CTX = 'scripts/data/bytedance-zh-wiki/g2pContext.v1.jsonl'
const PROSODY = 'scripts/data/bytedance-zh-wiki/prosodyBoundary.v1.jsonl'

// worker:95 / worker:87 —— 标点是否发 token 的两份镜像。
const MATCHA_PUNCTUATION = {
  '，': ',', ',': ',', '、': ',', '：': ',', ':': ',',
  '。': '.', '.': '.', '．': '.', '！': '!', '!': '!', '？': '?', '?': '?',
  '…': '...',
}
const OOV_PUNCTUATION = /[\p{P}\p{S}\p{Z}\p{C}]/u

function readJsonl(path) {
  return readFileSync(path, 'utf8').split(/\r?\n/)
    .filter((line) => line.trim() && !line.startsWith('#'))
    .map((line) => JSON.parse(line))
}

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

function countBy(values) {
  const out = new Map()
  for (const value of values) out.set(value, (out.get(value) ?? 0) + 1)
  return [...out.entries()].sort((a, b) => b[1] - a[1]).map(([key, count]) => ({ key, count }))
}

async function main() {
  mkdirSync(OUT, { recursive: true })
  const assets = await loadMatchaAssets()
  const lists = loadWordLists()
  const protectedWords = overlayProtectedWords(assets.overlay.entries, lists.protectedWords)
  const contexts = readJsonl(resolve(ROOT, CTX))
  const prosody = readJsonl(resolve(ROOT, PROSODY))

  const windowRows = []
  for (const record of contexts) {
    const char = record.char
    if (!CONTEXT_POLYPHONES.has(char)) continue
    const prepared = prepareRuntimeText(record.text, protectedWords, lists)
    const chars = Array.from(prepared)
    const at = chars.indexOf(char)
    if (at < 0) continue
    const window = contextWindow(chars, at)
    const leftAll = chars.slice(Math.max(0, at - 4), at).join('')
    const rightAll = chars.slice(at + 1, at + 5).join('')
    const cut = window.text.length < (leftAll + char + rightAll).length
    const base = assets.effective.get(char) ?? ''
    const baseTone = String(base).split(/\s+/).filter(Boolean).pop() ?? ''
    windowRows.push({
      char, reading: record.reading, baseReading: baseTone, cut,
      windowText: window.text,
      leftKept: window.target,
      rightKept: window.text.length - window.target - 1,
      differs: baseTone !== record.reading,
      sentence: record.text,
    })
  }
  const cutRows = windowRows.filter((row) => row.cut)
  const lostRows = cutRows.filter((row) => row.differs)

  const sentences = [
    ...contexts.map((record) => record.text),
    ...prosody.map((record) => (record.left ?? '') + (record.right ?? '')),
  ]
  const punct = new Map()
  let droppedTotal = 0
  let sentenceHits = 0
  for (const sentence of sentences) {
    let hit = false
    for (const char of sentence) {
      if (MATCHA_PUNCTUATION[char]) continue
      if (!OOV_PUNCTUATION.test(char)) continue
      hit = true
      droppedTotal += 1
      const entry = punct.get(char) ?? {
        char, count: 0,
        code: 'U+' + char.codePointAt(0).toString(16).toUpperCase().padStart(4, '0'),
      }
      entry.count += 1
      punct.set(char, entry)
    }
    if (hit) sentenceHits += 1
  }
  const punctRows = [...punct.values()].sort((a, b) => b.count - a.count)

  const report = {
    generatedAt: new Date().toISOString(),
    corpus: { contextRecords: contexts.length, prosodyRecords: prosody.length },
    window: {
      total: windowRows.length,
      cut: cutRows.length,
      cutAndDiffers: lostRows.length,
      byChar: countBy(windowRows.map((row) => row.char)),
      cutByChar: countBy(cutRows.map((row) => row.char)),
      lostByChar: countBy(lostRows.map((row) => row.char)),
      samples: lostRows.slice(0, 12),
    },
    punctuation: {
      sentences: sentences.length,
      sentencesWithDropped: sentenceHits,
      droppedTotal,
      rows: punctRows,
    },
  }
  writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 2), 'utf8')
  writeFileSync(join(OUT, 'context-window.md'), renderWindow(report), 'utf8')
  writeFileSync(join(OUT, 'oov-punctuation.md'), renderPunct(report), 'utf8')
  console.log('上下文窗口：' + report.window.total + ' 处多音字，窗口被切断 ' + report.window.cut
    + ' 处，其中 ' + report.window.cutAndDiffers + ' 处按语料本该读成别的音')
  console.log('静默丢弃：' + report.punctuation.droppedTotal + ' 处 / '
    + report.punctuation.sentencesWithDropped + ' 句，共 ' + report.punctuation.rows.length + ' 种字符')
  console.log('报告：' + OUT)
}

function renderWindow(report) {
  const lines = []
  lines.push('# 多音字上下文窗口截断审计', '')
  lines.push('- 语料：bytedance-zh-wiki ' + report.corpus.contextRecords + ' 条多音字语境句。')
  lines.push('- worker 的上下文窗口：左右各 4 字；U+200B / U+2060 / U+2061 是硬边界（切断窗口），U+2062 / U+2063 是软边界（透明）。')
  lines.push('- 保护词在运行时会在词前插 U+200B，因此紧挨保护词的多音字会丢上下文。', '')
  lines.push('## 结论', '')
  lines.push('- 参与消歧的多音字出现：' + report.window.total + ' 处（CONTEXT_POLYPHONES 21 字）。')
  lines.push('- 其中上下文窗口被硬边界切断：' + report.window.cut + ' 处。')
  lines.push('- 切断且按语料标注本该读成与基础读音不同的音：' + report.window.cutAndDiffers + ' 处。', '')
  lines.push('| 字 | 出现次数 | 窗口被切断 | 切断且读音会变 |', '| --- | ---: | ---: | ---: |')
  for (const row of report.window.byChar) {
    const cut = report.window.cutByChar.find((item) => item.key === row.key)
    const lost = report.window.lostByChar.find((item) => item.key === row.key)
    lines.push('| ' + row.key + ' | ' + row.count + ' | ' + (cut ? cut.count : 0) + ' | ' + (lost ? lost.count : 0) + ' |')
  }
  lines.push('', '## 受损样例', '', '| 字 | 语料读音 | 基础读音 | 剩余窗口 | 句子 |', '| --- | --- | --- | --- | --- |')
  for (const row of report.window.samples) {
    lines.push('| ' + row.char + ' | ' + row.reading + ' | ' + row.baseReading + ' | 左 ' + row.leftKept + ' / 右 ' + row.rightKept + ' | ' + row.sentence + ' |')
  }
  return lines.join('\n') + '\n'
}

function renderPunct(report) {
  const lines = []
  lines.push('# OOV_PUNCTUATION 静默丢弃盘点', '')
  lines.push('- worker:1233 的 OOV_PUNCTUATION 正则命中即 continue：无 token、无报错、无 toast。')
  lines.push('- MATCHA_PUNCTUATION 表覆盖的标点会正常发 token，不在本表内。')
  lines.push('- 语料：bytedance-zh-wiki ' + report.punctuation.sentences + ' 句。', '')
  lines.push('## 结论', '')
  lines.push('- 被静默丢弃：' + report.punctuation.droppedTotal + ' 处，涉及 ' + report.punctuation.rows.length + ' 种字符。')
  lines.push('- 含丢弃字符的句子：' + report.punctuation.sentencesWithDropped + ' 句。', '')
  lines.push('| 字符 | 码位 | 次数 | 建议 |', '| --- | --- | ---: | --- |')
  for (const row of report.punctuation.rows) {
    lines.push('| ' + row.char + ' | ' + row.code + ' | ' + row.count + ' | ' + suggest(row.char) + ' |')
  }
  return lines.join('\n') + '\n'
}

function suggest(char) {
  if (char === '；' || char === ';') return '应映射成逗号停顿（当前直接消失）'
  if (char === '—' || char === '–') return '破折号：应映射成停顿或归一化'
  if (char === '⋯') return '省略号：表里只认单字符 …'
  if (char === '·' || char === '•') return '间隔号：多音词/人名分隔，建议归一化'
  if (char === '“' || char === '”' || char === '‘' || char === '’') return '引号：装饰性，丢弃可接受'
  if (char === '《' || char === '》') return '书名号：装饰性，丢弃可接受'
  if (char === '（' || char === '）') return '括号：装饰性，丢弃可接受'
  if (char === ' ' || char === '　' || char === ' ') return '空白：应归一化，避免吞掉分隔'
  return '需人工判断'
}

main().catch((error) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : error)
  process.exitCode = 1
})
