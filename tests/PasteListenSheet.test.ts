import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick } from 'vue'
import PasteListenSheet from '../src/components/PasteListenSheet.vue'

const apps: Array<{ unmount: () => void }> = []

function mountSheet(open = true) {
  const close = vi.fn()
  const submit = vi.fn()
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp({
    render: () =>
      h(PasteListenSheet, {
        open,
        onClose: close,
        onSubmit: submit,
      }),
  })
  app.mount(host)
  apps.push(app)
  return { close, submit }
}

function button(label: string): HTMLButtonElement {
  const found = Array.from(document.querySelectorAll('button')).find(
    (item) => item.textContent?.trim() === label,
  )
  if (!found) throw new Error(`button not found: ${label}`)
  return found
}

function installClipboard(readText: () => Promise<string>): void {
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { readText },
  })
}

async function flush(): Promise<void> {
  await nextTick()
  await Promise.resolve()
  await nextTick()
}

afterEach(() => {
  for (const app of apps.splice(0)) app.unmount()
  document.body.innerHTML = ''
  delete (navigator as { clipboard?: unknown }).clipboard
})

describe('PasteListenSheet', () => {
  it('reads the clipboard only when its helper button is clicked and submits text', async () => {
    const readText = vi.fn(async () => '第一段。\n第二段。')
    installClipboard(readText)
    const { submit } = mountSheet()
    await flush()
    expect(readText).not.toHaveBeenCalled()

    button('从剪贴板粘贴').click()
    await flush()
    expect(readText).toHaveBeenCalledTimes(1)
    const input = document.querySelector('textarea')!
    expect(input.value).toBe('第一段。\n第二段。')

    button('开始朗读').click()
    expect(submit).toHaveBeenCalledWith('第一段。\n第二段。')
  })

  it('shows a permission error and accepts manual paste into the textarea', async () => {
    installClipboard(vi.fn(async () => Promise.reject(new Error('denied'))))
    const { submit } = mountSheet()
    await flush()

    button('从剪贴板粘贴').click()
    await flush()
    expect(document.body.textContent).toContain('无法读取剪贴板')
    expect(submit).not.toHaveBeenCalled()

    const input = document.querySelector('textarea')!
    input.value = '手动粘贴的内容。'
    input.dispatchEvent(new Event('input'))
    await nextTick()
    button('开始朗读').click()
    expect(submit).toHaveBeenCalledWith('手动粘贴的内容。')
  })

  it('validates empty text and emits close on cancel', async () => {
    const { close, submit } = mountSheet()
    await flush()

    button('开始朗读').click()
    await nextTick()
    expect(submit).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain('请先粘贴要朗读的内容')

    button('取消').click()
    expect(close).toHaveBeenCalledTimes(1)
  })
})
