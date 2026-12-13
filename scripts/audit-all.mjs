#!/usr/bin/env node
// Dev-only / CI: run every pronunciation gate in order and write a single
// machine-readable result for pronunciation-health.mjs to consume.
//
// Gates are designed to work on a fresh checkout: none of them requires the
// gitignored full-book corpus. The acoustic smoke test is optional by default
// because it loads a 130MB WASM model; use --strict to make it mandatory.
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { ROOT } from './lib/reading.mjs'
import { currentProvenance } from './lib/provenance.mjs'
import {
  computeGateCacheKey,
  readGateCache,
  writeGateCache,
} from './lib/gateCache.mjs'

const RESULTS = resolve(ROOT, 'scripts/out/gate-results.json')
const CANDIDATES = resolve(ROOT, 'scripts/out/overlay-candidates.txt')

// F1: only these two gates are deterministic enough to cache. Their result is
// fully decided by lexicon + worker G2P + fixtures (see gateCache.mjs).
const CACHED_GATE_NAMES = new Set(['时长预算门禁（原反馈原句可听性回归）', '词族逐词可听性'])

function parseArgs(argv) {
  const options = { strict: false, out: RESULTS, only: null, noCache: false }
  for (const arg of argv) {
    if (arg === '--strict') options.strict = true
    else if (arg === '--no-cache') options.noCache = true
    else if (arg.startsWith('--out=')) options.out = resolve(ROOT, arg.slice(6))
    else if (arg.startsWith('--only=')) options.only = arg.slice(7)
    else if (arg === '--help' || arg === '-h') {
      printHelp()
      process.exit(0)
    }
  }
  return options
}

function printHelp() {
  console.log(`用法: node scripts/audit-all.mjs [选项]

按顺序运行山岚读音门禁，并把结果写入 scripts/out/gate-results.json 供
pronunciation-health.mjs 汇总。新鲜 checkout 也能运行（不依赖全书语料）。

  --strict    声学冒烟等可选门禁失败时也返回非零码
  --no-cache  忽略确定性 WASM 门禁的结果缓存，强制重跑
  --only=名称 只运行名称包含该字符串的门禁（调试用）
  --out=路径  结果文件

门禁：黄金集与快照 / 基础词典体检 / 覆盖表格式 / 规则编译 / 声学边界表单一数据源校验 / P0 扫描召回 / 反馈闭环 /
P3 自迭代召回 / 时长预算门禁（原反馈原句可听性回归）/ P2 声学案例结构 / Matcha 前端一致性 / 词族逐词可听性 / 整句包络（advisory）/
外部语料对照（advisory）/ OOV 召回抽样（advisory）/ 历史基线全量重放 / 影响面 diff（仅当有候选覆盖行）/
声学冒烟 / 健康度。

新书接入（全在开发期本机执行，书籍内容不上传）：
  npm run scan:risks -- <新书.epub>          生成全书风险清单并排序
  npm run rules:compile                       把确认过的归因编成候选行
  npm run audit:impact -- --overlay=<候选> --corpus=<新书.epub> --fail-on-unexpected
  npm run audit:acoustics -- --corpus=<新书.epub> --limit=20
  npm run health                              查看沉淀量与收敛趋势
新书语料可直接传 .txt/.md/.epub/.fb2/.jsonl，无需改动仓库配置。`)
}

function tail(text, lines = 6) {
  return String(text ?? '').split(/\r?\n/).filter(Boolean).slice(-lines).join(' | ')
}

async function hasCandidates() {
  try {
    return (await readFile(CANDIDATES, 'utf8')).split(/\r?\n/)
      .some((line) => line.trim() && !line.trim().startsWith('#'))
  } catch {
    return false
  }
}

async function main() {
  // Bun's zh collation reorders generated assets ("false drift") and its
  // data:-URL module loader rejects the transpiled frontend source, which reads
  // as transient failures in 编译产物漂移 / P2 / Matcha 前端一致性 gates.
  if (process.versions.bun) {
    console.error('audit:all 必须用 Node 运行：Bun 的 zh 排序与 data: URL 加载会导致误报。')
    process.exitCode = 2
    return
  }
  const options = parseArgs(process.argv.slice(2))
  const experimentId = process.env.SHANLAN_EXPERIMENT_ID
    || `qe-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}-${randomBytes(2).toString('hex')}`
  process.env.SHANLAN_EXPERIMENT_ID = experimentId
  console.log(`实验 ID：${experimentId}`)
  const gates = [
    {
      name: '黄金集与一致性快照',
      args: ['scripts/audit-golden.mjs', '--all'],
      required: true,
    },
    {
      name: '长上下文 Token 黄金门禁',
      args: ['scripts/audit-token-golden.mjs'],
      required: true,
    },
    {
      // A1: scan the merged effective lexicon (base + all static overlays) for
      // phones absent from tokens.txt and GB2312 chars missing a single row.
      // The four `shei2` base rows used to abort the whole offline session.
      name: '基础词典体检',
      args: ['scripts/audit-lexicon-health.mjs', '--verify'],
      required: true,
    },
    {
      name: '覆盖表格式与音素',
      args: ['scripts/audit-polyphones.mjs', '--overlay-only'],
      required: true,
    },
    {
      name: '规则编译与冲突检测',
      args: ['scripts/compile-overlay.mjs'],
      required: true,
    },
    {
      name: '编译产物漂移（白名单/外部词表）',
      args: ['scripts/verify-compiled-assets.mjs'],
      required: true,
    },
    {
      // C3: the acoustic boundary tables must stay byte-equivalent to their
      // single source of truth (acousticExceptions.v1.jsonl mechanism records).
      name: '声学边界表单一数据源校验',
      args: ['scripts/compile-acoustic-exceptions.mjs'],
      required: true,
    },
    {
      name: 'P0 风险扫描召回',
      // --verify uses a 9-sentence sample; never let it overwrite the full-book
      // risk inventory that pronunciation-health.mjs reads.
      args: [
        'scripts/scan-pronunciation-risks.mjs', '--verify',
        '--out=scripts/out/gate-scan-risks.jsonl',
        '--summary=scripts/out/gate-scan-risks.md',
      ],
      required: true,
    },
    {
      name: '反馈闭环',
      args: [
        'scripts/feedback-loop.mjs', '--verify',
        '--out=scripts/out/gate-feedback-loop.json',
        '--rule-candidates=scripts/out/gate-feedback-rules.jsonl',
        '--exception-candidates=scripts/out/gate-feedback-exceptions.jsonl',
      ],
      required: true,
    },
    {
      name: 'P3 自迭代召回',
      // Fast, WASM-free: proves the fusion scanner still rediscovers every
      // recorded fix and that the overlay rows have not drifted.
      args: ['scripts/auto-pronunciation-loop.mjs', '--verify'],
      required: true,
    },
    {
      // C1: this gate measures real-WASM syllable DURATION only (a stable,
      // reproducible proxy) — it is NOT an audibility verdict. See the new
      // multi-render envelope gate for actual envelope evidence.
      name: '时长预算门禁（原反馈原句可听性回归）',
      // The gate that was missing when 占便宜 passed every check three times:
      // rebuild the FULL feedback sentence, then prove with real WASM that
      // every syllable is voiced and the recorded repair has not been reverted.
      args: [
        'scripts/audit-omission.mjs', '--verify',
        '--out=scripts/out/omission-verify.json',
        '--summary=scripts/out/omission-verify.md',
      ],
      required: true,
    },
    {
      name: 'P2 声学案例结构',
      args: [
        'scripts/audit-acoustic-cases.mjs', '--verify',
        '--out=scripts/out/acoustic-cases-verify.json',
        '--summary=scripts/out/acoustic-cases-verify.md',
      ],
      required: true,
    },
    {
      name: 'Matcha 前端一致性',
      args: [
        'scripts/audit-matcha-frontend.mjs', '--verify',
        '--out=scripts/out/matcha-frontend-parity.json',
        '--summary=scripts/out/matcha-frontend-parity.md',
      ],
      required: true,
    },
    {
      name: '词族逐词可听性',
      // Rebuild the runtime dictionary / prepared text / token stream for the
      // 便宜 and 地盘 word families, then verify every syllable with real WASM.
      // This is the gate the first five rounds lacked: the families were never
      // in the curated table, and every phone-only gate stayed green.
      args: [
        'scripts/audit-word-family.mjs', '--verify',
        '--out=scripts/out/word-family-verify.json',
        '--summary=scripts/out/word-family-verify.md',
      ],
      required: true,
    },
    {
      name: '整句包络（advisory）',
      // The 立刻 lesson: syllable ablation can look normal while the second
      // syllable is only a 30ms burst. C1: single-render envelope is advisory
      // ONLY (no --strict) — a weak-second finding is a listening candidate,
      // not a CI failure. The R=5 distribution runs nightly via --multi=5.
      args: ['scripts/audit-envelope.mjs', '--case=om-0007'],
      required: false,
    },
    {
      name: '外部语料对照（advisory）',
      // User-provided ByteDance/zh-wiki derived readings and prosody samples,
      // reduced to small dev-only fixtures. Never auto-edits the lexicon.
      args: ['scripts/audit-external-data.mjs'],
      required: false,
    },
    {
      name: 'OOV 召回抽样（advisory）',
      // Periodic human recall audit: list OOV words the acoustic detector did
      // not flag, so the detector cannot only get better at the classes it
      // already knows. Text-only; never edits a lexicon.
      args: [
        'scripts/oov-recall.mjs', '--corpus=public/sample.epub', '--sample=12',
        '--out=scripts/out/gate-oov-recall.jsonl',
        '--summary=scripts/out/gate-oov-recall.md',
      ],
      required: false,
    },
    {
      name: '历史基线全量重放',
      // Every historical listening fix, replayed against its pre-fix lexicon;
      // verifies all six attribution families can still rediscover their class.
      args: ['scripts/self-iterate.mjs', '--verify'],
      required: true,
    },
    {
      name: '全书影响面 diff',
      args: ['scripts/audit-impact.mjs', `--overlay=${CANDIDATES}`, '--fail-on-unexpected'],
      required: true,
      dynamic: true,
    },
    {
      name: '声学冒烟',
      // One-case smoke test must not replace the 7-case acoustic report.
      args: [
        'scripts/audit-acoustics.mjs', '--verify', '--limit=1', '--no-audio',
        '--out=scripts/out/gate-acoustics.json',
        '--summary=scripts/out/gate-acoustics.md',
        '--exceptions=scripts/out/gate-acoustics.jsonl',
      ],
      required: false,
    },
    {
      name: '健康度汇总',
      args: ['scripts/pronunciation-health.mjs', '--no-history'],
      required: true,
    },
  ]

  // F1: reuse deterministic WASM gate results when their inputs are unchanged.
  const cacheKey = computeGateCacheKey()
  const cachedGates = options.noCache
    ? null
    : await readGateCache(cacheKey)
  if (cachedGates) {
    console.log(`  沿用确定性门禁缓存，键 = ${cacheKey.slice(0, 12)}（--no-cache 可强制重跑）`)
  }
  const results = []
  let failed = 0
  let optionalFailed = 0
  const flush = async (extra = {}) => {
    await mkdir(dirname(options.out), { recursive: true })
    await writeFile(options.out, `${JSON.stringify({
      generatedAt: new Date().toISOString(),
      strict: options.strict,
      provenance: currentProvenance({ experimentId }),
      gates: results,
      summary: {
        total: results.length,
        passed: results.filter((item) => item.status === 0 && !item.skipped).length,
        skipped: results.filter((item) => item.skipped).length,
      },
      ...extra,
    }, null, 2)}\n`, 'utf8')
  }

  for (const gate of gates) {
    if (options.only && !gate.name.includes(options.only)) continue
    // `compile-overlay` rewrites the candidate file, so decide *after* it ran.
    if (gate.dynamic && !(await hasCandidates())) {
      const reason = '规则编译无候选覆盖行，影响面无需检查'
      results.push({ name: gate.name, status: 0, skipped: true, reason, durationMs: 0 })
      console.log(`  跳过  ${gate.name.padEnd(20)} ${reason}`)
      continue
    }
    // Health reads gate-results.json; write the gates completed so far first.
    if (gate.name === '健康度汇总') await flush()

    // F1: reuse a cached result for deterministic gates. Only cache a PASS.
    const cacheable = CACHED_GATE_NAMES.has(gate.name)
    if (cacheable && cachedGates) {
      const hit = cachedGates.find((item) => item.name === gate.name && item.status === 0)
      if (hit) {
        results.push({ ...hit, skipped: false, durationMs: 0, cached: true })
        console.log(`  缓存  ${gate.name.padEnd(20)} ${String(0).padStart(6)}ms  沿用缓存，键 = ${cacheKey.slice(0, 12)}`)
        continue
      }
    }

    const started = Date.now()
    const result = spawnSync(process.execPath, gate.args, { cwd: ROOT, encoding: 'utf8' })
    const durationMs = Date.now() - started
    const status = result.status ?? 1
    const ok = status === 0
    const gateResult = {
      name: gate.name,
      status,
      skipped: false,
      required: gate.required,
      durationMs,
      output: ok ? '' : tail(result.stdout) + ' | ' + tail(result.stderr, 4),
    }
    results.push(gateResult)
    console.log(`  ${ok ? '通过' : '失败'}  ${gate.name.padEnd(20)} ${String(durationMs).padStart(6)}ms${ok ? '' : `  ${gateResult.output}`}`)
    if (!ok) {
      if (gate.required) failed += 1
      else optionalFailed += 1
    }
  }

  // F1: persist the passing deterministic gate results under the input key so
  // the next identical run can skip their expensive WASM synthesis entirely.
  const cachePayload = results.filter(
    (item) => CACHED_GATE_NAMES.has(item.name) && item.status === 0 && !item.skipped,
  )
  if (cachePayload.length === CACHED_GATE_NAMES.size) {
    await writeGateCache(cacheKey, cachePayload)
  }

  await mkdir(dirname(options.out), { recursive: true })
  const payload = {
    generatedAt: new Date().toISOString(),
    strict: options.strict,
    provenance: currentProvenance({ experimentId }),
    gates: results,
    summary: {
      total: results.length,
      passed: results.filter((item) => item.status === 0 && !item.skipped).length,
      failed: failed + optionalFailed,
      requiredFailed: failed,
      optionalFailed,
      skipped: results.filter((item) => item.skipped).length,
    },
  }
  await writeFile(options.out, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  console.log(`\n门禁 ${payload.summary.passed}/${payload.summary.total - payload.summary.skipped} 通过 · 必需失败 ${failed} · 可选失败 ${optionalFailed} · 跳过 ${payload.summary.skipped}`)
  console.log(`结果 ${options.out}`)
  if (failed > 0 || (options.strict && optionalFailed > 0)) process.exitCode = 1
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error)
  process.exitCode = 1
})
