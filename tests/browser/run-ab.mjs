#!/usr/bin/env node
// Self-contained runner for the 山岚 A/B harness: starts Vite, drives a real
// Chrome over CDP, waits for the WASM grid to finish, and writes the metrics.
// No third-party browser driver needed (Node 22+ has a built-in WebSocket).
import { spawn } from 'node:child_process'
import { readFile, mkdir, writeFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const PORT = 5199
const ORIGIN = `http://127.0.0.1:${PORT}`
const HARNESS = `${ORIGIN}/tests/browser/tts-ab.html`
const OUT_DIR = join(ROOT, 'scripts', 'out')
const OUT_FILE = join(OUT_DIR, 'ab-results.json')
const TOTAL_TIMEOUT_MS = 10 * 60 * 1000

function chromePath() {
  for (const candidate of [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  ]) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error('找不到 Chrome 或 Edge，无法运行真实 WASM 评测')
}

function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms))
}

async function waitFor(predicate, label, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let lastError = ''
  while (Date.now() < deadline) {
    try {
      if (await predicate()) return
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
    await sleep(500)
  }
  throw new Error(`等待超时：${label}${lastError ? ` · ${lastError}` : ''}`)
}

async function startVite() {
  const vite = spawn(
    process.execPath,
    [
      'node_modules/vite/bin/vite.js',
      '--host',
      '127.0.0.1',
      '--port',
      String(PORT),
      '--strictPort',
    ],
    { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  let log = ''
  vite.stdout.on('data', (chunk) => { log += chunk.toString() })
  vite.stderr.on('data', (chunk) => { log += chunk.toString() })
  try {
    await waitFor(
      async () => (await fetch(HARNESS)).ok,
      'Vite dev server',
      60_000,
    )
  } catch (error) {
    vite.kill()
    throw new Error(`${error.message}\n${log.slice(-2000)}`)
  }
  return vite
}

async function startChrome(profile) {
  const chrome = spawn(
    chromePath(),
    [
      '--headless=new',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--autoplay-policy=no-user-gesture-required',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      'about:blank',
    ],
    { stdio: 'ignore' },
  )
  const portFile = join(profile, 'DevToolsActivePort')
  await waitFor(() => existsSync(portFile), 'Chrome DevTools 端口文件', 30_000)
  const port = Number((await readFile(portFile, 'utf8')).split(/\r?\n/)[0])
  await waitFor(
    async () => (await fetch(`http://127.0.0.1:${port}/json/version`)).ok,
    'Chrome CDP',
    30_000,
  )
  return { chrome, port }
}

class Cdp {
  constructor(socket) {
    this.socket = socket
    this.id = 0
    this.pending = new Map()
    this.events = []
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data))
      if (!message.id) {
        this.events.push(message)
        return
      }
      const entry = this.pending.get(message.id)
      if (!entry) return
      this.pending.delete(message.id)
      if (message.error) entry.reject(new Error(message.error.message))
      else entry.resolve(message.result)
    })
  }

  static async connect(url) {
    const socket = new WebSocket(url)
    await new Promise((done, fail) => {
      socket.addEventListener('open', done, { once: true })
      socket.addEventListener('error', fail, { once: true })
    })
    return new Cdp(socket)
  }

  send(method, params = {}) {
    const id = ++this.id
    return new Promise((resolvePending, reject) => {
      this.pending.set(id, { resolve: resolvePending, reject })
      this.socket.send(JSON.stringify({ id, method, params }))
    })
  }

  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.text || 'Runtime.evaluate failed')
    }
    return result.result.value
  }

  close() {
    try { this.socket.close() } catch { /* already closed */ }
  }
}

async function killTree(child) {
  if (!child || child.exitCode !== null) return
  await new Promise((done) => {
    const killer = spawn(
      'taskkill',
      ['/PID', String(child.pid), '/T', '/F'],
      { stdio: 'ignore' },
    )
    killer.on('exit', () => done())
    killer.on('error', () => {
      child.kill()
      done()
    })
  })
}

async function waitForExpression(cdp, expression, label, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await cdp.evaluate(expression).catch(() => false)
    if (value) return value
    await sleep(1000)
  }
  throw new Error(`等待超时：${label}`)
}

/**
 * 音素诊断台自检：把 tests/browser/tts-diagnose.js 里的全部变体合成一遍，确认
 * 真实 WASM 能出音频、音素串能算出来。听感仍由人判定，这里只挡「页面坏了」。
 */
async function diagnose(cdp) {
  await cdp.send('Runtime.enable')
  await cdp.send('Page.navigate', { url: `${ORIGIN}/tests/browser/tts-diagnose.html` })
  await waitForExpression(
    cdp,
    'Boolean(window.__diagReady || window.__diagError)',
    '诊断台就绪',
    180_000,
  )
  const initError = await cdp.evaluate('window.__diagError || null')
  if (initError) throw new Error(`诊断台初始化失败：${initError}`)

  const dom = await cdp.evaluate(`(() => ({
    cards: document.querySelectorAll('.card').length,
    expected: window.__diagCount,
    status: document.getElementById('status').textContent,
    sample: document.querySelector('.card .meta code')?.textContent ?? '',
  }))()`)
  if (dom.cards !== dom.expected) {
    throw new Error(`诊断台渲染了 ${dom.cards} 张卡片，期望 ${dom.expected} 张`)
  }
  console.log(`页面：${dom.cards} 张卡片 · ${dom.status}`)
  console.log(`首条音素串：${dom.sample}`)

  const rows = await cdp.evaluate('window.__diagSelfCheck()')
  for (const row of rows) {
    console.log(
      row.error
        ? `${row.id}  合成失败：${row.error}`
        : `${row.id}  ${row.audioMs}ms  浊音岛 ${row.islands}  峰值 ${row.peak}  ${row.tokens}`,
    )
  }
  const failed = rows.filter((row) => row.error)
  if (failed.length) throw new Error(`${failed.length} 条合成失败`)
  const silent = rows.filter((row) => !row.audioMs || row.peak < 0.05)
  if (silent.length) {
    throw new Error(`有 ${silent.length} 条音频为空或过轻：${silent.map((row) => row.id).join('、')}`)
  }
  console.log(`诊断台自检通过：${rows.length} 条全部出声`)
}

/** End-to-end app smoke: download a voice pack and play the sample book. */
async function smoke(cdp, {
  packName = '山岚',
  voiceId = 'shanlan',
  voiceLabel = '山岚',
  nativeFrontend = false,
  expectedFrontend = nativeFrontend ? 'native' : 'matcha-g2p-v1',
} = {}) {
  await cdp.send('Log.enable')
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source:
      `try { localStorage.setItem('shusheng.settings.v1', JSON.stringify({` +
      `engine:'sherpa', aiVoiceId:'${voiceId}', groupSentences:true,` +
      `labSilenceScale:1, labNativeFrontend:${nativeFrontend},` +
      ` pausePreset:'standard', rate:1})) } catch (e) {}`,
  })
  await cdp.send('Page.navigate', { url: `${ORIGIN}/?lab=1` })

  await waitForExpression(
    cdp,
    `Boolean(Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('试听样书')))`,
    '书架页',
    60_000,
  )
  await cdp.evaluate(
    `Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('试听样书')).click()`,
  )
  await waitForExpression(
    cdp,
    `Boolean(document.querySelector('.play-btn:not([disabled])'))`,
    '阅读器可播放',
    180_000,
  )

  // Download the requested pack through the app UI so playback uses the WASM
  // engine rather than the system-voice fallback.
  await cdp.evaluate(
    `document.querySelector('[aria-label="阅读设置"]')?.click()`,
  )
  const manageLibrary = await cdp.evaluate(
    `Array.from(document.querySelectorAll('button')).some((button) => button.textContent.trim() === '管理' && button.getAttribute('aria-expanded') === 'false')`,
  )
  if (manageLibrary) {
    await cdp.evaluate(
      `Array.from(document.querySelectorAll('button')).find((button) => button.textContent.trim() === '管理').click()`,
    )
  }
  const packSelector = `Array.from(document.querySelectorAll('.voice-pack')).find(card => card.querySelector('h4')?.textContent === ${JSON.stringify(packName)})`
  await waitForExpression(
    cdp,
    `Boolean(${packSelector}?.querySelector('.pack-btn')?.textContent.includes(${JSON.stringify(`下载 ${packName}`)}))`,
    `${packName}音色库下载按钮`,
    30_000,
  )
  const layout = await cdp.evaluate(`(() => ({
    groups: Array.from(document.querySelectorAll('.group-label')).map((node) => node.textContent.trim()),
    autoScroll: Array.from(document.querySelectorAll('.setting__title')).filter((node) => node.textContent.trim() === '自动滚动').length,
    bookLexicon: Array.from(document.querySelectorAll('.setting__title')).filter((node) => node.textContent.trim() === '本书自动补充读音').length,
  }))()`)
  const expectedGroups = ['阅读', '朗读', '音色', '英文', '工具与高级']
  if (JSON.stringify(layout.groups) !== JSON.stringify(expectedGroups)) {
    throw new Error(`设置面板分区异常：${layout.groups.join(' / ')}`)
  }
  if (layout.autoScroll !== 1 || layout.bookLexicon !== 1) {
    throw new Error(`设置面板功能重复或缺失：自动滚动 ${layout.autoScroll}，本书读音 ${layout.bookLexicon}`)
  }
  await cdp.evaluate(`${packSelector}?.querySelector('.pack-btn').click()`)
  await waitForExpression(
    cdp,
    `Boolean(${packSelector}?.querySelector('.pack-state')?.dataset.phase === 'ready')`,
    `${packName}音色包下载完成`,
    300_000,
  )
  await cdp.evaluate(
    `Array.from(${packSelector}?.querySelectorAll('.voice-chip') ?? []).find(button => button.querySelector('.voice-chip__label')?.textContent === ${JSON.stringify(voiceLabel)}).click()`,
  )
  await waitForExpression(
    cdp,
    `Boolean(${packSelector}?.querySelector('.voice-chip.is-active'))`,
    `${voiceLabel}切换完成`,
    30_000,
  )
  await cdp.evaluate(
    `Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === '展开')?.click()`,
  )
  await cdp.evaluate(`document.querySelector('.play-btn').click()`)
  try {
    await waitForExpression(
      cdp,
      `(() => { const value = Array.from(document.querySelectorAll('.diag-row')).find(row => row.querySelector('.diag-row__label')?.textContent === '最近合成前端')?.querySelector('.diag-row__value')?.textContent; return value === ${JSON.stringify(expectedFrontend)} || value?.startsWith(${JSON.stringify(`${expectedFrontend} ·`)}) })()`,
      '真实离线合成诊断',
      180_000,
    )
  } catch (error) {
    const diagnostic = await cdp.evaluate(`(() => ({
      play: document.querySelector('.play-btn')?.getAttribute('aria-label') ?? null,
      rows: Array.from(document.querySelectorAll('.diag-row')).map((row) =>
        [row.querySelector('.diag-row__label')?.textContent, row.querySelector('.diag-row__value')?.textContent]),
      body: document.body.innerText.slice(-1600),
    }))()`)
    const pageErrors = cdp.events
      .filter((event) => event.method === 'Runtime.exceptionThrown')
      .map((event) => event.params?.exceptionDetails?.text ?? 'unknown')
    const consoleErrors = cdp.events
      .filter((event) => event.method === 'Runtime.consoleAPICalled' && event.params?.type === 'error')
      .map((event) => event.params?.args?.map((arg) => arg.value ?? arg.description ?? '').join(' '))
    throw new Error(`${error.message}\n${JSON.stringify({ diagnostic, pageErrors, consoleErrors }, null, 2)}`)
  }
  await sleep(2_000)
  const state = await cdp.evaluate(`(() => {
    const play = document.querySelector('.play-btn')
    const iframes = Array.from(document.querySelectorAll('iframe'))
    let highlighted = 0
    for (const frame of iframes) {
      try { highlighted += frame.contentDocument.querySelectorAll('.tts-active').length } catch {}
    }
    return {
      label: play ? play.getAttribute('aria-label') : null,
      ready: play ? !play.disabled : false,
      highlighted,
      units: document.querySelectorAll('[data-sid]').length,
      bodyText: document.body.innerText.slice(0, 900),
      engine: Array.from(document.querySelectorAll('.diag-row')).find(
        (row) => row.querySelector('.diag-row__label')?.textContent === '引擎',
      )?.querySelector('.diag-row__value')?.textContent ?? null,
      voice: Array.from(document.querySelectorAll('.diag-row')).find(
        (row) => row.querySelector('.diag-row__label')?.textContent === '音色',
      )?.querySelector('.diag-row__value')?.textContent ?? null,
      pack: Array.from(document.querySelectorAll('.diag-row')).find(
        (row) => row.querySelector('.diag-row__label')?.textContent === '音色包',
      )?.querySelector('.diag-row__value')?.textContent ?? null,
      frontend: Array.from(document.querySelectorAll('.diag-row')).find(
        (row) => row.querySelector('.diag-row__label')?.textContent === '最近合成前端',
      )?.querySelector('.diag-row__value')?.textContent ?? null,
    }
  })()`)
  const errors = cdp.events
    .filter((event) => event.method === 'Runtime.exceptionThrown')
    .map((event) => event.params?.exceptionDetails?.text ?? 'unknown')
  console.log(JSON.stringify({ smoke: state, pageErrors: errors }, null, 2))
  if (errors.length) throw new Error(`页面出现 ${errors.length} 个未捕获异常`)
  if (state.label !== '暂停朗读') {
    throw new Error(`播放状态异常：${state.label}`)
  }
  if (!state.highlighted) throw new Error('朗读开始后没有正文高亮')
  if (state.engine !== '离线 AI') throw new Error(`实际朗读引擎异常：${state.engine}`)
  if (state.voice !== voiceLabel) throw new Error(`音色切换异常：${state.voice}`)
  if (state.frontend !== expectedFrontend && !state.frontend?.startsWith(`${expectedFrontend} ·`)) {
    throw new Error(`前端诊断异常：期望 ${expectedFrontend}，实际 ${state.frontend}`)
  }
  console.log(`实际前端：${state.frontend}`)

  await cdp.evaluate(`document.querySelector('.play-btn').click()`)
  await waitForExpression(
    cdp,
    `document.querySelector('.play-btn')?.getAttribute('aria-label') === '开始朗读'`,
    '暂停朗读',
    30_000,
  )
  await cdp.evaluate(`document.querySelector('.play-btn').click()`)
  await waitForExpression(
    cdp,
    `document.querySelector('.play-btn')?.getAttribute('aria-label') === '暂停朗读'`,
    '恢复朗读',
    30_000,
  )
  console.log(`${voiceLabel}：下载、切换、播放、暂停与恢复通过`)
}


/**
 * mili 轻量音色 smoke：不注入 aiVoiceId，验证新安装默认就是「林溪」（mili 轻量），
 * 在音色页下载音色包、确认苏晴 / 陆川只能手动选择，开始朗读并确认实际合成前端
 * 为 mili-v2；随后用粘贴朗读验证英文段落与中英混排也由同一音色包离线合成。
 */
async function miliSmoke(cdp) {
  await cdp.send('Log.enable')
  await cdp.send('Runtime.enable')
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `try { localStorage.setItem('shusheng.settings.v1', JSON.stringify({ engine: 'sherpa' })) } catch (e) {}`,
  })
  await cdp.send('Page.navigate', { url: `${ORIGIN}/?lab=1` })
  await waitForExpression(
    cdp,
    `Boolean(Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('试听样书')))`,
    '书架页',
    60_000,
  )
  await cdp.evaluate(
    `Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('试听样书')).click()`,
  )
  await waitForExpression(
    cdp,
    `Boolean(document.querySelector('.play-btn:not([disabled])'))`,
    '阅读器可播放',
    120_000,
  )
  await cdp.evaluate(`document.querySelector('[aria-label="阅读设置"]')?.click()`)
  await waitForExpression(
    cdp,
    `Boolean(Array.from(document.querySelectorAll('.tabs .tab')).find(b => b.textContent.includes('音色')))`,
    '设置面板',
    30_000,
  )
  await cdp.evaluate(
    `Array.from(document.querySelectorAll('.tabs .tab')).find(b => b.textContent.includes('音色')).click()`,
  )
  const cardSel = `Array.from(document.querySelectorAll('.voice-pack')).find(card => card.querySelector('h4')?.textContent?.trim() === 'mili 轻量')`
  await waitForExpression(
    cdp,
    `Boolean(${cardSel})`,
    'mili 轻量 音色卡片',
    30_000,
  )
  const initial = await cdp.evaluate(`(() => {
    const card = ${cardSel}
    return { selected: card.classList.contains('is-selected'), btn: card.querySelector('.pack-btn')?.textContent.replace(/\\s+/g, ' ').trim() ?? null,
      cards: Array.from(document.querySelectorAll('.voice-pack')).map(c => c.querySelector('h4')?.textContent?.trim()) }
  })()`)
  if (!initial.selected) throw new Error(`默认音色不是林溪（mili 轻量）：${JSON.stringify(initial)}`)
  const chipLabels = `Array.from((${cardSel})?.querySelectorAll('.voice-chip') ?? []).map(chip => chip.querySelector('.voice-chip__label')?.textContent?.trim() ?? null)`
  const activeChip = `(${cardSel})?.querySelector('.voice-chip.is-active .voice-chip__label')?.textContent?.trim() ?? null`
  const initialVoices = await cdp.evaluate(`({ chips: ${chipLabels}, active: ${activeChip} })`)
  if (JSON.stringify(initialVoices.chips) !== JSON.stringify(['林溪', '苏晴', '陆川'])) {
    throw new Error(`音色列表异常：${JSON.stringify(initialVoices)}`)
  }
  if (initialVoices.active !== '林溪') {
    throw new Error(`新安装默认音色不是林溪：${JSON.stringify(initialVoices)}`)
  }
  await cdp.evaluate(`${cardSel}.querySelector('.pack-btn').click()`)
  await waitForExpression(
    cdp,
    `(${cardSel})?.querySelector('.pack-state')?.dataset.phase === 'ready'`,
    'mili 轻量 音色包下载完成',
    300_000,
  )
  const clickVoiceChip = (label) =>
    cdp.evaluate(
      `Array.from(${cardSel}.querySelectorAll('.voice-chip')).find(chip => chip.querySelector('.voice-chip__label')?.textContent?.trim() === ${JSON.stringify(label)})?.click()`,
    )
  await clickVoiceChip('苏晴')
  await waitForExpression(cdp, `${activeChip} === '苏晴'`, '手动选择苏晴', 15_000)
  await clickVoiceChip('陆川')
  await waitForExpression(cdp, `${activeChip} === '陆川'`, '手动选择陆川', 15_000)
  await clickVoiceChip('林溪')
  await waitForExpression(cdp, `${activeChip} === '林溪'`, '切回默认林溪', 15_000)
  console.log('默认选中林溪，苏晴 / 陆川可手动选择，音色包下载完成')
  // 打开诊断面板（工具与高级 → 展开）后开始朗读。
  await cdp.evaluate(
    `Array.from(document.querySelectorAll('.tabs .tab')).find(b => b.textContent.includes('高级'))?.click()`,
  )
  await waitForExpression(
    cdp,
    `Boolean(Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === '展开'))`,
    '诊断展开按钮',
    15_000,
  )
  await cdp.evaluate(
    `Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === '展开')?.click()`,
  )
  await cdp.evaluate(`document.querySelector('.play-btn').click()`)
  await waitForExpression(
    cdp,
    `document.querySelector('.play-btn')?.getAttribute('aria-label') === '暂停朗读'`,
    '开始朗读',
    120_000,
  )
  try {
    await waitForExpression(
      cdp,
      `(() => { const value = Array.from(document.querySelectorAll('.diag-row')).find(row => row.querySelector('.diag-row__label')?.textContent === '最近合成前端')?.querySelector('.diag-row__value')?.textContent; return typeof value === 'string' && value.startsWith('mili-v2') })()`,
      '真实离线合成诊断 mili-v2',
      120_000,
    )
  } catch (error) {
    const diagnostic = await cdp.evaluate(`(() => ({
      play: document.querySelector('.play-btn')?.getAttribute('aria-label') ?? null,
      rows: Array.from(document.querySelectorAll('.diag-row')).map((row) => [row.querySelector('.diag-row__label')?.textContent, row.querySelector('.diag-row__value')?.textContent]),
      body: document.body.innerText.slice(-1800),
    }))()`)
    const pageErrors = cdp.events
      .filter((event) => event.method === 'Runtime.exceptionThrown')
      .map((event) => event.params?.exceptionDetails?.exception?.description ?? 'unknown')
    throw new Error(`${error.message}\n${JSON.stringify({ diagnostic, pageErrors }, null, 2)}`)
  }
  await sleep(2_000)
  const state = await cdp.evaluate(`(() => {
    const play = document.querySelector('.play-btn')
    let highlighted = 0
    for (const frame of Array.from(document.querySelectorAll('iframe'))) {
      try { highlighted += frame.contentDocument.querySelectorAll('.tts-active').length } catch {}
    }
    const value = (label) => Array.from(document.querySelectorAll('.diag-row')).find(row => row.querySelector('.diag-row__label')?.textContent === label)?.querySelector('.diag-row__value')?.textContent ?? null
    return { label: play?.getAttribute('aria-label') ?? null, highlighted, engine: value('引擎'), voice: value('音色'), pack: value('音色包'), frontend: value('最近合成前端') }
  })()`)
  const errors = cdp.events
    .filter((event) => event.method === 'Runtime.exceptionThrown')
    .map((event) => event.params?.exceptionDetails?.exception?.description ?? 'unknown')
  console.log(JSON.stringify({ miliSmoke: state, pageErrors: errors }, null, 2))
  if (errors.length) throw new Error(`页面出现 ${errors.length} 个未捕获异常`)
  if (!state.highlighted) throw new Error('朗读开始后没有正文高亮')
  if (state.engine !== '离线 AI') throw new Error(`实际朗读引擎异常：${state.engine}`)
  if (state.voice !== '林溪') throw new Error(`默认音色不是林溪：${state.voice}`)
  if (!state.frontend?.startsWith('mili-v2')) throw new Error(`前端诊断异常：${state.frontend}`)
  await cdp.evaluate(`document.querySelector('.play-btn').click()`)

  // 手动切到苏晴会加载另一个 FiLM 适配器；确认仍能离线朗读，再切回默认林溪。
  await cdp.evaluate(
    `Array.from(document.querySelectorAll('.tabs .tab')).find(b => b.textContent.includes('音色'))?.click()`,
  )
  await waitForExpression(cdp, `Boolean(${cardSel})`, '切回音色页', 15_000)
  await clickVoiceChip('苏晴')
  await waitForExpression(cdp, `${activeChip} === '苏晴'`, '准备切换苏晴音色', 15_000)
  await cdp.evaluate(`document.querySelector('.play-btn')?.click()`)
  await waitForExpression(
    cdp,
    `document.querySelector('.play-btn')?.getAttribute('aria-label') === '暂停朗读'`,
    '切换苏晴后开始朗读',
    60_000,
  )
  await sleep(1_200)
  if (
    (await cdp.evaluate(
      `document.querySelector('.play-btn')?.getAttribute('aria-label')`,
    )) !== '暂停朗读'
  ) {
    throw new Error('切换到苏晴后朗读中断')
  }
  await cdp.evaluate(`document.querySelector('.play-btn')?.click()`)
  await clickVoiceChip('林溪')
  await waitForExpression(cdp, `${activeChip} === '林溪'`, '朗读后切回林溪', 15_000)
  console.log('手动切换到苏晴可正常朗读，再切回默认林溪')

  // 中英混读 + 英文离线路由：同一 mili 音色包直接合成英文段落与中英混排，
  // 不依赖 Kristin 或系统英文语音。用粘贴朗读塞入一段英中混合文本验证。
  await cdp.send('Page.navigate', { url: `${ORIGIN}/?lab=1` })
  await waitForExpression(
    cdp,
    `Boolean(Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === '粘贴朗读'))`,
    '书架页粘贴朗读',
    60_000,
  )
  await cdp.evaluate(
    `Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === '粘贴朗读').click()`,
  )
  await waitForExpression(
    cdp,
    `Boolean(document.querySelector('#paste-listen-text'))`,
    '粘贴朗读输入框',
    30_000,
  )
  await cdp.evaluate(`(() => {
    const area = document.querySelector('#paste-listen-text')
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
    setter.call(area, 'Offline English playback should use the same voice pack without any extra download. The quick brown fox jumps over the lazy dog and keeps running through the quiet valley. 这个 audio pipeline 的 latency 非常低。')
    area.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  await cdp.evaluate(`document.querySelector('.paste-sheet__btn--primary').click()`)
  await waitForExpression(
    cdp,
    `Boolean(document.querySelector('.play-btn:not([disabled])')) || document.querySelector('.play-btn')?.getAttribute('aria-label') === '暂停朗读'`,
    '粘贴朗读阅读器',
    120_000,
  )
  await waitForExpression(
    cdp,
    `Boolean(document.querySelector('[aria-label="阅读设置"]'))`,
    '粘贴朗读阅读设置入口',
    60_000,
  )
  await cdp.evaluate(`document.querySelector('[aria-label="阅读设置"]')?.click()`)
  await waitForExpression(
    cdp,
    `Boolean(Array.from(document.querySelectorAll('.tabs .tab')).find(b => b.textContent.includes('高级')))`,
    '粘贴朗读设置面板',
    30_000,
  )
  await cdp.evaluate(
    `Array.from(document.querySelectorAll('.tabs .tab')).find(b => b.textContent.includes('高级')).click()`,
  )
  await waitForExpression(
    cdp,
    `Boolean(Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === '展开'))`,
    '粘贴朗读诊断展开',
    30_000,
  )
  await cdp.evaluate(
    `Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === '展开').click()`,
  )
  const diagSnapshot = `(() => {
    const rows = Array.from(document.querySelectorAll('.diag-row')).map(row => [
      row.querySelector('.diag-row__label')?.textContent ?? null,
      row.querySelector('.diag-row__value')?.textContent ?? null,
    ])
    const value = (label) => rows.find(([name]) => name === label)?.[1] ?? null
    return {
      play: document.querySelector('.play-btn')?.getAttribute('aria-label') ?? null,
      engine: value('引擎'),
      voice: value('音色'),
      frontend: value('最近合成前端'),
      englishVoice: value('英文音色'),
      englishSynth: value('英文合成'),
    }
  })()`
  const notPlaying = await cdp.evaluate(diagSnapshot)
  if (notPlaying.play !== '暂停朗读') {
    await cdp.evaluate(`document.querySelector('.play-btn')?.click()`)
  }
  try {
    await waitForExpression(
      cdp,
      `(() => {
        const snap = ${diagSnapshot}
        const count = Number.parseInt(snap.englishSynth ?? '', 10)
        return (
          typeof snap.frontend === 'string' &&
          snap.frontend.startsWith('mili-v2') &&
          Number.isFinite(count) &&
          count >= 1
        )
      })()`,
      '英文离线合成诊断（mili-v2 + 英文合成 ≥1）',
      120_000,
    )
  } catch (error) {
    const diagnostic = await cdp.evaluate(diagSnapshot)
    const pageErrors = cdp.events
      .filter((event) => event.method === 'Runtime.exceptionThrown')
      .map((event) => event.params?.exceptionDetails?.exception?.description ?? 'unknown')
    throw new Error(`${error.message}\n${JSON.stringify({ diagnostic, pageErrors }, null, 2)}`)
  }
  const bilingual = await cdp.evaluate(diagSnapshot)
  console.log(JSON.stringify({ miliBilingual: bilingual }, null, 2))
  if (bilingual.engine !== '离线 AI') {
    throw new Error(`英文段落没有走离线 AI 音色：${bilingual.engine}`)
  }
  if (bilingual.voice !== '林溪') throw new Error(`英文段落音色异常：${bilingual.voice}`)
  if (!bilingual.englishVoice?.startsWith('24.00 kHz')) {
    throw new Error(`英文声线采样率异常：${bilingual.englishVoice}`)
  }
  if (bilingual.play === '暂停朗读') {
    await cdp.evaluate(`document.querySelector('.play-btn')?.click()`)
  }
  console.log('mili 轻量音色：默认选择、下载、朗读、高亮与中英混读全部通过')
}

async function main() {
  await mkdir(OUT_DIR, { recursive: true })
  const profile = join(tmpdir(), `shusheng-ab-${Date.now()}`)
  const vite = await startVite()
  let chrome
  let cdp
  try {
    const started = await startChrome(profile)
    chrome = started.chrome
    const targets = await (
      await fetch(`http://127.0.0.1:${started.port}/json/list`)
    ).json()
    const page = targets.find((item) => item.type === 'page')
    if (!page) throw new Error('Chrome 没有可用的页面 target')
    cdp = await Cdp.connect(page.webSocketDebuggerUrl)
    await cdp.send('Page.enable')
    await cdp.send('Runtime.enable')
    if (process.argv.includes('--smoke')) {
      await smoke(cdp)
      return
    }
    if (process.argv.includes('--phoneme-smoke')) {
      await smoke(cdp)
      return
    }
    if (process.argv.includes('--native-smoke')) {
      await smoke(cdp, { nativeFrontend: true })
      return
    }
    if (process.argv.includes('--mili-smoke')) {
      await miliSmoke(cdp)
      return
    }
    if (process.argv.includes('--melo-smoke')) {
      await smoke(cdp, {
        packName: 'Melo 中英女声',
        voiceId: 'melo-zh',
        voiceLabel: 'Melo 女声',
        expectedFrontend: 'native',
      })
      return
    }
    if (process.argv.includes('--diagnose')) {
      await diagnose(cdp)
      return
    }
    await cdp.send('Page.navigate', { url: HARNESS })

    const deadline = Date.now() + TOTAL_TIMEOUT_MS
    let done = false
    while (Date.now() < deadline) {
      const state = await cdp.evaluate(
        'Boolean(window.__abDone || window.__abError)',
      ).catch(() => false)
      if (state) { done = true; break }
      await sleep(2000)
    }
    if (!done) throw new Error('A/B 评测超时（10 分钟）')

    const error = await cdp.evaluate('window.__abError || null')
    const results = await cdp.evaluate('window.__abResults || null')
    if (error) throw new Error(`浏览器内评测失败：${error}`)
    if (!results) throw new Error('浏览器没有产出评测结果')

    await writeFile(OUT_FILE, `${JSON.stringify(results, null, 2)}\n`, 'utf8')
    console.log(`结果已写入 ${OUT_FILE}`)
    const stats = spawn(process.execPath, ['scripts/ab-stats.mjs'], {
      cwd: ROOT,
      stdio: 'inherit',
    })
    await new Promise((done) => stats.on('exit', done))
    if (stats.exitCode !== 0) throw new Error('A/B 统计分析失败')
    for (const [key, value] of Object.entries(results)) {
      if (key === 'grid' || key === 'samples' || key === 'synthesisAfterRelease') {
        continue
      }
      console.log(`${key}: ${JSON.stringify(value)}`)
    }
    console.log(`synthesisAfterRelease: ${results.synthesisAfterRelease}`)
  } finally {
    cdp?.close()
    await killTree(chrome)
    vite.kill()
    // Chrome can hold a lock on its profile for a moment after taskkill.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await sleep(500)
      try {
        await rm(profile, { recursive: true, force: true })
        break
      } catch {
        // Retry until the lock is released.
      }
    }
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack : error)
  process.exitCode = 1
})
