// Compatibility entry point for the dev audio DSP loader.
//
// The implementation lives in workerDsp.mjs: it executes the shipped
// public/workers/sherpa-tts.worker.js inside node:vm, so enhancePcm here is
// always the production function and no DSP constant is copied.
export { WORKER_PATH, loadWorkerDsp as loadWorkerAudio } from './workerDsp.mjs'
