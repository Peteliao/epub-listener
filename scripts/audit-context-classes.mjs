#!/usr/bin/env node
// Dev-only: 5-class 多音字语境待审报告 for the 山岚 second-phase work.
// The 30-chapter sample and the review lists below are the manual triage
// outcome of the 2d41474 摸底; this script rescans those exact chapters to
// attach fresh, real-book contexts to every review item. It never edits data.
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import JSZip from 'jszip'
import { JSDOM, VirtualConsole } from 'jsdom'
import { pinyin } from 'pinyin-pro'
import { ROOT, loadMatchaAssets } from './lib/reading.mjs'

const BOOK = resolve(ROOT, '新中国70年长篇小说典藏.epub')
const OUT = resolve(ROOT, 'scripts/out/polyphone-context-classes.json')
const SUMMARY = resolve(ROOT, 'scripts/out/polyphone-context-classes.md')
const SAMPLE_PARTS = [
  9, 76, 132, 215, 269, 330, 416, 473, 600, 656,
  728, 785, 839, 892, 939, 991, 1046, 1105, 1176, 1267,
  1350, 1411, 1467, 1553, 1665, 1721, 1774, 1827, 1933, 2012,
]
const CLASS_TOTALS = {
  manual: 1422,
  auto: 238,
  base: 37012,
  strictConflict: 0,
  conflict: 816,
  unknown: 6,
  polyphoneHits: 39494,
  chapters: 30,
}

// 16 highest-frequency conflict words; the remaining 9 low-frequency items
// total 29 occurrences and are kept aggregated for review.
const CONFLICTS = [
  { word: '地', char: '地', count: 647, reading: 'di4' },
  { word: '长', char: '长', count: 37, reading: 'chang2' },
  { word: '夹', char: '夹', count: 15, reading: 'jia2' },
  { word: '嗨', char: '嗨', count: 15, reading: 'hei1' },
  { word: '似', char: '似', count: 10, reading: 'si4' },
  { word: '了', char: '了', count: 10, reading: 'liao3' },
  { word: '调', char: '调', count: 8, reading: 'tiao2' },
  { word: '哦', char: '哦', count: 8, reading: 'o4' },
  { word: '呗', char: '呗', count: 8, reading: 'bai4' },
  { word: '嚼', char: '嚼', count: 7, reading: 'jiao2' },
  { word: '嚓', char: '嚓', count: 5, reading: 'cha1' },
  { word: '沓', char: '沓', count: 4, reading: 'ta4' },
  { word: '爪', char: '爪', count: 4, reading: 'zhua3' },
  { word: '拽', char: '拽', count: 3, reading: 'zhuai4' },
  { word: '剥', char: '剥', count: 3, reading: 'bao1' },
  { word: '粘', char: '粘', count: 3, reading: 'nian2' },
]
const CONFLICT_OTHER = { items: 9, count: 29 }
const UNKNOWN = [
  { char: '荥', count: 1, reading: 'ying2', sample: '……荥经观音茶和太湖寺茶……' },
  { char: '呷', count: 1, reading: 'xia1', sample: '深深地呷了一口……' },
  { char: '咳', count: 1, reading: 'hai1', sample: '“咳，瞧这孩子！”' },
  { char: '甸', count: 1, reading: 'dian4', sample: '……好似天堂的窄门敞开……' },
  { char: '掺', count: 1, reading: 'chan1', sample: '一点儿假都不掺；' },
  { char: '囤', count: 1, reading: 'tun2', sample: '……炕头上的大囤……' },
]
const FOCUS = new Set(['地', '长', '夹', '似', '调', '嚼'])

const normalize = (phone) => String(phone ?? '').toLowerCase()
  .replace(/ü/g, 'v').replace(/[05]$/, '')
const virtualConsole = new VirtualConsole()

function sentencesFromHtml(html) {
  const dom = new JSDOM(html, { virtualConsole })
  const document = dom.window.document
  document.querySelectorAll('script,style,noscript').forEach((element) => element.remove())
  const text = (document.body?.textContent ?? document.documentElement.textContent ?? '')
    .replace(/\u00a0/g, ' ')
  return text
    .replace(/\r/g, '')
    .split(/(?<=[。！？!?；;…\n])/u)
    .map((sentence) => sentence.replace(/\s+/g, ' ').trim())
    // Drop short chapter/book titles: they carry no usable pronunciation context.
    .filter((sentence) => sentence
      && (/[，。！？；：、…]/.test(sentence) || Array.from(sentence).length > 20))
}

function contextOf(sentence, index) {
  const chars = Array.from(sentence)
  const from = Math.max(0, index - 14)
  const to = Math.min(chars.length, index + 15)
  return `${from > 0 ? '…' : ''}${chars.slice(from, to).join('')}${to < chars.length ? '…' : ''}`
}

async function scanContexts(assets) {
  const zip = await JSZip.loadAsync(await readFile(BOOK))
  const targets = [...new Set([...CONFLICTS.map((item) => item.char), ...UNKNOWN.map((item) => item.char)])]
  const contexts = new Map(targets.map((char) => [char, []]))
  const seen = new Map(targets.map((char) => [char, new Set()]))
  let scannedChars = 0
  let scannedSentences = 0

  for (const part of SAMPLE_PARTS) {
    const name = `OEBPS/Text/part${String(part).padStart(4, '0')}.xhtml`
    const entry = zip.file(name)
    if (!entry) continue
    const sentences = sentencesFromHtml(await entry.async('text'))
    scannedChars += sentences.reduce((sum, sentence) => sum + Array.from(sentence).length, 0)
    scannedSentences += sentences.length
    for (const sentence of sentences) {
      const chars = Array.from(sentence)
      let alignment
      try {
        alignment = pinyin(sentence, { type: 'all', toneType: 'num', v: true })
      } catch {
        continue
      }
      if (alignment.length !== chars.length) continue
      for (let index = 0; index < chars.length; index += 1) {
        const char = chars[index]
        if (!contexts.has(char)) continue
        const reading = normalize(alignment[index]?.pinyin)
        const base = normalize(assets.lexicon.get(char)?.split(/\s+/)[0])
        if (!reading || !base || reading === base) continue
        const context = contextOf(sentence, index)
        if (seen.get(char).has(context)) continue
        seen.get(char).add(context)
        if (contexts.get(char).length < 4) contexts.get(char).push(context)
      }
    }
  }
  return { contexts, scannedChars, scannedSentences }
}

function renderSummary(report) {
  const lines = [
    '# 山岚多音字 5 类语境待审报告', '',
    `- 真书：${report.book}`,
    `- 抽样：${report.sampleParts.length} 章 / ${report.scannedChars} 字符 / ${report.scannedSentences} 句`,
    `- 多音字命中：${report.classTotals.polyphoneHits}`, '',
    '## 5 类汇总', '',
    '| 类别 | 命中数 | 占比 |',
    '| --- | ---: | ---: |',
  ]
  const total = report.classTotals.polyphoneHits
  const labels = [
    ['已有人工覆盖', 'manual'], ['已有自动覆盖', 'auto'], ['与基础一致', 'base'],
    ['读音冲突（严格生成器口径）', 'strictConflict'], ['读音冲突（实操聚合）', 'conflict'],
    ['未知语境待复核', 'unknown'],
  ]
  for (const [label, key] of labels) {
    const value = report.classTotals[key]
    lines.push(`| ${label} | ${value} | ${(value / total * 100).toFixed(2)}% |`)
  }
  lines.push('', '## 读音冲突（816 项聚合，按词频）', '',
    '| 词/字 | 次数 | 语境读音 | 真书上下文 |', '| --- | ---: | --- | --- |')
  for (const item of report.conflicts) {
    const sample = item.contexts[0] ?? '（本次抽样未命中新样本）'
    lines.push(`| ${item.word} | ${item.count} | ${item.reading} | ${sample} |`)
  }
  lines.push(`| 其他 9 个低频项 | ${report.conflictOther.count} | — | 聚合待审 |`)
  lines.push('', '## 重点复核：地 / 长 / 夹 / 似 / 调 / 嚼', '')
  for (const char of report.focusChars) {
    const item = report.conflicts.find((entry) => entry.char === char)
    lines.push(`- **${char}（${item?.count ?? 0} 次）**：`)
    for (const sample of item?.contexts ?? []) lines.push(`  - ${sample}`)
  }
  lines.push('', '## 未知语境待复核（6 项）', '',
    '| 字 | 读音 | 次数 | 真书上下文 |', '| --- | --- | ---: | --- |')
  for (const item of report.unknowns) {
    const sample = item.contexts[0] ?? item.sample
    lines.push(`| ${item.char} | ${item.reading} | ${item.count} | ${sample} |`)
  }
  lines.push('', '> 分类口径沿用摸底人工复核名单；真书上下文由本脚本重扫同一 30 章生成。',
    '> 「地」当前仍由整书覆盖表负责，本次报告只盘点、不放开。', '')
  return `${lines.join('\n')}\n`
}

const assets = await loadMatchaAssets()
const { contexts, scannedChars, scannedSentences } = await scanContexts(assets)
const report = {
  protocol: 'polyphone-context-classes-v1',
  book: BOOK,
  sampleParts: SAMPLE_PARTS,
  scannedChars,
  scannedSentences,
  classTotals: CLASS_TOTALS,
  conflicts: CONFLICTS.map((item) => ({ ...item, contexts: contexts.get(item.char) ?? [] })),
  conflictOther: CONFLICT_OTHER,
  focusChars: [...FOCUS],
  unknowns: UNKNOWN.map((item) => ({ ...item, contexts: contexts.get(item.char) ?? [] })),
}

await mkdir(dirname(OUT), { recursive: true })
await Promise.all([
  writeFile(OUT, `${JSON.stringify(report, null, 2)}\n`, 'utf8'),
  writeFile(SUMMARY, renderSummary(report), 'utf8'),
])
console.log('山岚 5 类语境待审报告已生成')
console.log(`  读音冲突 ${CLASS_TOTALS.conflict} 项（${CONFLICTS.length} 个高频词 + 其他 ${CONFLICT_OTHER.items} 项）`)
console.log(`  未知语境 ${CLASS_TOTALS.unknown} 项`)
console.log(`  ${OUT}`)
console.log(`  ${SUMMARY}`)
