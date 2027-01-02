# Voice pack notices

The app ships optional TTS packs. Files are downloaded only after the user
starts a pack download, verified against the SHA-256 values in `manifest.json`,
and kept in Cache Storage on the device.

| Pack | Voices | Model source | License |
| :--- | :--- | :--- | :--- |
| mili 轻量 (`mili-zh-suqing`) | 林溪（默认）、苏晴、陆川 | [mili-tts](https://github.com/kevinzhow/mili-tts) v0.3.5 (pure Rust ZH-EN frontend + yomi + 4.5M acoustic trunk + three 126 KiB FiLM voice adapters, 24 kHz, Q8_0/Q4_1 GGUF) | Apache-2.0 (code, weights and voices; see `mili-zh-suqing/LICENSE` and `NOTICE`) |
| 山岚 (`matcha-icefall-zh-baker`) | 山岚 | [sherpa-onnx tts-models](https://github.com/k2-fsa/sherpa-onnx/releases/tag/tts-models) (Matcha Baker + Vocos 22.05 kHz) | **Non-commercial only** (Baker dataset) |
| Melo 中英女声 (`vits-melo-zh-en`) | Melo 女声 | [sherpa-onnx Melo conversion](https://huggingface.co/csukuangfj/vits-melo-tts-zh_en) (44.1 kHz, official int8) | MIT ([MeloTTS license](https://github.com/myshell-ai/MeloTTS/blob/main/LICENSE)) |
| 小雅 (`piper-zh-xiaoya`) | 小雅 | [Piper xiao_ya medium](https://huggingface.co/rhasspy/piper-voices/tree/main/zh/zh_CN/xiao_ya/medium) | **Non-commercial only** (BZNSYP / DataBaker dataset); Piper repo MIT |
| 初晴 (`piper-zh-chaowen`) | 初晴 | [Piper chaowen medium](https://huggingface.co/rhasspy/piper-voices/tree/main/zh/zh_CN/chaowen/medium) (2026-11 retrain from the hifi_tts_92 base; local ONNX metadata restore for sherpa-onnx) | CC0 dataset + MIT model repository; Hi-Fi TTS base CC BY 4.0 |
| AISHELL-3 精选 (`piper-zh-aishell3`) | 青禾、照月、松涛、远川 | [Piper AISHELL-3 conversion](https://huggingface.co/writeAPoemForYou/piper-voices-zh-AISHELL-3) | Apache-2.0 (AISHELL-3 data and model) + MIT frontend |
| Hojo 双语 (`hojo-light`) | 岚一、岚二 + 13 English voices | [Hojo-TTS-Light-40M](https://huggingface.co/HojoAI/Hojo-TTS-Light-40M) | Apache-2.0. The mobile int8 LM is the community quantisation [`nocmt/Hojo-TTS-Light-40M-INT8`](https://huggingface.co/nocmt/Hojo-TTS-Light-40M-INT8); decoder and FineLocal stay fp32. |
| English · Kristin (`piper-en-kristin`) | Kristin | [Piper Kristin medium](https://brycebeattie.com/files/tts/) | Public-domain LibriVox recordings; CMUDict (BSD-2-Clause) lexicon; Piper repo MIT |
| 绿豆 TTS (`lvdou-zh-89kb`) | 绿豆 | [lvdou-tts](https://github.com/di404/lvdou-tts) (89 KB LVD2 voice + about 49 KB dictionary-backed pinyin G2P, 24 kHz) | **Non-commercial only** (BZNSYP corpus for both voice and G2P models; engine code MIT; see `lvdou-zh-89kb/NOTICE`) |

The Piper Chinese frontend (`lexicon.txt`, `tokens.txt`, `phone.fst`,
`date.fst`, `number.fst`) comes from the MIT-licensed `rhasspy/piper-voices`
repository. AISHELL-3 training data: https://www.openslr.org/93/. BZNSYP
licensing terms: https://www.data-baker.com/data/index/TNtts/.

Melo uses its own lexicon and tokens. English words absent from that lexicon
are not guaranteed to be pronounced; 山岚's curated pronunciation overlay is
not applied to Melo or other VITS packs. Its ONNX model is shipped as two
verified parts below GitHub's 50 MB warning threshold and reassembled in worker
memory before being loaded by sherpa-onnx.

The Hojo browser runtime is a local JavaScript port of the upstream inference
code. It runs on [ONNX Runtime Web](https://github.com/microsoft/onnxruntime)
(MIT), served from `../hojo/runtime/`; see the upstream project for the full
notice set. The non-commercial restriction of 山岚 and 小雅 is a product
boundary, not an implementation detail.

The mili light pack ships the upstream v0.3.5 demo build (`mili/runtime/mili-simd.wasm`
+ `mili-glue.js`, and `mili-zh-suqing/{yomi,trunk,linxi.film,suqing.film,luchuan.film}.gguf`).
The GGUF weights are the frozen v0.3.0 trunk, v0.3.1 FiLM adapters and yomi model
(unchanged through v0.3.5); v0.3.3–v0.3.5 refresh the WASM frontend with runtime
user dictionaries, pronunciation fixes (`长按`, `落下`, `codex`) and optional web
singing/rap features that the reader does not enable. Upstream v0.3.6–v0.3.7 only
change singing mode while keeping Speak bit-exact and all GGUF weights unchanged,
so the reader keeps the v0.3.5 runtime. Code, weights and the three
voices (Linxi default, Suqing, Luchuan) are Apache-2.0;
upstream credits jieba-rs, pinyin-data / phrase-pinyin-data, OpenCC, AISHELL-3,
chibi-tts and Qwen3-TTS (see the pack's NOTICE). mili's v0.3.x zh-en-l1-1 trunk
is bilingual: each voice's FiLM adapter synthesizes Chinese, English and
Chinese-English code-switching offline.

绿豆 TTS runs on two tiny upstream WASM modules (`lvdou/runtime/lvdou.wasm` and
`g2p.wasm`, MIT, downloaded once and cached with the shared runtime scheme) and
the worker adapts upstream `web/js/engine.js` (MIT); details are in
[`../lvdou/NOTICE.md`](../lvdou/NOTICE.md). Its G2P model is its own ~49 KB
dictionary-backed `.zg2u` network, so the app's curated pronunciation overlay
does not apply to this pack. Like 山岚 and 小雅, its models are non-commercial
and it is Chinese-only.

The Sherpa-onnx WASM runtime and detailed attributions are documented in
[`../sherpa/NOTICE.md`](../sherpa/NOTICE.md).
