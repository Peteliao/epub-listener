#!/usr/bin/env node
// Generate a self-contained listening page for P0+P1 acceptance. Each sample
// is synthesised with the REAL Matcha WASM using the production Worker G2P
// frontend (so A1/A2/B1/A3 fixes are actually heard), loudness-normalised and
// written as a WAV next to an offline HTML player with per-line notes.
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createContext, runInContext } from 'node:vm'
import { join } from 'node:path'
import { ROOT } from './lib/reading.mjs'
import { createMatchaSynth } from './lib/matchaSynth.mjs'
import { normalizeLoudness, writeWav } from './lib/wav.mjs'
import { loadFrontendSpeech, prepareFrontendSpeechText } from './lib/frontendSpeech.mjs'

const OUT = join(ROOT, 'scripts', 'out', 'acceptance')
mkdirSync(OUT, { recursive: true })

// ---- Production Worker G2P, loaded from the exact shipped source ----------
const workerSrc = readFileSync(join(ROOT, 'public/workers/sherpa-tts.worker.js'), 'utf8')
const lexicon =
  readFileSync(join(ROOT, 'public/models/matcha-icefall-zh-baker/lexicon.v3.txt'), 'utf8') +
  '\n' +
  readFileSync(join(ROOT, 'src/core/tts/polyphones.v1.txt'), 'utf8')
const tokensText = readFileSync(join(ROOT, 'public/models/matcha-icefall-zh-baker/tokens.txt'), 'utf8')

const ctx = createContext({ self: {}, TextDecoder, TextEncoder })
runInContext(workerSrc, ctx)
ctx.lex = lexicon
ctx.tok = tokensText
const frontend = runInContext('createMatchaFrontend(lex, tok)', ctx)
if (!frontend) throw new Error('createMatchaFrontend 失败')

// Mirror the production ReaderController→Highlighter→Driver→Worker text path:
// normalizeSpeechText({expandAllNumbers:true}) -> planSpeechPhrasing ->
// preparePronunciationText -> Worker G2P. The first step is what makes 12个时辰
// read 十二个时辰 on a real device (the Worker digit fallback is only a safety
// net for unexpanded text).
const speech = await loadFrontendSpeech()
function prepare(text) {
  const normalized = speech.normalizeSpeechText(text, { expandAllNumbers: true })
  const planned = speech.planSpeechPhrasing(normalized)
  const protectedWords = speech.overlayProtectedWords(
    readFileSync(join(ROOT, 'src/core/tts/polyphones.v1.txt'), 'utf8'),
  )
  return speech.preparePronunciationText(planned, protectedWords)
}

function tokensFor(text) {
  const prepared = prepare(text)
  ctx.input = prepared
  ctx.fe = frontend
  const result = runInContext(
    'matchaTextToTokens(input, fe, { degrade: true })', ctx,
  )
  if (!result || !result.supported) {
    throw new Error(`G2P 不支持「${text}」: ${result?.reason}`)
  }
  return { tokens: result.tokens, prepared }
}

// ---- Acceptance samples ----------------------------------------------------
// group, id, text, expected reading note. Text goes through the production G2P.
const SAMPLES = [
  { group: 'A1+A2 · 谁的/谁都不再退出', id: 'a1-sheide', text: '这是谁的书？谁都知道这件事。', note: '“谁”读 shui2，不再 invalid-lexicon-entry、不切系统语音' },
  { group: 'A1+A2 · 七字整词', id: 'a1-renshi', text: '人生自古谁无死，鹿死谁手终成空。', note: '两条含 shei2 的整词行已修，逐字正常解析' },
  { group: 'A2 · 生僻字句级跳过', id: 'a2-rare', text: '这是一本关于䈁的古书，我们继续读下去。', note: '“䈁”暂不认识被跳过并提示，其余照常出声、不整本退出' },

  { group: 'B1 · 助词地读 de', id: 'b1-de-adv', text: '她悄悄地上楼，勇敢地面对，坚定地点头。', note: '悄悄/勇敢/坚定 + 地 → de（曾误读 di4，且被整词“地面/地点”劫持）' },
  { group: 'B1 · 助词地读 de（叠词+动词）', id: 'b1-de-adv2', text: '慢慢地下山，优雅地步入，温柔地带她走。', note: '慢慢/优雅/温柔 + 地 → de；下山/步入/带 是动词不被误判' },
  { group: 'B1 · 名词地读 di4', id: 'b1-di-noun', text: '天地之间，地上万物，占地为王，晋地与鲁地。', note: '天地/地上/占地/晋地/鲁地 → di4' },
  { group: 'B1 · 独立地仍正确', id: 'b1-di-plain', text: '地面很平，这个地方很安静。', note: '无状语前缀时“地面/地方”整词仍读 di4' },

  { group: 'A3 · 年份与编号', id: 'a3-year', text: '第3章开始了，1973年的春天，第1部。', note: '第三章 / 一九七三年 / 第一部（expandAllNumbers 已开）' },
  { group: 'A3 · 量词整数', id: 'a3-measure', text: '一天有12个时辰，这里有720课要学。', note: '十二个时辰 / 七百二十课（不再逐位念成“一二个时辰”）' },
  { group: 'A3 · 脚注与邮编', id: 'a3-footnote', text: '脚注（1）说，邮编266100，价格是3.14元。', note: '（一）/ 二六六一零零 / 三点一四；小数规则保持' },

  { group: 'A3 · Worker 数字兜底', id: 'a3-digits', text: '他1973年出生。', note: '即使文本未展开，Worker 逐位直译数字也不回退原生' },
]

const synth = await createMatchaSynth()
const manifest = []
for (const sample of SAMPLES) {
  const { tokens, prepared } = tokensFor(sample.text)
  const result = synth.generate(tokens)
  const pcm = new Float32Array(result.samples)
  const normalized = normalizeLoudness(pcm, result.sampleRate || synth.sampleRate)
  const wavName = `${sample.id}.wav`
  writeWav(join(OUT, wavName), normalized, result.sampleRate || synth.sampleRate)
  const digest = createHash('sha256').update(readFileSync(join(OUT, wavName))).digest('hex').slice(0, 12)
  manifest.push({ ...sample, prepared, tokens, wav: wavName, sha256: digest })
  console.log(`合成 ${sample.id.padEnd(14)} [${tokens.join(' ')}]  <- ${prepared}`)
}
synth.free()

// Group samples preserving first-seen order.
const groups = []
const byName = new Map()
for (const item of manifest) {
  if (!byName.has(item.group)) {
    const g = { name: item.group, items: [] }
    byName.set(item.group, g)
    groups.push(g)
  }
  byName.get(item.group).items.push(item)
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const rows = groups.map((g) => `
  <section>
    <h2>${esc(g.name)}</h2>
    ${g.items.map((it) => `
    <div class="row">
      <button data-wav="${esc(it.wav)}" title="播放/暂停">▶</button>
      <div class="body">
        <div class="text">${esc(it.text)}</div>
        <div class="meta">送入合成：${esc(it.prepared)}</div>
        <div class="meta">音素：${esc(it.tokens.join(' '))} · WAV ${esc(it.sha256)}</div>
        <div class="note">${esc(it.note)}</div>
      </div>
    </div>`).join('\n')}
  </section>`).join('\n')

const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>山岚 v0.5.0 · P0+P1 真机试听样本</title>
<style>
  :root { color-scheme: light dark; }
  body { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; margin: 0 auto; max-width: 900px; padding: 24px 18px 80px; line-height: 1.5; }
  h1 { font-size: 22px; margin: 0 0 4px; }
  .lead { opacity: .75; font-size: 14px; margin-bottom: 24px; }
  section { margin-top: 28px; }
  h2 { font-size: 15px; margin: 0 0 10px; padding-bottom: 6px; border-bottom: 1px solid #8884; }
  .row { display: flex; gap: 12px; padding: 12px 0; border-bottom: 1px solid #8883; align-items: flex-start; }
  button { flex: 0 0 40px; width: 40px; height: 40px; border-radius: 50%; border: 1px solid #8886; background: #4f8cff; color: #fff; font-size: 16px; cursor: pointer; }
  button.playing { background: #e0483a; }
  .body { flex: 1; min-width: 0; }
  .text { font-size: 17px; font-weight: 600; }
  .meta { font-size: 12px; opacity: .7; margin-top: 3px; font-family: ui-monospace, monospace; word-break: break-all; }
  .note { font-size: 13px; margin-top: 5px; opacity: .9; }
  .hint { position: fixed; bottom: 0; left: 0; right: 0; background: #000c; color: #fff; font-size: 12px; text-align: center; padding: 8px; }
</style></head>
<body>
  <h1>山岚 v0.5.0 · P0+P1 试听样本</h1>
  <div class="lead">真实 Matcha WASM 合成 · 走生产 Worker G2P（含全部修复）· 点圆形按钮播放。共 ${manifest.length} 句。</div>
  ${rows}
  <div class="hint">点任意按钮播放；再点停止。若某句听感异常，记下句子与音素行反馈。</div>
  <audio id="player" preload="auto"></audio>
  <script>
    const player = document.getElementById('player')
    let current = null
    document.querySelectorAll('button[data-wav]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const wav = btn.dataset.wav
        if (current === btn && !player.paused) { player.pause(); btn.classList.remove('playing'); current = null; return }
        document.querySelectorAll('button.playing').forEach((b) => b.classList.remove('playing'))
        player.src = wav
        player.currentTime = 0
        current = btn
        btn.classList.add('playing')
        player.play().catch(() => { btn.classList.remove('playing') })
      })
    })
    player.addEventListener('ended', () => {
      document.querySelectorAll('button.playing').forEach((b) => b.classList.remove('playing'))
      current = null
    })
  </script>
</body></html>`

writeFileSync(join(OUT, 'index.html'), html, 'utf8')
writeFileSync(join(OUT, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
console.log(`\n试听页：${join(OUT, 'index.html')}（${manifest.length} 句）`)
