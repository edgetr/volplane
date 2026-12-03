import { aiBridgeStub } from './ai-bridge-stub'
import { expect, it, vi } from 'vitest'
import { render, screen, cleanup, fireEvent } from '@testing-library/react'
import { App } from '../src/renderer/App'
import type { Bridge } from '../src/shared/contracts'

const bridge = () => {
  if (!window.matchMedia)
    Object.defineProperty(window, 'matchMedia', {
      value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })
    })
  window.volplane = {
    ...aiBridgeStub,
    snapshot: vi
      .fn()
      .mockResolvedValue({
        status: {
          connection: 'setup',
          configured: false,
          account: null,
          sync: 'idle',
          notice: null,
          lastSync: null,
          hasMore: false,
          cachedCount: 0
        },
        rows: []
      }),
    onStatus: () => () => {},
    onDraft: () => () => {},
    onOpenDraft: () => () => {},
    onReaderShortcut: () => () => {},
    onMenuCommand: () => () => {},
    publishCommands: async () => null
  } as unknown as Bridge
}

it('the visible global Settings shortcut survives text-entry suppression but defers during composition', async () => {
  bridge()
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  render(<App />)
  await screen.findByRole('button', { name: 'Navigation' })
  const input = document.createElement('input')
  input.value = 'preserved local keyboard boundary'
  document.body.append(input)
  input.focus()
  fireEvent.keyDown(input, { key: ',', metaKey: true, isComposing: true })
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.keyDown(input, { key: ',', metaKey: true, altKey: true })
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.keyDown(input, { key: ',', metaKey: true })
  expect(await screen.findByRole('dialog')).toBeTruthy()
  expect(input.value).toBe('preserved local keyboard boundary')
  input.remove()
  cleanup()
})
