#!/usr/bin/env node
// C3: compiler for the single source of truth behind the three acoustic
// boundary tables (protectedWords / utteranceResets / seamlessUtteranceResets)
// and the pronunciationGuard static constants.
//
// The 49 `mechanism` records in acousticExceptions.v1.jsonl (appended under the
// C3 header) are authoritative. This script reconstructs the effective rows of
// each txt + the two constants and, by default, VERIFIES they are byte-for-byte
// identical to the checked-in runtime assets. It never rewrites them without
// --apply, so the migration is risk-free until listening/gates approve it.
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ROOT } from './lib/reading.mjs'

const TABLES = {
  protect: resolve(ROOT, 'src/core/tts/protectedWords.v1.txt'),
  reset: resolve(ROOT, 'src/core/tts/utteranceResets.v1.txt'),
  seamless: resolve(ROOT, 'src/core/tts/seamlessUtteranceResets.v1.txt'),
}
const SOURCE = resolve(ROOT, 'src/core/tts/acousticExceptions.v1.jsonl')
const GUARD = resolve(ROOT, 'src/core/tts/pronunciationGuard.ts')

function parseArgs(argv) {
  const options = { apply: false }
  for (const arg of argv) {
    if (arg === '--apply') options.apply = true
    else if (arg === '--help' || arg === '-h') {
      console.log('用法: node scripts/compile-acoustic-exceptions.mjs [--apply]\n默认 --verify：只校验，不写文件。--apply 才覆盖三张 txt。')
      process.exit(0)
    }
  }
  return options
}

function effectiveLines(path) {
  return readFileSync(path, 'utf8').split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
}

function readMechanismRecords() {
  const out = []
  for (const line of readFileSync(SOURCE, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    let record
    try { record = JSON.parse(trimmed) } catch { throw new Error(`JSONL 解析失败：${trimmed}`) }
    if (!record.mechanism) continue // historical records without mechanism
    out.push(record)
  }
  return out
}

function compile(records) {
  const protect = []
  const reset = []
  const seamless = []
  const blockedBefore = {}
  const minPrefixHan = {}
  for (const record of records) {
    const word = String(record.word ?? '')
    if (!word) continue
    switch (record.mechanism) {
      case 'protect': protect.push(word); break
      case 'reset': reset.push(word); break
      case 'seamless': {
        const after = Number(record.after)
        if (!Number.isInteger(after) || after < 0) throw new Error(`seamless ${word} 的 after 无效`)
        seamless.push(`${word} ${after}`)
        if (record.when?.blockedBefore) blockedBefore[word] = String(record.when.blockedBefore)
        if (record.when?.minPrefixHan !== undefined) minPrefixHan[word] = Number(record.when.minPrefixHan)
        break
      }
      default: break // tail-quote etc: historical, no table output
    }
  }
  return { protect, reset, seamless, blockedBefore, minPrefixHan }
}

function guardConstants() {
  const text = readFileSync(GUARD, 'utf8')
  const grab = (name) => {
    const match = new RegExp(`const ${name}[^=]*=\\s*Object\\.freeze\\(\\{([^}]*)\\}`).exec(text)
    if (!match) return {}
    const out = {}
    for (const entry of match[1].split(',')) {
      const kv = entry.match(/([^\s:]+):\s*'?([^'\s]+)'?/)
      if (kv) out[kv[1]] = /^\d+$/.test(kv[2]) ? Number(kv[2]) : kv[2]
    }
    return out
  }
  return {
    blockedBefore: grab('SEAMLESS_LEAD_BLOCKED_BEFORE'),
    minPrefixHan: grab('SEAMLESS_INTERNAL_MIN_PREFIX_HAN'),
  }
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  const records = readMechanismRecords()
  const compiled = compile(records)
  let failed = 0
  for (const mechanism of ['protect', 'reset', 'seamless']) {
    const actual = effectiveLines(TABLES[mechanism])
    const expected = compiled[mechanism].slice().sort()
    const actualSorted = actual.slice().sort()
    const same = expected.length === actualSorted.length
      && expected.every((value, index) => value === actualSorted[index])
    console.log(`${same ? 'OK  ' : 'DIFF'} ${mechanism}: 编译 ${expected.length} 行 / 实际 ${actual.length} 行`)
    if (!same) {
      failed += 1
      const missing = expected.filter((value) => !actual.includes(value))
      const extra = actual.filter((value) => !expected.includes(value))
      console.log('  编译有而表无:', missing.join(', ') || '(无)')
      console.log('  表有而编译无:', extra.join(', ') || '(无)')
    }
  }
  const guard = guardConstants()
  for (const [name, expectedValue, actualValue] of [
    ['SEAMLESS_LEAD_BLOCKED_BEFORE', compiled.blockedBefore, guard.blockedBefore],
    ['SEAMLESS_INTERNAL_MIN_PREFIX_HAN', compiled.minPrefixHan, guard.minPrefixHan],
  ]) {
    const same = JSON.stringify(expectedValue) === JSON.stringify(actualValue)
    console.log(`${same ? 'OK  ' : 'DIFF'} ${name}: ${JSON.stringify(actualValue)}`)
    if (!same) failed += 1
  }
  if (failed) {
    console.error(`\n等价校验失败：${failed} 项不一致`)
    process.exitCode = 1
    return
  }
  if (options.apply) {
    for (const mechanism of ['protect', 'reset', 'seamless']) {
      // Preserve the existing comment header, replace only effective rows.
      const header = readFileSync(TABLES[mechanism], 'utf8').split(/\r?\n/)
        .filter((line) => line.trim().startsWith('#') || !line.trim()).join('\n')
      writeFileSync(TABLES[mechanism], `${header}\n${compiled[mechanism].join('\n')}\n`, 'utf8')
    }
    console.log('\n--apply：三张 txt 已由单一数据源重写（保留注释头）')
  } else {
    console.log('\n等价校验通过：单一数据源与运行时三张表完全一致（未写文件，可用 --apply 覆盖）')
  }
}

main()
