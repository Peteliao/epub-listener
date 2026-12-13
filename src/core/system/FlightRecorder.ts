const STORAGE_KEY = 'shusheng:flight-recorder:v1'
const MAX_EVENTS = 240
const MAX_DETAIL_KEYS = 24
const MAX_DETAIL_TEXT = 240

export interface FlightRecorderEvent {
  /** Wall-clock time in milliseconds. */
  t: number
  /** Short event kind, e.g. `sink:fallback`. */
  k: string
  /** Compact, JSON-safe detail fields. */
  d?: Record<string, unknown>
}

export interface FlightRecorderContext {
  buildId?: string
}

export interface FailureDescriptor {
  name: string
  message: string
}

function safeStorage(): Storage | null {
  try {
    if (typeof localStorage === 'undefined') return null
    const probe = '__shusheng_flight_probe__'
    localStorage.setItem(probe, '1')
    localStorage.removeItem(probe)
    return localStorage
  } catch {
    return null
  }
}

function compactDetail(
  detail?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!detail) return undefined
  const result: Record<string, unknown> = {}
  let keys = 0
  for (const [key, value] of Object.entries(detail)) {
    if (value === undefined) continue
    if (keys >= MAX_DETAIL_KEYS) break
    keys += 1
    if (typeof value === 'string') {
      result[key] =
        value.length > MAX_DETAIL_TEXT
          ? `${value.slice(0, MAX_DETAIL_TEXT)}…`
          : value
    } else if (typeof value === 'number') {
      result[key] = Number.isFinite(value) ? value : String(value)
    } else if (typeof value === 'boolean' || value === null) {
      result[key] = value
    } else {
      result[key] = String(value)
    }
  }
  return keys > 0 ? result : undefined
}

function isEvent(value: unknown): value is FlightRecorderEvent {
  if (!value || typeof value !== 'object') return false
  const event = value as { t?: unknown; k?: unknown; d?: unknown }
  return (
    typeof event.t === 'number' &&
    Number.isFinite(event.t) &&
    typeof event.k === 'string' &&
    event.k.length > 0 &&
    (event.d === undefined || (event.d !== null && typeof event.d === 'object'))
  )
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, '0')
}

function formatClock(wall: number): string {
  const date = new Date(wall)
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(
    date.getSeconds(),
  )}.${pad(date.getMilliseconds(), 3)}`
}

function formatDateTime(wall: number): string {
  const date = new Date(wall)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(
    date.getDate(),
  )} ${formatClock(wall)}`
}

export function detectDisplayMode(): string {
  try {
    const standalone =
      window.matchMedia('(display-mode: standalone)').matches ||
      (navigator as Navigator & { standalone?: boolean }).standalone === true
    return standalone ? '主屏幕 PWA' : '浏览器标签页'
  } catch {
    return '浏览器'
  }
}

export function isDocumentHidden(): boolean {
  return (
    typeof document !== 'undefined' && document.visibilityState === 'hidden'
  )
}

export function describeFailure(error: unknown): FailureDescriptor {
  if (error && typeof error === 'object') {
    const candidate = error as { name?: unknown; message?: unknown }
    return {
      name:
        typeof candidate.name === 'string' && candidate.name
          ? candidate.name
          : 'Error',
      message:
        typeof candidate.message === 'string' ? candidate.message : String(error),
    }
  }
  return { name: 'Error', message: String(error) }
}

export function describeMediaError(
  error: MediaError | null | undefined,
): { code: number | null; message: string | null } {
  if (!error) return { code: null, message: null }
  return {
    code: typeof error.code === 'number' ? error.code : null,
    message: error.message || null,
  }
}

export class FlightRecorder {
  private events: FlightRecorderEvent[] = []
  private loaded = false
  private flushQueued = false
  private buildId = ''
  private readonly storage: Storage | null
  private readonly sessionStart = Date.now()

  constructor(storage?: Storage | null) {
    this.storage = storage === undefined ? safeStorage() : storage
    this.load()
    this.record('session:start', { mode: detectDisplayMode() })
  }

  setBuildId(buildId: string): void {
    this.buildId = buildId
  }

  record(kind: string, detail?: Record<string, unknown>): void {
    this.load()
    this.events.push({
      t: Date.now(),
      k: kind,
      d: compactDetail(detail),
    })
    while (this.events.length > MAX_EVENTS) this.events.shift()
    this.scheduleFlush()
  }

  snapshot(): FlightRecorderEvent[] {
    this.load()
    return this.events.slice()
  }

  get size(): number {
    this.load()
    return this.events.length
  }

  clear(): void {
    this.loaded = true
    this.events = []
    try {
      this.storage?.removeItem(STORAGE_KEY)
    } catch {
      // Storage may be unavailable in private modes.
    }
  }

  flush(): void {
    if (!this.storage) return
    try {
      this.storage.setItem(STORAGE_KEY, JSON.stringify(this.events))
    } catch {
      // A full or blocked storage must not disturb playback.
    }
  }

  /**
   * D2: share of synthesised requests split into 2+ utterance parts. Pure
   * observer over recorded events — never changes phrasing thresholds.
   */
  multiPartRatio(): { ratio: number; multi: number; total: number } {
    this.load()
    let multi = 0
    let total = 0
    for (const event of this.events) {
      if (event.k !== 'synth:done' || !event.d) continue
      total += 1
      if (Number(event.d.parts ?? 1) >= 2) multi += 1
    }
    return { ratio: total ? multi / total : 0, multi, total }
  }

  formatReport(context: FlightRecorderContext = {}): string {
    this.load()
    const first = this.events[0]?.t ?? this.sessionStart
    const lines: string[] = ['书声 · 断播黑匣子']
    lines.push(`时间: ${formatDateTime(this.sessionStart)}`)
    const buildId = context.buildId ?? this.buildId
    if (buildId) lines.push(`构建: ${buildId}`)
    lines.push(`模式: ${detectDisplayMode()}`)
    if (typeof navigator !== 'undefined') {
      lines.push(`设备: ${navigator.userAgent}`)
    }
    lines.push(`事件: ${this.events.length}/${MAX_EVENTS}`)
    lines.push('')
    for (const event of this.events) {
      const offset = ((event.t - first) / 1000).toFixed(3)
      const detail = event.d ? ` ${JSON.stringify(event.d)}` : ''
      lines.push(`+${offset}s ${formatClock(event.t)} ${event.k}${detail}`)
    }
    return lines.join('\n')
  }

  private load(): void {
    if (this.loaded) return
    this.loaded = true
    if (!this.storage) return
    try {
      const raw = this.storage.getItem(STORAGE_KEY)
      if (!raw) return
      const parsed = JSON.parse(raw) as unknown
      if (!Array.isArray(parsed)) return
      this.events = parsed
        .filter(isEvent)
        .slice(-MAX_EVENTS)
        .map((event) => ({
          t: event.t,
          k: event.k,
          d: compactDetail(event.d),
        }))
    } catch {
      this.events = []
    }
  }

  private scheduleFlush(): void {
    if (!this.storage || this.flushQueued) return
    this.flushQueued = true
    void Promise.resolve().then(() => {
      this.flushQueued = false
      this.flush()
    })
  }
}

export const flightRecorder = new FlightRecorder()
