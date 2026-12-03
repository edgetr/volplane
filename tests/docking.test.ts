import { describe, expect, it, vi } from 'vitest'
import { askDock, dockOffsets, startDocking, type Box } from '../src/renderer/docking'

describe('Ask AI’s room', () => {
  it('is a column of what the mail spares, narrowing to 340px before it becomes a sheet', () => {
    expect(askDock(600)).toEqual({ dock: 'column', width: 420 })
    expect(askDock(420)).toEqual({ dock: 'column', width: 420 })
    // Just under the room for the full column: a narrower one, never a change of the mail.
    expect(askDock(396)).toEqual({ dock: 'column', width: 396 })
    expect(askDock(340.6)).toEqual({ dock: 'column', width: 340 })
    expect(askDock(339)).toEqual({ dock: 'sheet' })
    expect(askDock(-200)).toEqual({ dock: 'sheet' })
  })
})

// Where each layer ends up, as a box from its bottom offset and height.
const above = (height: number, bottom: number, size: number) => ({
  top: height - bottom - size,
  bottom: height - bottom
})
const clear = (a: { top: number; bottom: number }, b: { top: number; bottom: number }) =>
  a.bottom <= b.top || a.top >= b.bottom

describe('docking beside the reply bar', () => {
  it('leaves toasts where they rest when the bar is beside them', () => {
    const bar: Box = { left: 297, right: 1053, top: 676, bottom: 724 }
    expect(dockOffsets({ height: 740 }, bar, { left: 1164, right: 1364, height: 40 })).toEqual({})
  })

  it('keeps toasts at the bottom edge unless the bar is there, then just above it', () => {
    const toasts = { left: 400, right: 600, height: 40 }
    const short: Box = { left: 147, right: 903, top: 527, bottom: 575 }
    expect(dockOffsets({ height: 740 }, short, toasts).toastBottom).toBe(22)
    for (const top of [676, 640, 600]) {
      const bar: Box = { left: 147, right: 903, top, bottom: top + 48 }
      const bottom = dockOffsets({ height: 740 }, bar, toasts).toastBottom!
      expect(clear(above(740, bottom, 40), bar)).toBe(true)
    }
    // An empty stack plans for its first toast.
    const stuck: Box = { left: 147, right: 903, top: 676, bottom: 724 }
    expect(dockOffsets({ height: 740 }, stuck, { left: 500, right: 500, height: 0 })).toEqual({
      toastBottom: 72
    })
  })

  it('follows the bar as the conversation scrolls and clears when it goes', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    )
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 740 })
    document.body.innerHTML = `
      <div class="reader-scroll"><section class="reader"><div class="quick-reply"></div></section></div>
      <div class="toasts"></div>`
    let top = 527
    const bar = document.querySelector('.quick-reply')!
    bar.getBoundingClientRect = () => ({ left: 147, right: 903, top, bottom: top + 48 }) as DOMRect
    const toasts = document.querySelector<HTMLElement>('.toasts')!
    toasts.getBoundingClientRect = () => ({ left: 400, right: 600, top: 678, bottom: 718 }) as DOMRect
    Object.defineProperty(toasts, 'offsetHeight', { value: 40 })
    const root = document.documentElement.style
    startDocking()
    expect(root.getPropertyValue('--toast-bottom')).toBe('22px')
    top = 676
    document.querySelector('.reader-scroll')!.dispatchEvent(new Event('scroll'))
    expect(root.getPropertyValue('--toast-bottom')).toBe('72px')
    bar.remove()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(root.getPropertyValue('--toast-bottom')).toBe('')
  })

  it('treats the reply box docked in the bar’s place as the bar, following it as it opens, grows and closes', async () => {
    const observers: { callback: () => void; observed: Set<Element> }[] = []
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observed = new Set<Element>()
        constructor(public callback: () => void) {
          observers.push(this)
        }
        observe(element: Element) {
          this.observed.add(element)
        }
        unobserve(element: Element) {
          this.observed.delete(element)
        }
        disconnect() {}
      }
    )
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 740 })
    document.body.innerHTML = `
      <div class="reader-scroll"><section class="reader"><div class="quick-reply"></div></section></div>
      <div class="toasts"></div>`
    const reader = document.querySelector('.reader')!
    const quick = document.querySelector('.quick-reply')!
    quick.getBoundingClientRect = () => ({ left: 147, right: 903, top: 676, bottom: 724 }) as DOMRect
    const toasts = document.querySelector<HTMLElement>('.toasts')!
    toasts.getBoundingClientRect = () => ({ left: 400, right: 600, top: 678, bottom: 718 }) as DOMRect
    Object.defineProperty(toasts, 'offsetHeight', { value: 40 })
    const root = document.documentElement.style
    startDocking()
    expect(root.getPropertyValue('--toast-bottom')).toBe('72px')

    // R on the conversation: the reply box opens in the bar's place.
    quick.remove()
    const composer = document.createElement('section')
    composer.className = 'composer'
    reader.append(composer)
    let top = 552
    composer.getBoundingClientRect = () => ({ left: 147, right: 903, top, bottom: 724 }) as DOMRect
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(root.getPropertyValue('--toast-bottom')).toBe(`${740 - 552 + 8}px`)
    expect(observers[0]!.observed.has(composer)).toBe(true)

    // Typing grows the box without any scroll.
    top = 500
    observers[0]!.callback()
    expect(root.getPropertyValue('--toast-bottom')).toBe(`${740 - 500 + 8}px`)

    // A popped-out or new-message composer outside the reader is not the bar.
    composer.remove()
    const layer = document.createElement('div')
    layer.className = 'compose-layer'
    layer.append(composer)
    document.body.append(layer)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(root.getPropertyValue('--toast-bottom')).toBe('')
  })
})
