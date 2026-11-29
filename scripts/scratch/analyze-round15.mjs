import { readFile, readdir, writeFile } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import { pinyin } from 'pinyin-pro'
import { loadMatchaAssets, phoneticPhones, tokenizeSpans } from '../lib/reading.mjs'
import { loadCorpus, splitSentences, makeContext } from '../lib/corpus.mjs'
import { loadFrontendSpeech, prepareFrontendSpeechText } from '../lib/frontendSpeech.mjs'

const root = process.cwd()
const phrase = await readFile(resolve(root, 'src/core/tts/phraseReadings.v1.txt'), 'utf8')
const overlay = await readFile(resolve(root, 'src/core/tts/polyphones.v1.txt'), 'utf8')
const assets = await loadMatchaAssets(`${phrase}\n${overlay}`)
const frontend = await loadFrontendSpeech()
const curated = new Set([
  ...assets.overlay.entries.keys(),
  ...phrase.split(/\r?\n/).map((line) => line.trim().split(/\s+/)[0]).filter((word) => word && !word.startsWith('#')),
])
const books = (await readdir(root))
  .filter((name) => name.toLowerCase().endsWith('.epub') && !name.startsWith('嫌疑人'))
  .sort()
const risks = new Map()
const stats = { books: books.length, sentences: 0, spans: 0, mismatches: 0, curatedSkipped: 0, frontendBoundaries: 0 }

function preparedSpans(sentence) {
  const prepared = prepareFrontendSpeechText(sentence, `${phrase}\n${overlay}`, frontend).speechText
  stats.frontendBoundaries += (prepared.match(/[\u200B\u2060\u2061]/gu) ?? []).length
  const spans = []
  let offset = 0
  for (const part of prepared.split(/[\u200B\u2060\u2061]/u)) {
    for (const span of tokenizeSpans(part, assets.effective, assets.maxLength)) {
      spans.push({ ...span, start: span.start + offset, end: span.end + offset })
    }
    offset += Array.from(part).length
  }
  return spans
}

function splitPhone(raw) {
  const match = /^([a-z]+)([0-5]?)$/.exec(String(raw ?? '').toLowerCase().replace(/ü/g, 'v'))
  return match ? { base: match[1], tone: match[2] || null } : { base: '', tone: null }
}
function phoneText(phone) { return `${phone.base}${phone.tone ?? ''}` }
function kindOf(current, expected) {
  if (current.base !== expected.base) return 'syllable'
  if (current.tone !== expected.tone) return 'tone'
  return null
}

for (const book of books) {
  const corpus = await loadCorpus(resolve(root, book))
  for (const sentence of splitSentences(corpus.text)) {
    stats.sentences += 1
    const chars = Array.from(sentence)
    let alignment
    try { alignment = pinyin(sentence, { toneType: 'num', v: true, type: 'all' }) } catch { continue }
    if (alignment.length !== chars.length) continue
    for (const span of preparedSpans(sentence)) {
      if (!/^\p{Script=Han}+$/u.test(span.word)) continue
      stats.spans += 1
      if (curated.has(span.word)) { stats.curatedSkipped += 1; continue }
      const reading = assets.effective.get(span.word)
      if (!reading) continue
      const currentPhones = phoneticPhones(reading)
      if (currentPhones.length !== Array.from(span.word).length) continue
      for (let index = span.start; index < span.end; index += 1) {
        const expected = alignment[index]?.isZh ? splitPhone(alignment[index].pinyin) : null
        if (!expected) continue
        const offset = index - span.start
        const current = splitPhone(currentPhones[offset])
        const kind = kindOf(current, expected)
        if (!kind) continue
        stats.mismatches += 1
        const char = chars[index]
        const fallback = Array.from(span.word).length === 1
        const pattern = fallback
          ? `${chars[index - 1] ?? '^'}${char}${chars[index + 1] ?? '$'}`
          : `${span.word}@${offset}`
        const key = `${kind}|${char}|${pattern}|${phoneText(current)}|${phoneText(expected)}`
        let risk = risks.get(key)
        if (!risk) {
          risk = { kind, char, word: span.word, pattern, fallback, current: phoneText(current), expected: phoneText(expected), count: 0, books: new Set(), samples: [] }
          risks.set(key, risk)
        }
        risk.count += 1
        risk.books.add(book)
        const context = makeContext(sentence, index, index + 1)
        if (risk.samples.length < 5 && !risk.samples.some((item) => item.sentence === context)) risk.samples.push({ book, sentence: context })
      }
    }
  }
}

const rows = [...risks.values()].map((risk) => ({ ...risk, books: [...risk.books].sort(), bookCount: risk.books.size }))
rows.sort((a, b) => b.bookCount - a.bookCount || b.count - a.count || a.char.localeCompare(b.char, 'zh'))
await writeFile(resolve(root, 'scripts/out/round15-production-mismatches.jsonl'), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8')
console.log(JSON.stringify(stats, null, 2))
for (const kind of ['syllable', 'tone']) {
  const list = rows.filter((row) => row.kind === kind)
  console.log(`\n${kind}: ${list.length} groups`)
  for (const row of list.slice(0, 100)) {
    console.log(`${row.bookCount}书 ${row.count}次 | ${row.pattern} | ${row.current}->${row.expected} | ${row.books.join(' / ')}`)
    for (const sample of row.samples.slice(0, 2)) console.log(`  ${sample.book}: ${sample.sentence}`)
  }
}
