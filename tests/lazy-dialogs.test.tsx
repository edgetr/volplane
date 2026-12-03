import { expect, it, vi } from 'vitest'
import { screen, cleanup, fireEvent, waitFor } from '@testing-library/react'
import { mountApp } from './lazy-app'

// The window's lazily loaded parts (lazy.tsx) are not loaded ahead here, as when the user opens one
// before the window was first idle.
vi.hoisted(() => {
  ;(globalThis as { coldParts?: boolean }).coldParts = true
})

it('Settings opened before its part has loaded opens with it, its section list focused for ↑ and ↓ (review P3)', async () => {
  await mountApp()
  fireEvent.keyDown(document.body, { key: ',', metaKey: true })
  const dialog = await screen.findByRole('dialog')
  // Never an empty dialog that takes focus before its content arrives.
  expect(dialog.querySelector('.settings-body')).toBeTruthy()
  const current = () => dialog.querySelector<HTMLElement>('nav [aria-current="page"]')
  await waitFor(() => expect(document.activeElement).toBe(current()))
  const first = current()!.textContent
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
  await waitFor(() => expect(current()!.textContent).not.toBe(first))
  expect(document.activeElement).toBe(current())
  cleanup()
})
