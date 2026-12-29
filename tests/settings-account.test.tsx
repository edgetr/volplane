import { assistStubs } from './ai-bridge-stub'
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import * as Dialog from '@radix-ui/react-dialog'
import { SettingsContent } from '../src/renderer/Settings'
import type { Ai } from '../src/renderer/Ai'
import type { Status } from '../src/shared/contracts'
import type { AccountsView } from '../src/shared/accounts'
import type { UpdateStatus } from '../src/shared/updates'
import { DEFAULT_SETTINGS } from '../src/shared/settings'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const account = { id: 'account', email: 'person@example.invalid', name: 'Person' }
const base: Status = {
  connection: 'connected',
  account,
  configured: true,
  sync: 'idle',
  notice: null,
  lastSync: Date.now(),
  hasMore: false,
  cachedCount: 0,
  canModify: true
}
const accounts: AccountsView = {
  selectedAccountId: account.id,
  connecting: false,
  configured: true,
  accounts: [{ account, connection: 'connected', sync: 'idle', notice: null, unread: 0, configured: true, canModify: true }]
}
const show = (status: Partial<Status>, view: AccountsView = accounts, perform: () => Promise<void> = async () => {}) => {
  vi.stubGlobal('volplane', { identities: async () => [], connect: vi.fn(), accountRemoval: vi.fn(), removeAccount: vi.fn() })
  render(
    <Dialog.Root open>
      <SettingsContent
        title="Settings"
        status={{ ...base, ...status }}
        accounts={view}
        onSwitchAccount={async () => {}}
        onAccountsChanged={async () => {}}
        onAddAccount={() => {}}
        busy={false}
        perform={perform}
        settings={DEFAULT_SETTINGS}
        update={() => {}}
        ai={{} as Ai}
        workflow={null}
        reloadWorkflow={async () => {}}
      />
    </Dialog.Root>
  )
}
const signIn = () => screen.queryByRole('button', { name: /sign in with google/i })

it('a connected account offers a More menu, never Disconnect, Reconnect or another Google sign-in', () => {
  show({})
  expect(screen.getByRole('button', { name: /^More for / })).toBeTruthy()
  expect(screen.queryByRole('button', { name: /^Reconnect/ })).toBeNull()
  expect(screen.queryByRole('button', { name: /disconnect/i })).toBeNull()
  expect(signIn()).toBeNull()
})

it('an account that cannot connect offers Reconnect beside its More menu, and no second Google button', () => {
  const view: AccountsView = { ...accounts, accounts: [{ ...accounts.accounts[0]!, connection: 'disconnected', canModify: false }] }
  show({ connection: 'disconnected', canModify: false }, view)
  expect(screen.getByRole('button', { name: 'Reconnect person@example.invalid' })).toBeTruthy()
  expect(screen.getByRole('button', { name: /^More for / })).toBeTruthy()
  // Add account is the one other way in; Settings has no separate Sign in with Google.
  expect(screen.getByRole('button', { name: 'Add account' })).toBeTruthy()
  expect(signIn()).toBeNull()
})

it('an expired session offers Reconnect in the account row only', () => {
  const view: AccountsView = { ...accounts, accounts: [{ ...accounts.accounts[0]!, connection: 'expired', canModify: false }] }
  show({ connection: 'expired', canModify: false }, view)
  expect(screen.getAllByRole('button', { name: 'Reconnect person@example.invalid' })).toHaveLength(1)
  expect(signIn()).toBeNull()
})

it('the Account section manages every account in place, with no dialog of its own', async () => {
  const second = { id: 'second', email: 'second@example.invalid', name: 'Second' }
  const view: AccountsView = {
    ...accounts,
    accounts: [
      accounts.accounts[0]!,
      { account: second, connection: 'expired', sync: 'idle', notice: null, unread: 3, configured: true, canModify: false }
    ]
  }
  const perform = vi.fn(async (action?: () => unknown) => void action?.())
  show({}, view, perform)
  expect(screen.queryByRole('dialog', { name: 'Accounts' })).toBeNull()
  expect(document.querySelector('.accounts-settings .account-identity[aria-current="true"]')?.textContent).toMatch(/^person@example.invalid/)
  expect(screen.getAllByRole('button', { name: /^More for / })).toHaveLength(2)
  expect(screen.getByRole('button', { name: 'Add account' })).toBeTruthy()
  // Reconnect is the same Google sign-in the section offers, for the account whose row it is in.
  await userEvent.click(screen.getByRole('button', { name: 'Reconnect second@example.invalid' }))
  await vi.waitFor(() => expect(perform).toHaveBeenCalledOnce())
})

it('Up and Down select sections, Right enters the page and Left returns unless the control uses it', async () => {
  vi.stubGlobal('volplane', {
    identities: async () => [],
    aiPreferences: async () => [],
    onAiStatus: () => () => {},
    ...assistStubs
  })
  render(
    <Dialog.Root open>
      <SettingsContent
        title="Settings"
        status={base}
        busy={false}
        perform={async () => {}}
        settings={DEFAULT_SETTINGS}
        update={() => {}}
        ai={{ status: null, setStatus: () => {} } as unknown as Ai}
        workflow={null}
        reloadWorkflow={async () => {}}
      />
    </Dialog.Root>
  )
  const user = userEvent.setup()
  const nav = (name: string) => screen.getByRole('button', { name, current: 'page' })
  nav('Account').focus()
  await user.keyboard('{ArrowUp}')
  expect(document.activeElement).toBe(nav('Account'))
  await user.keyboard('{ArrowDown}')
  expect(document.activeElement).toBe(nav('Appearance'))
  expect(screen.getByRole('heading', { name: 'Appearance' })).toBeTruthy()
  // One tab stop: the selected section.
  expect(screen.getByRole('button', { name: 'Account' }).tabIndex).toBe(-1)
  // Segmented controls are plain buttons, so Left leaves them.
  await user.keyboard('{ArrowRight}')
  expect(document.activeElement?.closest('.segmented')).toBeTruthy()
  await user.keyboard('{ArrowLeft}')
  expect(document.activeElement).toBe(nav('Appearance'))
  await user.keyboard('{ArrowDown}{ArrowRight}')
  expect(document.activeElement).toBe(screen.getByRole('switch', { name: 'Notifications' }))
  await user.keyboard('{ArrowLeft}')
  expect(document.activeElement).toBe(nav('Notifications'))
  await user.keyboard('{ArrowDown}')
  expect(document.activeElement).toBe(nav('Mail'))
  await user.keyboard('{ArrowDown}{ArrowDown}')
  expect(document.activeElement).toBe(nav('Advanced'))
  await user.keyboard('{ArrowUp}')
  expect(document.activeElement).toBe(nav('AI'))
  await user.keyboard('{ArrowRight}')
  const providers = within(screen.getByRole('group', { name: 'AI provider' }))
  const openAI = providers.getByRole('button', { name: 'OpenAI', pressed: true })
  expect(document.activeElement).toBe(openAI)
  await user.tab()
  expect(document.activeElement).toBe(providers.getByRole('button', { name: 'Anthropic', pressed: false }))
  await user.keyboard('{ArrowLeft}')
  expect(document.activeElement).toBe(nav('AI'))
  await user.keyboard('{ArrowRight}')
  expect(document.activeElement).toBe(openAI)
  expect(openAI.getAttribute('aria-pressed')).toBe('true')
  // In the key field, Left still moves the caret.
  const key = screen.getByLabelText('OpenAI API key')
  await user.click(key)
  await user.keyboard('ab{ArrowLeft}')
  expect(document.activeElement).toBe(key)
  expect(nav('AI')).toBeTruthy()
})

it('the update button follows the update: Update downloads it, Restart to update installs it, Try again retries', async () => {
  const idle: UpdateStatus = {
    current: '0.1.0',
    enabled: true,
    checking: false,
    checkedAt: 2,
    update: { state: 'idle' }
  }
  const bridge = {
    identities: async () => [],
    updateCheck: vi.fn(async () => idle),
    updateDownload: vi.fn(async () => idle),
    updateInstall: vi.fn(async () => idle)
  }
  vi.stubGlobal('volplane', bridge)
  const view = (update: UpdateStatus['update'], fields: Partial<UpdateStatus> = {}) => (
    <Dialog.Root open>
      <SettingsContent
        title="Settings"
        status={base}
        busy={false}
        perform={async () => {}}
        settings={DEFAULT_SETTINGS}
        update={() => {}}
        ai={{} as Ai}
        workflow={null}
        reloadWorkflow={async () => {}}
        updates={{ ...idle, ...fields, update }}
      />
    </Dialog.Root>
  )
  const user = userEvent.setup()
  const notes = ['Faster search']
  const only = () => {
    const row = screen.getByText('Volplane 0.1.0').closest('.setting-row')!
    const buttons = within(row as HTMLElement).getAllByRole('button')
    expect(buttons).toHaveLength(1)
    return buttons[0] as HTMLButtonElement
  }
  const { rerender } = render(view({ state: 'available', version: '0.2.0', notes }))
  await user.click(only())
  expect(bridge.updateDownload).toHaveBeenCalledOnce()
  expect(bridge.updateCheck).not.toHaveBeenCalled()
  // Downloading: the button waits and the line shows the progress, as the drawer's card does.
  rerender(view({ state: 'downloading', version: '0.2.0', notes, percent: 41 }))
  expect(only().disabled).toBe(true)
  rerender(view({ state: 'ready', version: '0.2.0', notes, waiting: null }))
  await user.click(only())
  expect(bridge.updateInstall).toHaveBeenCalledOnce()
  // The restart waits for a send in its Undo delay, then for the windows to save.
  rerender(view({ state: 'ready', version: '0.2.0', notes, waiting: 'sending' }))
  expect(only().disabled).toBe(true)
  // A failed download, and a failed check the user asked for, try again through main.
  for (const retry of ['download', 'check'] as const) {
    rerender(
      view({
        state: 'error',
        message: 'Couldn’t reach the update. Try again later.',
        retry,
        version: retry === 'download' ? '0.2.0' : null,
        notes: []
      })
    )
    expect(only().disabled).toBe(false)
    await user.click(only())
  }
  expect(bridge.updateDownload).toHaveBeenCalledTimes(2)
  expect(bridge.updateCheck).toHaveBeenCalledOnce()
  rerender(
    view(
      { state: 'error', message: 'Couldn’t check.', retry: 'check', version: null, notes: [] },
      { checking: true }
    )
  )
  expect(only().disabled).toBe(true)
  // Up to date again: a check.
  rerender(view({ state: 'idle' }))
  await user.click(only())
  expect(bridge.updateCheck).toHaveBeenCalledTimes(2)
})
