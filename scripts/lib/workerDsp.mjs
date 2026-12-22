// Dev-only: load the production Worker's audio DSP inside a node:vm sandbox,
// so lab harnesses measure the exact code the app runs instead of a copy.
//
// The sandbox denies every side channel (postMessage / Module / importScripts)
// and exposes only the pure DSP functions.
import { readFileSync } from 'node:fs'
import { createContext, runInContext } from 'node:vm'
import { resolve } from 'node:path'
import { ROOT } from './reading.mjs'

export const WORKER_PATH = 'public/workers/sherpa-tts.worker.js'

export function loadWorkerDsp(source) {
  const denied = (what) => () => {
    throw new Error('worker 不得' + what)
  }
  const self = {
    postMessage: denied('向外发送消息'),
    onmessage: () => {},
    Module: denied('加载模型'),
    createOfflineTts: denied('创建 TTS 实例'),
    crypto: {
      getRandomValues: (view) => view,
      subtle: { digest: async () => new ArrayBuffer(32) },
    },
  }
  const context = createContext({
    self,
    importScripts: denied(' importScripts'),
    URL,
    Error,
    TextDecoder,
    TextEncoder,
    Uint8Array,
    Float32Array,
    ArrayBuffer,
    performance: { now: () => 0 },
    caches: { open: async () => ({ match: async () => undefined }) },
  })
  const code = source ?? readFileSync(resolve(ROOT, WORKER_PATH), 'utf8')
  runInContext(code, context)
  return {
    enhancePcm: runInContext('enhancePcm', context),
    trimForSeamlessJoin: runInContext('trimForSeamlessJoin', context),
  }
}
