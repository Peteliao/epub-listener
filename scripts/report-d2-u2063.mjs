#!/usr/bin/env node
// D2 (data only): generate a 20-sentence A/B listening pack for U+2063 (long-
// clause micro-gap). "with" keeps planSpeechPhrasing's U+2063; "without"
// removes it. Threshold constants (LONG_CLAUSE_MIN_CHARS etc.) are NOT changed.
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createContext, runInContext } from 'node:vm'
import { join, resolve } from 'node:path'
import { ROOT } from './lib/reading.mjs'
import { createMatchaSynth } from './lib/matchaSynth.mjs'
import { normalizeLoudness, writeWav } from './lib/wav.mjs'
import { loadFrontendSpeech } from './lib/frontendSpeech.mjs'

const OUT = resolve(ROOT, 'scripts/out/acceptance/u2063')
mkdirSync(OUT, { recursive: true })

const SENTENCES = [
  '他轻轻地推开门之后看见了桌子上放着的一封信。',
  '我昨天晚上读完了这本小说以后久久不能睡着。',
  '她认真地检查过了所有的文件然后才离开了办公室。',
  '当他走到了门口的时候才发现钥匙忘在了桌上。',
  '院子里的花开过了又谢了可是香气还留在空气里。',
  '他说完了这句话就转身走了出去没有再回头。',
  '看过了所有的资料之后我们终于明白了事情的真相。',
  '风吹过了树林又吹过了草地带来了远处的花香。',
  '她想了好久终于想明白了这个困扰了她很久的问题。',
  '雨停了以后太阳出来了天空变得格外晴朗。',
  '他吃完了饭就坐在窗边看着外面的行人来来往往。',
  '这本书我读过了两遍每次都有新的发现和体会。',
  '他们聊了很久说起了过去的事情也谈到了未来。',
  '猫跳上了窗台晒着太阳眯着眼睛睡着了。',
  '她写完了信把它折好放进了信封里准备寄出去。',
  '走过了长长的小巷我们终于来到了那家老书店。',
  '他听完了我说的话沉默了好久然后轻轻地点了点头。',
  '天黑了下来街上的灯一盏一盏地亮了起来。',
  '我把那些旧照片翻了出来看着它们想起了很多往事。',
  '春天来了院子里的树发出了新芽鸟儿也回来了。',
]

// Real Worker G2P + real WASM; mirror production text path.
const workerSrc = readFileSync(join(ROOT, 'public/workers/sherpa-tts.worker.js'), 'utf8')
const lexicon = readFileSync(join(ROOT, 'public/models/matcha-icefall-zh-baker/lexicon.v3.txt'), 'utf8') + '\n' + readFileSync(join(ROOT, 'src/core/tts/polyphones.v1.txt'), 'utf8')
const tokensText = readFileSync(join(ROOT, 'public/models/matcha-icefall-zh-baker/tokens.txt'), 'utf8')
const ctx = createContext({ self: {}, TextDecoder, TextEncoder })
runInContext(workerSrc, ctx)
ctx.lex = lexicon; ctx.tok = tokensText
const fe = runInContext('createMatchaFrontend(lex, tok)', ctx)
const speech = await loadFrontendSpeech()
const synth = await createMatchaSynth()

function tokensFor(text) {
  ctx.input = text; ctx.fe = fe
  const r = runInContext('matchaTextToTokens(input, fe, { degrade: true })', ctx)
  if (!r?.supported) throw new Error(`G2P 失败: ${r?.reason}`)
  return r.tokens
}
function save(name, text) {
  const result = synth.generate(tokensFor(text))
  const pcm = normalizeLoudness(new Float32Array(result.samples), result.sampleRate || synth.sampleRate)
  writeWav(join(OUT, name), pcm, result.sampleRate || synth.sampleRate)
}

const rows = []
for (let i = 0; i < SENTENCES.length; i += 1) {
  const sentence = SENTENCES[i]
  const prepared = speech.normalizeSpeechText(sentence, { expandAllNumbers: true })
  const planned = speech.planSpeechPhrasing(prepared)
  const withGap = planned
  const withoutGap = planned.replaceAll('\u2063', '')
  const id = `d2-${String(i + 1).padStart(2, '0')}`
  save(`${id}-with.wav`, withGap)
  save(`${id}-without.wav`, withoutGap)
  rows.push({
    id,
    text: sentence,
    planned,
    gapCount: Array.from(planned).filter((c) => c === '\u2063').length,
    withWav: `${id}-with.wav`,
    withoutWav: `${id}-without.wav`,
  })
}
synth.free()

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const list = rows.map((r) => `<div class="row"><div class="n">${r.id}</div><div class="b"><div class="t">${esc(r.text)}</div><div class="m">U+2063 ×${r.gapCount}</div><div class="btns"><button data-wav="${r.withWav}">▶ 有气口</button><button data-wav="${r.withoutWav}">▶ 无气口</button></div></div></div>`).join('\n')
const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>D2 · U+2063 有/无对照（20 句）</title><style>body{font-family:system-ui;max-width:880px;margin:0 auto;padding:20px}h1{font-size:20px}.lead{opacity:.7;font-size:13px;margin-bottom:16px}.row{display:flex;gap:12px;padding:10px 0;border-bottom:1px solid #8884}.n{color:#888;font:12px monospace;flex:0 0 52px}.b{flex:1}.t{font-size:15px}.m{font-size:12px;opacity:.6;margin:3px 0}.btns button{margin-right:8px;padding:4px 10px;border-radius:6px;border:1px solid #8886;background:#4f8cff;color:#fff;cursor:pointer}.btns button.playing{background:#e0483a}</style></head><body><h1>D2 · U+2063 长分句气口对照（20 句）</h1><div class="lead">同一句「有气口 vs 无气口」A/B。只出对照，暂不修改 12/6 阈值。听感请记录到 D2 评审表。</div>${list}<audio id="p"></audio><script>const p=document.getElementById('p');let c=null;document.querySelectorAll('button[data-wav]').forEach(b=>b.onclick=()=>{const w=b.dataset.wav;if(c===b&&!p.paused){p.pause();b.classList.remove('playing');c=null;return}document.querySelectorAll('button.playing').forEach(x=>x.classList.remove('playing'));p.src='u2063/'+w;p.currentTime=0;c=b;b.classList.add('playing');p.play().catch(()=>b.classList.remove('playing'))});p.onended=()=>{document.querySelectorAll('button.playing').forEach(x=>x.classList.remove('playing'));c=null}</script></body></html>`
// The HTML lives in acceptance/ and references u2063/ subdir.
writeFileSync(resolve(ROOT, 'scripts/out/acceptance/d2-u2063.html'), html, 'utf8')
writeFileSync(join(OUT, 'manifest.json'), `${JSON.stringify(rows, null, 2)}\n`, 'utf8')
console.log(`D2: ${rows.length} 句 × 2 版生成，气口命中 ${rows.filter((r) => r.gapCount > 0).length} 句`)
console.log(`试听页 scripts/out/acceptance/d2-u2063.html`)
