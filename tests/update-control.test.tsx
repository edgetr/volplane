import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { UpdateControl } from '../src/renderer/Update'
import { createCommands, type CommandContext } from '../src/shared/commands'
import type { UpdateState, UpdateStatus } from '../src/shared/updates'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const notes = ['Faster search']
const status = (update: UpdateState, fields: Partial<UpdateStatus> = {}): UpdateStatus => ({
  current: '0.1.0',
  enabled: true,
  checking: false,
  checkedAt: 1,
  update,
  ...fields
})
const available: UpdateState = { state: 'available', version: '0.2.0', notes }
const ready: UpdateState = { state: 'ready', version: '0.2.0', notes, waiting: null }
function show(value: UpdateStatus | null) {
  const bridge = {
    updateDownload: vi.fn(async () => value),
    updateInstall: vi.fn(async () => value)
  }
  vi.stubGlobal('volplane', bridge)
  const view = render(
    <footer className="nav-footer">
      <button type="button">Settings</button>
      <UpdateControl status={value} />
    </footer>
  )
  return { bridge, user: userEvent.setup(), view }
}
const card = () => screen.queryByRole('tooltip')

it('an available update downloads on click; a download in progress ignores clicks', async () => {
  const { bridge, user, view } = show(status(available))
  await user.click(screen.getByRole('button', { name: 'Download Volplane 0.2.0' }))
  expect(bridge.updateDownload).toHaveBeenCalledOnce()
  expect(bridge.updateInstall).not.toHaveBeenCalled()
  view.unmount()
  const busy = show(status({ state: 'downloading', version: '0.2.0', notes, percent: 41 }))
  await busy.user.click(screen.getByRole('button', { name: 'Downloading Volplane 0.2.0' }))
  expect(busy.bridge.updateDownload).not.toHaveBeenCalled()
  expect(busy.bridge.updateInstall).not.toHaveBeenCalled()
})

it('a downloaded update restarts into it on click; a failed download retries', async () => {
  const { bridge, user, view } = show(status(ready))
  await user.click(screen.getByRole('button', { name: 'Restart to update' }))
  expect(bridge.updateInstall).toHaveBeenCalledOnce()
  view.unmount()
  const failed = show(
    status({ state: 'error', message: 'x', retry: 'download', version: '0.2.0', notes })
  )
  fireEvent.click(screen.getByRole('button', { name: 'Download Volplane 0.2.0' }))
  expect(failed.bridge.updateDownload).toHaveBeenCalledOnce()
})

it('Escape closes the focused card first and only then reaches the layer below', () => {
  show(status(available))
  const button = screen.getByRole('button', { name: 'Download Volplane 0.2.0' })
  fireEvent.focus(button)
  expect(card()).toBeTruthy()
  const below = vi.fn()
  window.addEventListener('keydown', below)
  fireEvent.keyDown(button, { key: 'Escape' })
  expect(card()).toBeNull()
  expect(below).not.toHaveBeenCalled()
  fireEvent.keyDown(button, { key: 'Escape' })
  expect(below).toHaveBeenCalledOnce()
  window.removeEventListener('keydown', below)
})

it('Check for Updates needs an updating build; Restart to Update a downloaded update', () => {
  const context: CommandContext = {
    connected: true,
    busy: false,
    hasRows: true,
    reading: false
  }
  const handlers = new Proxy({}, { get: () => () => {} }) as Parameters<typeof createCommands>[1]
  const find = (value: CommandContext, id: string) =>
    createCommands(value, handlers).find((command) => command.id === id)!
  expect(find(context, 'checkUpdates').enabled).toBe(false)
  expect(find({ ...context, canUpdate: true }, 'checkUpdates').enabled).toBe(true)
  expect(find({ ...context, canUpdate: true }, 'restartUpdate').enabled).toBe(false)
  expect(find({ ...context, updateReady: true }, 'restartUpdate').enabled).toBe(true)
})

it('the card is drawn over the window above its button and follows the button as it moves', async () => {
  const { view } = show(status(available))
  const button = screen.getByRole('button', { name: 'Download Volplane 0.2.0' })
  let left = 200
  button.getBoundingClientRect = () => ({ left, top: 500, right: left + 60, bottom: 532, width: 60, height: 32, x: left, y: 500, toJSON: () => ({}) })
  fireEvent.focus(button)
  const tooltip = card()!
  // Outside the navigation, which clips it, and named by the button.
  expect(view.container.contains(tooltip)).toBe(false)
  expect(button.getAttribute('aria-describedby')).toBe(tooltip.id)
  expect(tooltip.style.left).toBe('200px')
  expect(tooltip.style.bottom).toBe(`${innerHeight - 500 + 6}px`)
  // The navigation collapses: the button moves, the window doesn't resize.
  left = 16
  await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
  expect(card()!.style.left).toBe('16px')
})

it('an update that goes while its card is open closes the card and stops following the button', async () => {
  const frames = vi.spyOn(window, 'requestAnimationFrame')
  const { view } = show(status(available))
  fireEvent.focus(screen.getByRole('button', { name: 'Download Volplane 0.2.0' }))
  expect(card()).toBeTruthy()
  view.rerender(
    <footer className="nav-footer">
      <button type="button">Settings</button>
      <UpdateControl status={status({ state: 'idle' })} />
    </footer>
  )
  expect(card()).toBeNull()
  await new Promise((done) => setTimeout(done, 50))
  const settled = frames.mock.calls.length
  await new Promise((done) => setTimeout(done, 100))
  expect(frames.mock.calls.length).toBe(settled)
  // The update coming back doesn't open the card on its own.
  view.rerender(
    <footer className="nav-footer">
      <button type="button">Settings</button>
      <UpdateControl status={status(available)} />
    </footer>
  )
  expect(card()).toBeNull()
})
