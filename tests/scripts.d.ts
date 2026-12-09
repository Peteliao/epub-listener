declare module '*.mjs' {
  export interface AbGroup {
    label: string
    values: number[]
  }

  export interface AbAnalysis {
    metric: string
    direction: 'lower' | 'none'
    summary: Array<{
      label: string
      n: number
      mean: number
      std: number
      ci95: [number, number]
    }>
    F: number
    etaSquared: number
    permutationP: number
    permutations: number
    significant: boolean
    best: string | null
    conclusion: string
  }

  export function analyse(
    label: string,
    groups: AbGroup[],
    seed?: number,
    direction?: 'lower' | 'none',
  ): AbAnalysis

  export interface WorkerAudio {
    [key: string]: any
    enhancePcm: (input: Float32Array, rate: number, volume?: number) => Float32Array
    trimForSeamlessJoin: (input: Float32Array, rate: number) => Float32Array
    SEAMLESS_FADE_MS: number
    UTTERANCE_RESET_GAP_MS: number
    TRIM_THRESHOLD: number
  }
  export function loadWorkerAudio(): WorkerAudio
  export function traceEnhancePcm(
    input: Float32Array,
    rate: number,
    volume?: number,
    worker?: WorkerAudio,
  ): { samples: Float32Array; trace: Record<string, any> }
  export function seamlessTrimOffsets(
    original: Float32Array,
    trimmed: Float32Array,
  ): { from: number; to: number }
}
