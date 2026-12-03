import { aiBridgeStub } from './ai-bridge-stub'
import { vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { App } from '../src/renderer/App'
import type { Bridge } from '../src/shared/contracts'

// A signed-out window for the checks of lazily loaded parts (tests/lazy-dialog*.test.tsx).
export const mountApp = async () => {
  if (!window.matchMedia)
    Object.defineProperty(window, 'matchMedia', {
      value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })
    })
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const publishCommands = vi.fn(async (_input: { commands: { id: string; enabled: boolean }[] }) => null)
  window.volplane = {
    ...aiBridgeStub,
    snapshot: vi.fn().mockResolvedValue({
      status: { connection: 'setup', configured: false, account: null, sync: 'idle', notice: null, lastSync: null, hasMore: false, cachedCount: 0 },
      rows: []
    }),
    onStatus: () => () => {},
    onDraft: () => () => {},
    onOpenDraft: () => () => {},
    onReaderShortcut: () => () => {},
    onMenuCommand: () => () => {},
    publishCommands
  } as unknown as Bridge
  render(<App />)
  await screen.findByRole('button', { name: 'Navigation' })
  return { publishCommands }
}
// The commands the window last published as enabled (the native menu's).
export const enabled = (publishCommands: ReturnType<typeof vi.fn>) =>
  ((publishCommands.mock.calls.at(-1)?.[0] as { commands: { enabled: boolean }[] } | undefined)?.commands ?? []).filter((command) => command.enabled).length

