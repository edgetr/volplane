import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { AddAccount } from '../src/renderer/AddAccount'
import type { AccountsView } from '../src/shared/accounts'

afterEach(cleanup)
const accounts = (configured: boolean): AccountsView => ({
  accounts: [],
  selectedAccountId: null,
  connecting: false,
  configured
})
it('adds an account by signing in with Google, saying first what Volplane does with the mailbox', async () => {
  const connect = vi.fn(async () => {}),
    close = vi.fn()
  render(<AddAccount open onClose={close} accounts={accounts(true)} onConnect={connect} />)
  expect(screen.getByText(/reads, sends and organizes your Gmail/)).toBeTruthy()
  // No provider to choose: Volplane reads Gmail only.
  expect(screen.queryByRole('button', { name: /Outlook|iCloud|Proton/ })).toBeNull()
  expect(screen.queryByLabelText(/password/i)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Sign in with Google' }))
  await waitFor(() => expect(connect).toHaveBeenCalledWith({ provider: 'gmail' }))
  expect(close).toHaveBeenCalledOnce()
})
it('offers no sign-in when the build has no Google client, and shows a failed sign-in', async () => {
  const { unmount } = render(<AddAccount open onClose={vi.fn()} accounts={accounts(false)} onConnect={vi.fn()} />)
  expect((screen.getByRole('button', { name: 'Sign in with Google' }) as HTMLButtonElement).disabled).toBe(true)
  expect(screen.getByRole('status').textContent).toContain('no Google desktop client')
  unmount()
  const connect = vi.fn(async () => {
    throw new Error('Google sign-in was cancelled.')
  })
  render(<AddAccount open onClose={vi.fn()} accounts={accounts(true)} onConnect={connect} />)
  fireEvent.click(screen.getByRole('button', { name: 'Sign in with Google' }))
  expect((await screen.findByRole('alert')).textContent).toContain('cancelled')
})
