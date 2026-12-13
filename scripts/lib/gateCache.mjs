// F1: deterministic WASM gate result cache. These two gates 反馈原句可听性回归
// and 词族逐词可听性 spend ~318s of every audit:all run, yet their inputs are
// fully determined by the lexicon + worker G2P source + case fixtures. Reuse a
// recorded result when none of those inputs changed. Nothing here is loaded by
// the app; it is a dev/CI-only helper.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { ROOT } from './reading.mjs'

export const GATE_CACHE_DIR = resolve(ROOT, 'scripts/out/gate-cache')
const MIN_WORDS_IN_SENTENCE = 12

/**
 * Every input that can change the two slow gates' result. Listing them here
 * (rather than hashing the whole repo) is deliberate: a CI cache hit must mean
 * the exact synthesis inputs are identical. Keep this list in sync with the
 * gates and with gateCache.test.ts.
 */
export const GATE_CACHE_INPUTS = Object.freeze([
  // Lexicon / token inventory / overlays that decide the token stream.
  'public/models/matcha-icefall-zh-baker/lexicon.v3.txt',
  'public/models/matcha-icefall-zh-baker/tokens.txt',
  'src/core/tts/polyphones.v1.txt',
  'src/core/tts/phraseReadings.v1.txt',
  'src/core/tts/trainedNeutrals.v1.txt',
  // Case fixtures for both slow gates.
  'src/core/tts/omissionCases.v1.jsonl',
  'src/core/tts/fusionFixes.v1.jsonl',
  // Worker G2P source and its audit mirror.
  'public/workers/sherpa-tts.worker.js',
  'scripts/lib/workerG2p.mjs',
  // Synthesis + acoustic scoring: changing either changes the measured result,
  // so a cached verdict from the old scorer must not be reused.
  'scripts/lib/matchaSynth.mjs',
  'scripts/lib/acousticScoring.mjs',
  'scripts/lib/envelope.mjs',
  'scripts/lib/alignment.mjs',
  'scripts/lib/f0.mjs',
  // Word-family case word list and acoustic case definitions.
  'scripts/lib/wordFamily.mjs',
  'scripts/lib/acousticCases.mjs',
])

/** Testable, pure key function: same inputs → same key, any change → new key. */
export function computeGateCacheKey(inputs, minWords) {
  const files = inputs || GATE_CACHE_INPUTS
  const words = minWords === undefined ? MIN_WORDS_IN_SENTENCE : minWords
  const hash = createHash('sha256')
  hash.update(`min_words_in_sentence=${words}\n`)
  for (const relative of files) {
    hash.update(relative)
    try {
      hash.update(readFileSync(join(ROOT, relative)))
    } catch {
      hash.update('missing')
    }
  }
  return hash.digest('hex')
}

function cachePath(key) {
  return join(GATE_CACHE_DIR, `${key.slice(0, 16)}.json`)
}

/** Returns the cached gate payload, or null on miss / corrupt cache. */
export async function readGateCache(key) {
  try {
    const parsed = JSON.parse(await readFile(cachePath(key), 'utf8'))
    return parsed && parsed.key === key && Array.isArray(parsed.gates)
      ? parsed.gates
      : null
  } catch {
    return null
  }
}

/** Persists a gate result list under the given key. */
export async function writeGateCache(key, gates) {
  await mkdir(dirname(cachePath(key)), { recursive: true })
  await writeFile(
    cachePath(key),
    `${JSON.stringify({ key, generatedAt: new Date().toISOString(), gates }, null, 2)}\n`,
    'utf8',
  )
}
