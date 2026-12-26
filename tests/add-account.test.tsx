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
  await waitFor(() => expect(connect).toHaveBeenCalledWith({ provider: 'gmail' }, expect.any(Function)))
  expect(close).toHaveBeenCalledOnce()
})
it('offers guided import when the build has no Google client, and shows a failed sign-in', async () => {
  const { unmount } = render(<AddAccount open onClose={vi.fn()} accounts={accounts(false)} onConnect={vi.fn()} />)
  expect(screen.queryByRole('button', { name: 'Sign in with Google' })).toBeNull()
  expect(screen.getByRole('button', { name: /Choose a JSON file/ })).toBeTruthy()
  unmount()
  const connect = vi.fn(async () => {
    throw new Error('Google sign-in was cancelled.')
  })
  render(<AddAccount open onClose={vi.fn()} accounts={accounts(true)} onConnect={connect} />)
  fireEvent.click(screen.getByRole('button', { name: 'Sign in with Google' }))
  expect((await screen.findByRole('alert')).textContent).toContain('cancelled')
})

it('keeps a chosen client on failure and clears the handle on switching back to the built-in client', async () => {
  const handle = crypto.randomUUID()
  const forgetGoogleClient = vi.fn(async () => null)
  const openLink = vi.fn(async () => null)
  Object.defineProperty(window, 'volplane', { configurable: true, value: {
    importGoogleClient: async () => ({ handle, project: 'test-project' }), forgetGoogleClient, openLink
  } })
  const connect = vi.fn(async () => { throw new Error('Google permission was declined.') })
  render(<AddAccount open onClose={vi.fn()} accounts={accounts(true)} onConnect={connect} />)
  const signIn = () => screen.getByRole('button', { name: 'Sign in with Google' })
  await waitFor(() => expect(document.activeElement).toBe(signIn()))
  // An import can finish between frames. The new step must be ready for the keyboard as soon as it renders.
  const frame = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 0)
  try {
    fireEvent.click(screen.getByRole('button', { name: 'Use your own Google Cloud project' }))
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Open Google Cloud' }))
    fireEvent.click(screen.getByRole('button', { name: /Choose a JSON file/ }))
    const gmail = await screen.findByRole('button', { name: 'Open Gmail API' })
    expect(document.activeElement).toBe(gmail)
    fireEvent.click(gmail)
  } finally {
    frame.mockRestore()
  }
  expect(openLink).toHaveBeenCalledWith({ url: 'https://console.cloud.google.com/apis/library/gmail.googleapis.com?project=test-project' })
  fireEvent.click(signIn())
  expect(await screen.findByRole('alert')).toBeTruthy()
  expect(connect).toHaveBeenCalledWith({ provider: 'gmail', clientHandle: handle }, expect.any(Function))
  expect(forgetGoogleClient).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Back' }))
  expect(forgetGoogleClient).toHaveBeenCalledWith({ handle })
  fireEvent.click(signIn())
  await screen.findByRole('alert')
  expect(connect).toHaveBeenLastCalledWith({ provider: 'gmail' }, expect.any(Function))
})

it('Escape cancels sign-in inside Add account before closing the dialog', async () => {
  let stop: () => void = () => {}
  const connect = () => new Promise<void>((_, reject) => {
    stop = () => reject(new Error('Cancelled'))
  })
  const cancel = vi.fn(async () => { stop(); return null })
  Object.defineProperty(window, 'volplane', { configurable: true, value: { cancelAccountConnection: cancel } })
  const close = vi.fn()
  render(<AddAccount open onClose={close} accounts={accounts(true)} onConnect={connect} />)
  fireEvent.click(screen.getByRole('button', { name: 'Sign in with Google' }))
  const button = screen.getByRole('button', { name: 'Cancel sign-in' })
  expect(document.activeElement).toBe(button)
  fireEvent.keyDown(button, { key: 'Escape' })
  expect(cancel).toHaveBeenCalledOnce()
  const retry = await screen.findByRole('button', { name: 'Sign in with Google' })
  expect(document.activeElement).toBe(retry)
  expect(close).not.toHaveBeenCalled()
  fireEvent.keyDown(retry, { key: 'Escape' })
  expect(close).toHaveBeenCalledOnce()
})
