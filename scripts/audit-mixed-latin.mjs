#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import JSZip from 'jszip'

function usage() {
  console.error(
    'Usage: node scripts/audit-mixed-latin.mjs <book.epub> [--top 40] [--json]',
  )
}

function parseArgs(argv) {
  const file = argv.find((arg) => !arg.startsWith('--') && !/^\d+$/.test(arg))
  const topIndex = argv.indexOf('--top')
  const top = topIndex >= 0 ? Number(argv[topIndex + 1]) : 40
  return {
    file,
    top: Number.isFinite(top) && top > 0 ? Math.floor(top) : 40,
    json: argv.includes('--json'),
  }
}

function decodeEntities(text) {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_, digits) =>
      String.fromCodePoint(Number.parseInt(digits, 10)),
    )
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
}

function htmlToText(html) {
  return decodeEntities(
    html
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/\s+/g, ' ')
    .trim()
}

const PATTERNS = [
  {
    id: 'latin+han',
    regex: /([A-Za-z]{1,4})(\p{Script=Han})/gu,
    label: 'Latin then Han',
  },
  {
    id: 'han+latin',
    regex: /(\p{Script=Han})([A-Za-z]{1,4})/gu,
    label: 'Han then Latin',
  },
  {
    id: 'digit+letter+han',
    regex: /(\d+[A-Za-z]{1,4}\p{Script=Han})/gu,
    label: 'Digit + letter(s) + Han',
  },
]

function contextOf(text, index, length) {
  const from = Math.max(0, index - 24)
  const to = Math.min(text.length, index + length + 24)
  return text.slice(from, to)
}

async function readBook(file) {
  const zip = await JSZip.loadAsync(fs.readFileSync(file))
  let text = ''
  let documents = 0
  for (const [name, entry] of Object.entries(zip.files)) {
    if (entry.dir) continue
    if (!/\.(?:xhtml|html|htm|xml)$/i.test(name)) continue
    if (/\.(?:opf|ncx)$/i.test(name)) continue
    const content = await entry.async('string')
    text += ` ${htmlToText(content)}`
    documents += 1
  }
  return { text: text.replace(/\s+/g, ' ').trim(), documents }
}

const args = parseArgs(process.argv.slice(2))
if (!args.file) {
  usage()
  process.exit(1)
}
const absolute = path.resolve(args.file)
if (!fs.existsSync(absolute)) {
  console.error(`EPUB not found: ${absolute}`)
  process.exit(1)
}

const { text, documents } = await readBook(absolute)
const results = []
for (const pattern of PATTERNS) {
  const counts = new Map()
  for (const match of text.matchAll(pattern.regex)) {
    const value = match[0]
    if (!value) continue
    const record = counts.get(value) ?? {
      value,
      count: 0,
      contexts: [],
    }
    record.count += 1
    if (record.contexts.length < 3) {
      record.contexts.push(
        contextOf(text, match.index ?? 0, match[0].length),
      )
    }
    counts.set(value, record)
  }
  results.push({
    id: pattern.id,
    label: pattern.label,
    matches: [...counts.values()]
      .sort((left, right) => right.count - left.count)
      .slice(0, args.top),
  })
}

const report = {
  file: absolute,
  documents,
  characters: Array.from(text).length,
  generatedAt: new Date().toISOString(),
  results,
}

if (args.json) {
  console.log(JSON.stringify(report, null, 2))
} else {
  console.log(`File: ${report.file}`)
  console.log(`Documents: ${report.documents}  Characters: ${report.characters}`)
  for (const group of results) {
    console.log(`\n## ${group.label} (${group.id})`)
    if (!group.matches.length) {
      console.log('  (none)')
      continue
    }
    for (const item of group.matches) {
      console.log(`  ${item.count}\t${item.value}`)
      for (const context of item.contexts) {
        console.log(`      …${context}…`)
      }
    }
  }
}
