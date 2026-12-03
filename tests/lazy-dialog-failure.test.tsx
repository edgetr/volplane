import { expect, it, vi } from 'vitest'
import { screen, cleanup, fireEvent, waitFor } from '@testing-library/react'
import * as lazy from '../src/renderer/lazy'
import { enabled, mountApp } from './lazy-app'

// Lazily loaded parts are not loaded ahead here (tests/setup.ts), so Settings loads when asked for.
vi.hoisted(() => {
  ;(globalThis as { coldParts?: boolean }).coldParts = true
})

it('Settings whose part fails to load says so, holds no command back, and loads again when asked again (review round 2)', async () => {
  const preload = vi.spyOn(lazy.SettingsContent, 'preload').mockRejectedValueOnce(new Error('chunk failed'))
  const { publishCommands } = await mountApp()
  await waitFor(() => expect(enabled(publishCommands)).toBeGreaterThan(0))
  const before = enabled(publishCommands)
  fireEvent.keyDown(document.body, { key: ',', metaKey: true })
  expect((await screen.findByRole('alert')).textContent).toContain('Settings couldn’t open. Try again.')
  expect(screen.queryByRole('dialog')).toBeNull()
  // Nothing waits on a dialog that won't come: the commands are the window's again.
  await waitFor(() => expect(enabled(publishCommands)).toBe(before))
  // Asked again: loaded again, opened, its section list focused, the line gone.
  preload.mockRestore()
  fireEvent.keyDown(document.body, { key: ',', metaKey: true })
  const dialog = await screen.findByRole('dialog')
  await waitFor(() => expect(document.activeElement).toBe(dialog.querySelector('nav [aria-current="page"]')))
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
  cleanup()
})
