# 绿豆 TTS 运行时说明

- 引擎：[di404/lvdou-tts](https://github.com/di404/lvdou-tts)，源码与文档采用 MIT 许可证（Copyright (c) 2026-2027 di404），全文见同目录 `LICENSE`。
- `runtime/lvdou.wasm`（16,114 字节）：由上游 `src/lvdou.cpp` 与 `src/wasm_shim.h` 编译的 WASM 模块，负责“拼音 → 24 kHz 波形”的推理。上游 `web/lvdou.wasm` 原样引入，未做修改。
- `runtime/g2p.wasm`（16,080 字节）：汉字转拼音 WASM 模块，源自同一作者的 [di404/zhima-tts](https://github.com/di404/zhima-tts)（源码同为 MIT）；上游 `web/g2p.wasm`（lvdou-tts commit `385eb2d`，2027-01-01 19:17，修复多音字误判、哈希碰撞与变调规则）原样引入，未做修改。
- `public/workers/lvdou-tts.worker.js`：改编自上游 `web/js/engine.js` 的推理封装（MIT），改为书声的 Worker 协议，接入模型缓存校验、任务取消与播放管线。
- 语音模型 `models/lvdou-zh-89kb/lvdou.lvd` 与拼音模型 `models/lvdou-zh-89kb/g2p.zg2u` 不属于 MIT 授权范围，**仅限非商业使用**，详见 [`../models/lvdou-zh-89kb/NOTICE`](../models/lvdou-zh-89kb/NOTICE)。

模型文件位于 `public/models/lvdou-zh-89kb/`，运行时文件位于 `public/lvdou/runtime/`；
用户在应用内点击下载后才会拉取，按 `models/manifest.json` 校验字节数与 SHA-256，
并分别缓存在 `shusheng-tts-model-*` 与 `shusheng-tts-runtime-*` 缓存中。

上游来源（2027-01-01 抓取）：

- https://github.com/di404/lvdou-tts （commit `385eb2d`，2027-01-01 19:17）
- https://github.com/di404/zhima-tts （commit `2a0896a`，G2P 原型来源）
