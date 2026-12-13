#!/usr/bin/env node
// Dev-only / CI gate (A1): health-check the EFFECTIVE lexicon, i.e. the base
// Matcha dictionary merged with every static overlay the app ships. Two hard
// failures make a book unreadable offline and must never reach production:
//   FAIL  any phone in a reading is absent from tokens.txt (e.g. the four
//         `shei2` base rows that made 「谁的 / 谁都」 abort the whole session)
//   FAIL  a GB2312 level-1/2 character has no single-character row
// Two advisory classes are reported for the B3 lexicon-revision work:
//   WARN  a multi-character entry contains a toneless phone the Baker model
//         was never trained on
//   WARN  a word has duplicate base rows with different readings (last wins)
//
// Graceful degradation at runtime (A2) is a separate concern; this gate keeps
// bad rows out of the shipped data in the first place.
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import {
  ROOT,
  TRAINED_NEUTRAL_PHONES,
  loadMatchaAssets,
  phoneticPhones,
} from './lib/reading.mjs'

const OUT = resolve(ROOT, 'scripts/out/lexicon-health-report.json')
const SUMMARY = resolve(ROOT, 'scripts/out/lexicon-health-report.md')
const PHRASE = resolve(ROOT, 'src/core/tts/phraseReadings.v1.txt')

function parseArgs(argv) {
  const options = { out: OUT, summary: SUMMARY, top: Infinity, verify: false, strict: false }
  for (const arg of argv) {
    if (arg === '--verify') options.verify = true
    else if (arg === '--strict') options.strict = true
    else if (arg.startsWith('--out=')) options.out = resolve(ROOT, arg.slice(6))
    else if (arg.startsWith('--summary=')) options.summary = resolve(ROOT, arg.slice(10))
    else if (arg.startsWith('--top=')) {
      const value = Number(arg.slice(6))
      if (!Number.isInteger(value) || value < 1) throw new Error('--top 必须是正整数')
      options.top = value
    } else if (arg === '--help' || arg === '-h') options.help = true
    else if (arg.startsWith('--')) throw new Error(`未知选项：${arg}`)
  }
  return options
}

function printHelp() {
  console.log(`用法: node scripts/audit-lexicon-health.mjs [选项]

对「基础词典 + 全部静态覆盖层」合并后的有效词典做体检。
FAIL（非零退出）：无效音素、GB2312 缺单字行。
WARN（仅报告）：多字条未训练轻声、同词重复且读音不同。

  --out=<file>        JSON 报告（默认 scripts/out/lexicon-health-report.json）
  --summary=<file>    Markdown 摘要
  --top=N             控制台每类只显示前 N 行
  --verify            重复计算并校验确定性
  --strict            WARN 也计入失败（供 B3 收紧门禁用）`)
}

// GB2312 level 1 (rows 16-55) + level 2 (rows 56-87), 94 cells per row.
// TextDecoder is available under Node's full ICU (project runs on Node 22).
function gb2312Chars() {
  let decoder
  try {
    decoder = new TextDecoder('gb2312')
  } catch {
    throw new Error('当前 Node 不支持 gb2312 解码：请用带 full-icu 的 Node 运行')
  }
  const chars = []
  const seen = new Set()
  for (let row = 16; row <= 87; row += 1) {
    for (let cell = 1; cell <= 94; cell += 1) {
      const decoded = decoder.decode(Uint8Array.from([row + 0xa0, cell + 0xa0]))
      if (!/^\p{Script=Han}$/u.test(decoded) || seen.has(decoded)) continue
      seen.add(decoded)
      chars.push(decoded)
    }
  }
  if (chars.length !== 6763) {
    throw new Error(`GB2312 期望 6763 字，实际解出 ${chars.length} 字`)
  }
  return chars
}

function splitPhone(phone) {
  const lower = String(phone).toLowerCase().replace(/ü/g, 'v')
  const match = /^([a-z]+)([0-5])?$/.exec(lower)
  if (!match) return { base: lower, tone: null }
  const value = match[2] === undefined ? null : Number(match[2])
  return { base: match[1], tone: value === 0 || value === 5 ? null : value }
}

// Parse a text layer into an insertion-ordered list of { word, reading, line }.
function parseLayer(text, source) {
  const rows = []
  for (const [index, line] of String(text).split(/\r?\n/).entries()) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const [word, ...phones] = trimmed.split(/\s+/)
    if (!word || phones.length === 0) continue
    rows.push({ word, reading: phones.join(' '), line: index + 1, source })
  }
  return rows
}

async function loadLayers() {
  const assets = await loadMatchaAssets()
  const phraseText = await readFile(PHRASE, 'utf8')
  const layers = [
    { name: 'lexicon.v3.txt', rows: parseLayer(assets.lexiconText, 'base') },
    { name: 'phraseReadings.v1.txt', rows: parseLayer(phraseText, 'phrase') },
    { name: 'polyphones.v1.txt', rows: parseLayer(assets.overlayText, 'polyphone') },
  ]
  return { assets, layers }
}

function buildReport(layers, assets) {
  // Effective map mirrors Matcha's last-line-wins behaviour; keep provenance
  // so a failure can name the exact line that produced the bad reading.
  const effective = new Map()
  for (const layer of layers) {
    for (const row of layer.rows) {
      effective.set(row.word, { ...row, layer: layer.name })
    }
  }

  const invalidPhones = []
  for (const row of effective.values()) {
    for (const phone of phoneticPhones(row.reading)) {
      if (!assets.tokens.has(phone)) {
        invalidPhones.push({ word: row.word, phone, layer: row.layer, line: row.line })
      }
    }
  }

  const hanChars = gb2312Chars()
  const missingSingleRows = hanChars.filter((char) => !effective.has(char))

  const untrainedNeutralWords = []
  for (const row of effective.values()) {
    if (Array.from(row.word).length < 2) continue
    let hit = null
    for (const phone of phoneticPhones(row.reading)) {
      const parsed = splitPhone(phone)
      if (parsed.tone === null && !TRAINED_NEUTRAL_PHONES.has(parsed.base)) {
        hit = parsed.base
        break
      }
    }
    if (hit) {
      untrainedNeutralWords.push({ word: row.word, reading: row.reading, phone: hit, layer: row.layer, line: row.line })
    }
  }

  // Duplicate readings are a base-dictionary data-quality signal. Report only
  // words whose first and last rows disagree; overlay rows intentionally win.
  const baseSeen = new Map()
  const duplicateReadings = []
  for (const row of layers[0].rows) {
    if (!baseSeen.has(row.word)) {
      baseSeen.set(row.word, row)
      continue
    }
    const first = baseSeen.get(row.word)
    if (first.reading !== row.reading) {
      duplicateReadings.push({ word: row.word, first: first.reading, last: row.reading, firstLine: first.line, lastLine: row.line })
    }
  }

  const canonical = JSON.stringify({
    invalidPhones,
    missingSingleRows,
    untrainedNeutralWords,
    duplicateReadings,
  })
  return {
    schemaVersion: 1,
    source: {
      lexicon: layers[0].name,
      overlays: layers.slice(1).map((layer) => layer.name),
      tokens: 'tokens.txt',
      trainedNeutrals: 'trainedNeutrals.v1.txt',
      effectiveEntries: effective.size,
      gb2312Chars: hanChars.length,
    },
    invalidPhones,
    missingSingleRows,
    untrainedNeutralWords,
    duplicateReadings,
    totals: {
      invalidPhones: invalidPhones.length,
      missingSingleRows: missingSingleRows.length,
      untrainedNeutralWords: untrainedNeutralWords.length,
      duplicateReadings: duplicateReadings.length,
    },
    sha256: createHash('sha256').update(canonical).digest('hex'),
  }
}

function assertDeterministic(report, again) {
  const failures = []
  if (report.sha256 !== again.sha256) failures.push('重复计算哈希不一致')
  if (JSON.stringify(report.invalidPhones) !== JSON.stringify(again.invalidPhones)) failures.push('无效音素结果不一致')
  if (JSON.stringify(report.missingSingleRows) !== JSON.stringify(again.missingSingleRows)) failures.push('GB2312 缺字结果不一致')
  if (failures.length) throw new Error(failures.join('；'))
}

function renderSummary(report) {
  const lines = [
    '# 基础词典体检（audit:lexicon-health）',
    '',
    `- 有效词条：${report.source.effectiveEntries}（基础词典 + ${report.source.overlays.join(' + ')}）`,
    `- GB2312 一/二级字：${report.source.gb2312Chars}`,
    '',
    '## FAIL — 会让离线朗读整体退出',
    `- 无效音素（不在 tokens.txt）：${report.totals.invalidPhones}`,
    `- GB2312 缺单字行：${report.totals.missingSingleRows}`,
    '',
    '## WARN — 交给 B3 词典修订',
    `- 多字条含未训练轻声：${report.totals.untrainedNeutralWords}`,
    `- 同词重复且读音不同：${report.totals.duplicateReadings}`,
    '',
    `确定性 sha256：\`${report.sha256}\``,
    '',
  ]
  if (report.invalidPhones.length) {
    lines.push('### 无效音素明细', '', '| 词 | 音素 | 来源 | 行 |', '| --- | --- | --- | --- |')
    for (const row of report.invalidPhones) lines.push(`| ${row.word} | ${row.phone} | ${row.layer} | ${row.line} |`)
    lines.push('')
  }
  if (report.missingSingleRows.length) {
    lines.push(`### 缺单字行：${report.missingSingleRows.join(' ')}`, '')
  }
  if (report.untrainedNeutralWords.length) {
    lines.push('### 未训练轻声明细', '', '| 词 | 读音 | 音素 | 来源 | 行 |', '| --- | --- | --- | --- | --- |')
    for (const row of report.untrainedNeutralWords) lines.push(`| ${row.word} | ${row.reading} | ${row.phone} | ${row.layer} | ${row.line} |`)
    lines.push('')
  }
  return `${lines.join('\n')}\n`
}

function show(label, rows, top, render) {
  console.log(`${label}：${rows.length}${rows.length > top ? `（显示前 ${top}）` : ''}`)
  for (const row of rows.slice(0, top)) console.log(`  ${render(row)}`)
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    printHelp()
    return
  }
  const { layers, assets } = await loadLayers()
  const report = buildReport(layers, assets)
  if (options.verify) {
    const again = buildReport(layers, assets)
    assertDeterministic(report, again)
    console.log(`确定性验收通过：sha256 ${report.sha256.slice(0, 12)}`)
  }

  await mkdir(dirname(options.out), { recursive: true })
  await mkdir(dirname(options.summary), { recursive: true })
  await writeFile(options.out, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  await writeFile(options.summary, renderSummary(report), 'utf8')

  console.log(`有效词典 ${report.source.effectiveEntries} 条 · GB2312 ${report.source.gb2312Chars} 字`)
  show('FAIL 无效音素', report.invalidPhones, options.top, (r) => `${r.word}: ${r.phone} (${r.layer}:${r.line})`)
  show('FAIL GB2312 缺单字行', report.missingSingleRows, options.top, (r) => r)
  show('WARN 多字条未训练轻声', report.untrainedNeutralWords, options.top, (r) => `${r.word}: ${r.reading} (${r.phone})`)
  show('WARN 同词重复读音不同', report.duplicateReadings, options.top, (r) => `${r.word}: ${r.first} → ${r.last}`)
  console.log(`JSON ${options.out}`)
  console.log(`摘要 ${options.summary}`)

  const hardFail = report.totals.invalidPhones + report.totals.missingSingleRows
  const softFail = report.totals.untrainedNeutralWords + report.totals.duplicateReadings
  if (hardFail > 0 || (options.strict && softFail > 0)) process.exitCode = 1
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
})
