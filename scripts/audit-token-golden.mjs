#!/usr/bin/env node
// Long-context token gold set for the 山岚 Matcha G2P front end.
// Evaluates the worker-equivalent token stream (scripts/lib/workerG2p.mjs),
// validates every phone against tokens.txt AND the trained-neutral whitelist,
// and checks family invariants so editing one word cannot silently break
// another correct reading in the same polyphone family.
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ROOT, loadMatchaAssets } from './lib/reading.mjs'
import { buildTokenStream } from './lib/naturalness.mjs'

const DEFAULT_GOLDEN = resolve(
  ROOT, 'tests', 'fixtures', 'pronunciation-token-golden.jsonl',
)
const PHONE = /^[a-z]+[1-4]?$/

function locateOccurrence(chars, char, occurrence) {
  let seen = 0
  for (let index = 0; index < chars.length; index += 1) {
    if (chars[index] !== char) continue
    seen += 1
    if (seen === occurrence) return index
  }
  return -1
}

export async function runTokenGoldenAudit({
  goldenPath = DEFAULT_GOLDEN,
  verbose = false,
} = {}) {
  const assets = await loadMatchaAssets()
  const source = await readFile(goldenPath, 'utf8')
  const errors = []
  const mismatches = []
  const seenIds = new Set()
  const families = new Map()
  const familyWords = new Map()
  let caseCount = 0
  let pointCount = 0
  const streamCache = new Map()

  for (const [index, line] of source.split(/\r?\n/).entries()) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const where = `第 ${index + 1} 行`
    let record
    try {
      record = JSON.parse(trimmed)
    } catch {
      errors.push(`${where}：不是合法 JSON`)
      continue
    }
    if (typeof record.id !== 'string' || !record.id) {
      errors.push(`${where}：缺少 id`)
      continue
    }
    if (seenIds.has(record.id)) {
      errors.push(`${record.id}：id 重复`)
      continue
    }
    seenIds.add(record.id)
    if (typeof record.text !== 'string' || !record.text.trim()) {
      errors.push(`${record.id}：缺少 text`)
      continue
    }
    if (!Array.isArray(record.readings) || !record.readings.length) {
      errors.push(`${record.id}：readings 为空`)
      continue
    }
    const family = typeof record.family === 'string' && record.family
      ? record.family
      : 'other'
    families.set(family, (families.get(family) ?? 0) + 1)
    if (record.word) {
      const key = `${family}|${record.word}`
      const signature = JSON.stringify(record.readings)
      if (!familyWords.has(key)) familyWords.set(key, signature)
      else if (familyWords.get(key) !== signature) {
        errors.push(`${record.id}：词族 ${family}/${record.word} 期望读音冲突`)
      }
    }
    caseCount += 1

    let stream
    try {
      if (!streamCache.has(record.text)) {
        streamCache.set(record.text, buildTokenStream(
          record.text, assets.effective, assets.tokens,
          { allowNativeManagedText: true },
        ))
      }
      stream = streamCache.get(record.text)
    } catch (error) {
      errors.push(`${record.id}：token 流失败（${error.message}）`)
      continue
    }
    const chars = Array.from(record.text)

    for (const reading of record.readings) {
      if (!Array.isArray(reading) || reading.length !== 3) {
        errors.push(`${record.id}：readings 需要 [字, 序号, 音素]`)
        continue
      }
      const [char, occurrence, phone] = reading
      if (typeof char !== 'string' || !/^\p{Script=Han}$/u.test(char)) {
        errors.push(`${record.id}：${JSON.stringify(char)} 不是单个汉字`)
        continue
      }
      if (!Number.isInteger(occurrence) || occurrence < 1) {
        errors.push(`${record.id}：${char} 的序号需要正整数`)
        continue
      }
      if (typeof phone !== 'string' || !PHONE.test(phone)) {
        errors.push(`${record.id}：${JSON.stringify(phone)} 不是合法音素`)
        continue
      }
      if (!assets.tokens.has(phone)) {
        errors.push(`${record.id}：音素 ${phone} 不在 tokens.txt 中`)
        continue
      }
      // Trained-neutral red line: an untoned phone must be in the whitelist.
      if (/^[a-z]+$/.test(phone) && !assets.neutrals.has(phone)) {
        errors.push(`${record.id}：未训练轻声 ${phone} 不在 trainedNeutrals.v1.txt 中`)
        continue
      }
      pointCount += 1

      const target = locateOccurrence(chars, char, occurrence)
      if (target < 0) {
        errors.push(`${record.id}：“${char}”第 ${occurrence} 次未出现在文本中`)
        continue
      }
      const range = stream.ranges.find((item) => target >= item.charOffset && target < item.endCharOffset)
      if (!range) {
        errors.push(`${record.id}：无法定位 ${char} 的 token 区间`)
        continue
      }
      // U+2062/U+2063 are transparent to lookup, so use the explicit logical
      // char-offset map. ID-7 quote is a boundary, not a reading.
      const readingPhones = (range.phones ?? [])
        .filter((phone) => phone !== '"')
      const phoneIndex = (range.charOffsets ?? [range.charOffset]).indexOf(target)
      const actual = phoneIndex >= 0 ? readingPhones[phoneIndex] ?? null : null
      if (actual === phone) {
        if (verbose) console.log(`  ✓ ${record.id} ${char}=${phone}（${range.word}）`)
        continue
      }
      mismatches.push({
        id: record.id, family, char, occurrence,
        expected: phone, actual, word: range.word, text: record.text,
      })
    }
  }

  return { errors, mismatches, caseCount, pointCount, families: families.size }
}

function isDirectRun() {
  const entry = process.argv[1]
  return Boolean(entry) && import.meta.url === pathToFileURL(resolve(entry)).href
}

if (isDirectRun()) {
  const verbose = process.argv.includes('--verbose')
  const goldenArg = process.argv.find((arg) => arg.startsWith('--golden='))
  const goldenPath = goldenArg
    ? resolve(ROOT, goldenArg.slice('--golden='.length))
    : DEFAULT_GOLDEN
  const result = await runTokenGoldenAudit({ goldenPath, verbose })
  console.log('山岚长上下文 Token 黄金门禁')
  console.log(`  用例 ${result.caseCount} 条 / 读音点 ${result.pointCount} 个 / 字族 ${result.families} 个`)
  console.log(`  格式与白名单问题：${result.errors.length} 处`)
  for (const error of result.errors.slice(0, 20)) console.log(`    - ${error}`)
  console.log(`  读音不一致：${result.mismatches.length} 处`)
  for (const item of result.mismatches.slice(0, 30)) {
    console.log(`    ✗ ${item.id} 「${item.text}」 ${item.char}(${item.occurrence}) 期望=${item.expected} 实际=${item.actual}（词=${item.word}）`)
  }
  if (result.errors.length || result.mismatches.length) process.exitCode = 1
}
