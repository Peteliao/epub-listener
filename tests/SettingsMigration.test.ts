import { beforeEach, describe, expect, it } from 'vitest'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { useSettingsStore } from '../src/stores/settings'
import { DEFAULT_SETTINGS } from '../src/types'

const STORAGE_KEY = 'shusheng.settings.v1'

beforeEach(() => {
  localStorage.clear()
  setActivePinia(createPinia())
})

describe('shusheng.settings.v1 平滑迁移', () => {
  it('旧配置缺少 preferChineseOffline 时取默认开启，其余字段不丢', () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        engine: 'sherpa',
        aiVoiceId: 'shanlan',
        groupSentences: true,
        englishAi: false,
        pausePreset: 'relaxed',
        rate: 1.4,
      }),
    )
    const store = useSettingsStore()
    expect(store.settings.preferChineseOffline).toBe(true)
    expect(store.settings.engine).toBe('sherpa')
    expect(store.settings.englishAi).toBe(false)
    expect(store.settings.pausePreset).toBe('relaxed')
    expect(store.settings.rate).toBe(1.4)
  })

  it('显式关闭的开关在重载后保留', () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ ...DEFAULT_SETTINGS, preferChineseOffline: false }),
    )
    expect(useSettingsStore().settings.preferChineseOffline).toBe(false)
  })

  it('非法值回退到默认值，不写入脏数据', () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ ...DEFAULT_SETTINGS, preferChineseOffline: 'yes' }),
    )
    expect(useSettingsStore().settings.preferChineseOffline).toBe(true)
  })

  it('原生对照默认关闭，旧音素开关迁移到默认 G2P，非法值回退且显式开启可持久化', () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ labPhonemeFrontend: true }))
    const store = useSettingsStore()
    expect(store.settings.labNativeFrontend).toBe(false)
    store.patch({ labNativeFrontend: true })
    expect(store.settings.labNativeFrontend).toBe(true)
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ labNativeFrontend: true }))
    setActivePinia(createPinia())
    expect(useSettingsStore().settings.labNativeFrontend).toBe(true)
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ labNativeFrontend: 'yes' }))
    setActivePinia(createPinia())
    expect(useSettingsStore().settings.labNativeFrontend).toBe(false)
  })

  it('对话停顿缺省 60ms，越界值收敛到 40–80ms', () => {
    localStorage.clear()
    expect(useSettingsStore().settings.dialogueGapMs).toBe(60)
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, dialogueGapMs: 120 }))
    setActivePinia(createPinia())
    expect(useSettingsStore().settings.dialogueGapMs).toBe(80)
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, dialogueGapMs: 5 }))
    setActivePinia(createPinia())
    expect(useSettingsStore().settings.dialogueGapMs).toBe(40)
  })

  it('旧默认音色「苏晴」首次加载迁移为「林溪」，之后再选苏晴会保留', async () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ ...DEFAULT_SETTINGS, aiVoiceId: 'mili-suqing' }),
    )
    const store = useSettingsStore()
    expect(store.settings.aiVoiceId).toBe('mili-linxi')
    store.patch({ aiVoiceId: 'mili-suqing' })
    await nextTick()
    setActivePinia(createPinia())
    expect(useSettingsStore().settings.aiVoiceId).toBe('mili-suqing')
  })

  it('未保存过设置的新环境直接使用新默认音色，且之后可选择其它音色', () => {
    localStorage.clear()
    setActivePinia(createPinia())
    expect(useSettingsStore().settings.aiVoiceId).toBe('mili-linxi')
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ ...DEFAULT_SETTINGS, aiVoiceId: 'mili-luchuan' }),
    )
    setActivePinia(createPinia())
    expect(useSettingsStore().settings.aiVoiceId).toBe('mili-luchuan')
  })

  it('patch 与 reset 都经过 sanitize，开关可逆', () => {
    const store = useSettingsStore()
    expect(store.settings.preferChineseOffline).toBe(true)
    store.patch({ preferChineseOffline: false })
    expect(store.settings.preferChineseOffline).toBe(false)
    store.reset()
    expect(store.settings.preferChineseOffline).toBe(true)
  })
})
