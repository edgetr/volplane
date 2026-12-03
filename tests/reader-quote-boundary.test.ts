import { EventEmitter } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
const native = vi.hoisted(() => ({
  handlers: new Map<
    string,
    (
      event: unknown,
      input: unknown
    ) => Promise<{ ok: boolean; value?: { token: string; name: string } }>
  >(),
  menus: [] as { enabled: boolean; click: () => void; dismiss: () => void }[],
  openExternal: vi.fn(async () => {})
}))
vi.mock('electron', () => ({
  ipcMain: {
    handle: (id: string, callback: (event: unknown, input: unknown) => Promise<{ ok: boolean }>) =>
      native.handlers.set(id, callback),
    removeHandler: (id: string) => native.handlers.delete(id)
  },
  shell: { openExternal: native.openExternal },
  Menu: {
    buildFromTemplate: (items: { enabled: boolean; click: () => void }[]) => ({
      popup: (options: { callback: () => void }) =>
        native.menus.push({ ...items[0]!, dismiss: options.callback })
    })
  }
}))
import { registerIpc, registerReaderKeys } from '../src/main/ipc'
import type { BrowserWindow } from 'electron'
import type { MailService } from '../src/main/service'

let cleanup = () => {}
afterEach(() => {
  cleanup()
  native.menus.length = 0
  native.openExternal.mockClear()
})
function harness() {
  const main = { url: 'file:///app/index.html', frameTreeNodeId: 1, frames: [] as unknown[] }
  const contents = Object.assign(new EventEmitter(), {
    id: 4,
    mainFrame: main,
    isDestroyed: () => false
  })
  const frame = Object.assign(new EventEmitter(), {
    name: '',
    url: 'about:srcdoc',
    origin: 'null',
    parent: main,
    frameTreeNodeId: 2,
    frameToken: 'document',
    processId: 3,
    detached: false,
    isDestroyed: () => false
  })
  main.frames = [frame]
  const window = { webContents: contents, isDestroyed: () => false } as unknown as BrowserWindow
  let hash = 'original'
  const quote = vi.fn(() => ({ id: 'quoted' })),
    popin = vi.fn(async () => {}),
    compose = vi.fn()
  const service = { readerSource: () => hash, quickQuote: quote } as unknown as MailService
  const owner = { window, rendererUrl: main.url, composerId: undefined as string | undefined }
  cleanup = registerIpc(window, main.url, service, new Map([[contents.id, owner]]), {
    popin,
    popout: async () => {},
    discarded: () => {},
    compose
  })
  const invoke = (method: string, input: unknown) =>
    native.handlers.get(`volplane:${method}`)!({ sender: contents, senderFrame: main }, input)
  const bind = async (id = 'message') => {
    const result = await invoke('bindReader', {
      accountId: 'account',
      threadId: 'thread',
      messageId: id
    })
    expect(result.ok).toBe(true)
    frame.name = result.value!.name
    return result.value!
  }
  const menu = (text = 'Selected İ 😀\nsecond') => {
    contents.emit('context-menu', {}, { frame, selectionText: text })
    return native.menus.at(-1)!
  }
  return {
    frame,
    main,
    contents,
    window,
    owner,
    quote,
    popin,
    compose,
    invoke,
    bind,
    menu,
    changeHash: () => {
      hash = 'changed'
    }
  }
}
it('one native event quotes once, while blank/oversize selection and open composers cannot quote', async () => {
  const h = harness()
  await h.bind()
  for (const value of ['', '  \n', 'a'.repeat(16385)]) {
    const menu = h.menu(value)
    expect(menu.enabled).toBe(false)
    menu.click()
    menu.dismiss()
  }
  expect(h.quote).not.toHaveBeenCalled()
  h.owner.composerId = 'edited-draft'
  expect(h.menu().enabled).toBe(false)
  h.menu().click()
  expect(h.quote).not.toHaveBeenCalled()
  h.owner.composerId = undefined
  const menu = h.menu()
  expect(menu.enabled).toBe(true)
  menu.click()
  menu.click()
  expect(h.quote).toHaveBeenCalledTimes(1)
  expect(h.popin).toHaveBeenCalledTimes(1)
})
it('release, source revision, document navigation, frame replacement and dismissal revoke an event capture', async () => {
  for (const fault of ['release', 'source', 'navigation', 'document', 'dismissal'] as const) {
    const h = harness(),
      binding = await h.bind(),
      menu = h.menu()
    if (fault === 'release') await h.invoke('releaseReader', { token: binding.token })
    if (fault === 'source') h.changeHash()
    if (fault === 'navigation') h.contents.emit('did-start-navigation')
    if (fault === 'document') h.frame.frameToken = 'replacement'
    if (fault === 'dismissal') menu.dismiss()
    menu.click()
    expect(h.quote).not.toHaveBeenCalled()
    cleanup()
  }
})
it('wrong origin/parent/window frame and nested readers cannot gain a native quote action', async () => {
  const h = harness()
  await h.bind()
  for (const fault of ['origin', 'parent', 'url', 'detached', 'duplicate'] as const) {
    h.frame.origin = 'null'
    h.frame.parent = h.main
    h.frame.url = 'about:srcdoc'
    h.frame.detached = false
    h.main.frames = [h.frame]
    if (fault === 'origin') h.frame.origin = 'file://'
    if (fault === 'parent') h.frame.parent = { ...h.main, frameTreeNodeId: 20 }
    if (fault === 'url') h.frame.url = 'https://example.invalid'
    if (fault === 'detached') h.frame.detached = true
    if (fault === 'duplicate') h.main.frames.push({ name: h.frame.name })
    const menu = h.menu()
    expect(menu.enabled).toBe(false)
    menu.click()
  }
  expect(h.quote).not.toHaveBeenCalled()
})
it('source bindings are bounded, main-frame-only and cleared with the owning web contents', async () => {
  const h = harness()
  for (let i = 0; i < 100; i++) await h.bind(`message_${i}`)
  expect(
    (
      await h.invoke('bindReader', {
        accountId: 'account',
        threadId: 'thread',
        messageId: 'overflow'
      })
    ).ok
  ).toBe(false)
  const invalid = await native.handlers.get('volplane:bindReader')!(
    { sender: h.contents, senderFrame: h.frame },
    { accountId: 'account', threadId: 'thread', messageId: 'injected' }
  )
  expect(invalid.ok).toBe(false)
  h.contents.emit('destroyed')
  h.contents.emit('context-menu', {}, { frame: h.frame, selectionText: 'No stale callback' })
  expect(native.menus).toHaveLength(0)
})
it('a mailto link becomes a Volplane message; web links still open in the browser', async () => {
  const h = harness()
  const url = 'mailto:ada@example.test?subject=Agenda'
  expect((await h.invoke('openLink', { url })).ok).toBe(true)
  expect(h.compose).toHaveBeenCalledWith(url, h.window)
  expect(native.openExternal).not.toHaveBeenCalled()
  expect((await h.invoke('openLink', { url: 'https://example.com/agenda' })).ok).toBe(true)
  expect(native.openExternal).toHaveBeenCalledWith('https://example.com/agenda')
  expect(h.compose).toHaveBeenCalledTimes(1)
})
it('held scroll keys in a message body repeat into the reader; other keys still do not', async () => {
  const h = harness()
  await h.bind()
  const sent: unknown[] = []
  const repeats: unknown[] = []
  Object.assign(h.main, {
    send: (_channel: string, id: unknown, repeat: unknown) => {
      sent.push(id)
      repeats.push(repeat)
    }
  })
  Object.assign(h.contents, { focusedFrame: h.frame })
  Object.assign(h.window, { isFocused: () => true })
  const stop = registerReaderKeys(h.window, h.main.url)
  const key = (key: string, more: Partial<Electron.Input> = {}) => {
    const event = { prevented: false, preventDefault: () => (event.prevented = true) }
    h.contents.emit('before-input-event', event, {
      type: 'keyDown',
      key,
      isAutoRepeat: false,
      isComposing: false,
      meta: false,
      control: false,
      alt: false,
      shift: false,
      ...more
    })
    return event.prevented
  }
  expect(key('ArrowDown')).toBe(true)
  expect(key('ArrowDown', { isAutoRepeat: true })).toBe(true)
  expect(key(' ', { shift: true, isAutoRepeat: true })).toBe(true)
  expect(key('End')).toBe(true)
  expect(key('ArrowUp', { meta: true })).toBe(true)
  // Selection, a held N and an IME composition stay in the message.
  expect(key('ArrowDown', { shift: true })).toBe(false)
  expect(key('n', { isAutoRepeat: true })).toBe(false)
  expect(key(' ', { isComposing: true })).toBe(false)
  expect(sent).toEqual(['scrollDown', 'scrollDown', 'pageUp', 'scrollBottom', 'scrollTop'])
  // The window learns which were held, so a held Up stops at the top of the conversation.
  expect(repeats).toEqual([false, true, true, false, false])
  // G then a view's letter opens the view from a message body too: G I is the Inbox, never I's
  // sender card; a G followed by another key leaves that key as it was.
  sent.length = 0
  expect(key('g')).toBe(true)
  expect(key('i')).toBe(true)
  expect(key('g')).toBe(true)
  expect(key('s')).toBe(true)
  expect(key('i')).toBe(true)
  expect(sent).toEqual(['inbox', 'starredView', 'senderInfo'])
  stop()
})
