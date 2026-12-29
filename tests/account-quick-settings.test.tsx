import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { AccountQuickSettings, AccountsSettings } from '../src/renderer/AccountQuickSettings'
import type { AccountsView } from '../src/shared/accounts'

afterEach(() => cleanup())
const noop = async () => {}
// An entered key is for every account: neither the menu nor Settings → Account has an AI switch.
const settingsProps = (extra: Partial<Parameters<typeof AccountsSettings>[0]> = {}) => ({
  accounts, activeAccountId: 'work', onSwitch: vi.fn(noop), onChanged: vi.fn(noop), onAdd: vi.fn(), onReconnect: vi.fn(), ...extra
})
const accounts: AccountsView = {
  selectedAccountId: 'work', connecting: false,
  configured: true,
  accounts: [
    { account: { id: 'work', label: 'Work', email: 'owner@work.invalid', name: 'Owner', provider: 'gmail' }, connection: 'connected', sync: 'idle', notice: null, unread: 4, configured: true, canModify: true },
    { account: { id: 'personal', label: 'Personal', email: 'owner@personal.invalid', name: 'Owner', provider: 'gmail' }, connection: 'connected', sync: 'idle', notice: null, unread: 0, configured: true, canModify: true }
  ]
}

it('the menu lists each account with its unread count and key, switches in one click, and is the only way to switch', async () => {
  Object.defineProperty(window, 'volplane', { configurable: true, value: {} })
  const onSwitch = vi.fn(async () => {})
  const bindings = { account: (n: number) => `⌘${n}` }
  const props = { accounts, activeAccountId: 'work', onSwitch, onCleanStart: vi.fn(), bindings }
  const view = render(<AccountQuickSettings {...props} />)
  fireEvent.click(screen.getByRole('button', { name: 'Account: Work (owner@work.invalid)' }))
  const rows = screen.getAllByRole('menuitemradio')
  // All inboxes is the navigation's; adding and managing accounts are Settings → Account's.
  expect(rows.map((row) => row.textContent)).toEqual(['WWorkowner@work.invalid4⌘1', 'PPersonalowner@personal.invalid⌘2'])
  expect(rows.map((row) => row.getAttribute('aria-checked'))).toEqual(['true', 'false'])
  expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Archive everything before a date…'])
  // No AI switch rides along in the menu.
  expect(screen.queryByRole('menuitemcheckbox')).toBeNull()
  // The menu is drawn over the window, so the navigation's clipping never cuts it off.
  const menu = screen.getByRole('menu', { name: 'Accounts' })
  expect(menu.parentElement).toBe(document.body)
  expect(view.container.contains(menu)).toBe(false)
  expect(menu.classList.contains('menu-portal')).toBe(true)
  fireEvent.click(screen.getByRole('menuitemradio', { name: /^Personal/ }))
  await waitFor(() => expect(onSwitch).toHaveBeenCalledWith('personal'))
  expect(screen.queryByRole('menu')).toBeNull()
  // While All inboxes is on screen, the trigger names it and no account is marked.
  view.rerender(<AccountQuickSettings {...props} allInboxes />)
  fireEvent.click(screen.getByRole('button', { name: 'Account: All inboxes' }))
  expect(screen.getAllByRole('menuitemradio').map((row) => row.getAttribute('aria-checked'))).toEqual(['false', 'false'])
})

it('focuses the current account on first open, then arrows move and Escape returns', () => {
  // jsdom normally accepts focus inside visibility:hidden, unlike Chromium.
  const focus = HTMLElement.prototype.focus
  const spy = vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (this: HTMLElement) {
    if (getComputedStyle(this).visibility !== 'hidden') focus.call(this)
  })
  try {
    render(<AccountQuickSettings accounts={accounts} activeAccountId="personal" onSwitch={noop} />)
    const trigger = screen.getByRole('button', { name: /^Account:/ })
    trigger.focus()
    fireEvent.click(trigger)
    const rows = screen.getAllByRole('menuitemradio')
    expect(document.activeElement).toBe(rows[1])
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(rows[0])
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(document.activeElement).toBe(trigger)
  } finally {
    spy.mockRestore()
  }
})

it('names an unlabeled account once and keeps reconnect guidance in the menu', () => {
  const account = { id: 'work', email: 'owner@work.invalid', name: 'Owner' }
  const one: AccountsView = {
    ...accounts,
    accounts: [{ ...accounts.accounts[0]!, account, connection: 'expired' }]
  }
  render(<AccountQuickSettings accounts={one} activeAccountId="work" onSwitch={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: 'Account: owner@work.invalid' }))
  const row = screen.getByRole('menuitemradio', { name: /Reconnect needed/ })
  expect(row.textContent?.split(account.email)).toHaveLength(2)
})

it('keeps the address beside the label and connection warning when choosing an account', () => {
  const view: AccountsView = {
    ...accounts,
    accounts: accounts.accounts.map((item) => ({ ...item, connection: 'expired' }))
  }
  render(<AccountQuickSettings accounts={view} activeAccountId="work" onSwitch={noop} />)
  fireEvent.click(screen.getByRole('button', { name: /^Account:/ }))
  const row = screen.getByRole('menuitemradio', { name: /owner@personal\.invalid/ })
  expect(within(row).getByText('Personal')).toBeTruthy()
  expect(within(row).getByText('Reconnect needed')).toBeTruthy()
})

it('one account lists no keys', () => {
  Object.defineProperty(window, 'volplane', { configurable: true, value: {} })
  const one = { ...accounts, accounts: accounts.accounts.slice(0, 1) }
  render(<AccountQuickSettings accounts={one} activeAccountId="work" onSwitch={vi.fn()} bindings={{ account: (n) => `⌘${n}` }} />)
  fireEvent.click(screen.getByRole('button', { name: 'Account: Work (owner@work.invalid)' }))
  expect(screen.getAllByRole('menuitemradio').map((row) => row.textContent)).toEqual(['WWorkowner@work.invalid4'])
})

it('Settings → Account has no AI switch: an entered key is for every account', () => {
  Object.defineProperty(window, 'volplane', { configurable: true, value: {} })
  render(<AccountsSettings {...settingsProps()} />)
  expect(screen.queryByRole('checkbox', { name: /^AI for/ })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Allow' })).toBeNull()
})

it('lists every account in place and marks the current one; its rows are not a way to switch', async () => {
  Object.defineProperty(window, 'volplane', { configurable: true, value: {} })
  const onSwitch = vi.fn(async () => {})
  const props = settingsProps({ onSwitch, state: 'Read-only access' })
  const view = render(<AccountsSettings {...props} />)
  expect(screen.queryByRole('dialog')).toBeNull()
  const [work, personal] = [...view.container.querySelectorAll<HTMLElement>('.account-identity')]
  expect(work!.tagName).toBe('DIV')
  expect(work!.getAttribute('aria-current')).toBe('true')
  expect(personal!.getAttribute('aria-current')).toBeNull()
  // Its name and address, nothing to read past; only what is off gets a chip.
  expect(work!.textContent).toBe('Workowner@work.invalid')
  expect(screen.getByText('Read-only access').classList.contains('chip')).toBe(true)
  fireEvent.click(personal!)
  expect(onSwitch).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Add account' }))
  expect(props.onAdd).toHaveBeenCalledTimes(1)
})

const none = { sending: false, scheduled: 0, outbox: 0, drafts: 0, clean: false }
// Edit label and Remove are in each row's More menu.
const choose = (title: string, item: 'Edit label' | 'Remove') => {
  fireEvent.click(screen.getByRole('button', { name: `More for ${title}` }))
  fireEvent.click(screen.getByRole('menuitem', { name: item }))
}
it('each row has a More menu with Edit label and Remove, and no always-visible Remove', async () => {
  Object.defineProperty(window, 'volplane', { configurable: true, value: {} })
  const props = settingsProps()
  render(<AccountsSettings {...props} />)
  expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Edit label' })).toBeNull()
  const more = screen.getByRole('button', { name: 'More for Work' })
  more.focus()
  fireEvent.click(more)
  expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Edit label', 'Use your own Google Cloud project…', 'Remove'])
  expect(screen.getByRole('menuitem', { name: 'Remove' }).classList.contains('danger')).toBe(true)
  expect(screen.getByRole('menuitem', { name: 'Edit label' }).classList.contains('danger')).toBe(false)
  // Escape closes only the menu and focus goes back to the button.
  const escape = vi.fn()
  window.addEventListener('keydown', escape)
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
  window.removeEventListener('keydown', escape)
  expect(screen.queryByRole('menu')).toBeNull()
  expect(document.activeElement).toBe(more)
  expect(escape).not.toHaveBeenCalled()
  fireEvent.click(more)
  fireEvent.click(screen.getByRole('menuitem', { name: 'Use your own Google Cloud project…' }))
  expect(props.onAdd).toHaveBeenCalledWith('work')
})

it('the connection state is its own chip, never joined to the address', () => {
  Object.defineProperty(window, 'volplane', { configurable: true, value: {} })
  const view: AccountsView = {
    ...accounts,
    accounts: [{ ...accounts.accounts[0]!, connection: 'disconnected' }, accounts.accounts[1]!]
  }
  const container = render(<AccountsSettings {...settingsProps({ accounts: view, state: 'Not connected' })} />).container
  const [work, personal] = [...container.querySelectorAll<HTMLElement>('.account-identity')]
  expect(work!.textContent).toBe('Workowner@work.invalid')
  expect(personal!.textContent).toBe('Personalowner@personal.invalid')
  expect(screen.getByText('Not connected').classList.contains('chip')).toBe(true)
  expect(container.textContent).not.toContain('·')
})
it('Edit label and Remove act on the account whose row they are in; Remove asks once, in the row', async () => {
  const renameAccount = vi.fn(async () => {})
  const accountRemoval = vi.fn(async () => none)
  const removeAccount = vi.fn(async () => ({}))
  Object.defineProperty(window, 'volplane', { configurable: true, value: { renameAccount, accountRemoval, removeAccount } })
  const props = settingsProps()
  render(<AccountsSettings {...props} />)
  expect(screen.queryByRole('button', { name: 'Disconnect' })).toBeNull()
  choose('Personal', 'Edit label')
  const input = screen.getByRole('textbox', { name: 'Label for owner@personal.invalid' })
  fireEvent.change(input, { target: { value: 'Home' } })
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(renameAccount).toHaveBeenCalledWith({ accountId: 'personal', label: 'Home' }))
  await waitFor(() => expect(props.onChanged).toHaveBeenCalled())
  choose('Work', 'Remove')
  await waitFor(() => expect(accountRemoval).toHaveBeenCalledWith({ accountId: 'work' }))
  // Nothing is removed until the question is answered, and no dialog opens.
  const question = await screen.findByRole('group', { name: 'Remove owner@work.invalid' })
  expect(question.textContent).toBe('Remove owner@work.invalid from Volplane? Its mail and sign-in are deleted from this Mac, and nothing in Gmail changes.CancelRemove')
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(removeAccount).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(screen.queryByRole('group', { name: /^Remove/ })).toBeNull()
  // Cancel gives focus back to the row's More button.
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'More for Work' }))
  choose('Work', 'Remove')
  fireEvent.click(within(await screen.findByRole('group', { name: 'Remove owner@work.invalid' })).getByRole('button', { name: 'Remove' }))
  await waitFor(() => expect(removeAccount).toHaveBeenCalledWith({ accountId: 'work' }))
  await waitFor(() => expect(props.onChanged).toHaveBeenCalledTimes(2))
})

it('Remove says what only this computer holds and would be lost, and waits while a send is on its way', async () => {
  const accountRemoval = vi.fn(async () => ({ sending: false, scheduled: 2, outbox: 0, drafts: 1, clean: false }))
  Object.defineProperty(window, 'volplane', { configurable: true, value: { accountRemoval, removeAccount: vi.fn() } })
  const props = settingsProps()
  render(<AccountsSettings {...props} />)
  choose('Personal', 'Remove')
  const question = await screen.findByRole('group', { name: 'Remove owner@personal.invalid' })
  expect(question.textContent).toBe('Remove owner@personal.invalid from Volplane? Its mail and sign-in are deleted from this Mac, and nothing in Gmail changes. 2 scheduled sends and 1 draft not uploaded will be lost.CancelRemove')
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  accountRemoval.mockResolvedValueOnce({ sending: true, scheduled: 0, outbox: 0, drafts: 0, clean: false })
  choose('Personal', 'Remove')
  expect((await screen.findByRole('alert')).textContent).toBe('A message is being sent. Remove the account once it has left.')
  expect(screen.queryByRole('group', { name: /^Remove/ })).toBeNull()
  accountRemoval.mockResolvedValueOnce({ sending: false, scheduled: 0, outbox: 1, drafts: 0, clean: true })
  choose('Personal', 'Remove')
  expect((await screen.findByRole('group', { name: 'Remove owner@personal.invalid' })).textContent).toContain('1 send in the Outbox and an unfinished archive run will be lost.')
})

it('the window decides what follows a removal when it provides onRemove', async () => {
  const removeAccount = vi.fn()
  Object.defineProperty(window, 'volplane', { configurable: true, value: { accountRemoval: vi.fn(async () => none), removeAccount } })
  const onRemove = vi.fn(async () => {})
  render(<AccountsSettings {...settingsProps({ onRemove })} />)
  choose('Personal', 'Remove')
  fireEvent.click(within(await screen.findByRole('group', { name: 'Remove owner@personal.invalid' })).getByRole('button', { name: 'Remove' }))
  await waitFor(() => expect(onRemove).toHaveBeenCalledWith('personal'))
  expect(removeAccount).not.toHaveBeenCalled()
})

it('an account shows its photo where it has one, and the photo menu chooses or goes back to Google\'s', async () => {
  const choosePhoto = vi.fn(async () => ({}))
  const resetPhoto = vi.fn(async () => ({}))
  Object.defineProperty(window, 'volplane', { configurable: true, value: { choosePhoto, resetPhoto } })
  const photo = 'data:image/jpeg;base64,/9j/AAAA'
  const withPhotos: AccountsView = {
    ...accounts,
    accounts: [{ ...accounts.accounts[0]!, photo }, { ...accounts.accounts[1]!, photo, photoChosen: true }]
  }
  const props = settingsProps({ accounts: withPhotos })
  const view = render(<AccountsSettings {...props} />)
  expect([...view.container.querySelectorAll('.account-mark img')].map((image) => image.getAttribute('src'))).toEqual([photo, photo])
  // The menus, the navigation and the row marks show it too, in place of the letter.
  view.unmount()
  const menu = render(<AccountQuickSettings accounts={withPhotos} activeAccountId="work" onSwitch={vi.fn(async () => {})} />)
  expect(menu.container.querySelector('.account-picker .account-mark img')?.getAttribute('src')).toBe(photo)
  fireEvent.click(screen.getByRole('button', { name: 'Account: Work (owner@work.invalid)' }))
  expect(document.querySelectorAll('.account-menu-row .account-mark img')).toHaveLength(2)
  menu.unmount()
  render(<AccountsSettings {...props} />)
  // Only a photo the user chose offers Use Google photo.
  fireEvent.click(screen.getByRole('button', { name: 'Photo for Work' }))
  expect(screen.queryByRole('menuitem', { name: 'Use Google photo' })).toBeNull()
  fireEvent.click(screen.getByRole('menuitem', { name: 'Choose photo…' }))
  await waitFor(() => expect(choosePhoto).toHaveBeenCalledWith({ accountId: 'work' }))
  fireEvent.click(screen.getByRole('button', { name: 'Photo for Personal' }))
  fireEvent.click(screen.getByRole('menuitem', { name: 'Use Google photo' }))
  await waitFor(() => expect(resetPhoto).toHaveBeenCalledWith({ accountId: 'personal' }))
  await waitFor(() => expect(props.onChanged).toHaveBeenCalledTimes(2))
})

it('an account with no photo keeps its letter', () => {
  Object.defineProperty(window, 'volplane', { configurable: true, value: {} })
  const view = render(<AccountsSettings {...settingsProps()} />)
  expect(view.container.querySelectorAll('.account-mark img')).toHaveLength(0)
  expect([...view.container.querySelectorAll('.account-mark')].map((mark) => mark.textContent)).toEqual(['W', 'P'])
})

it('an account that needs to reconnect says so and signs in again, on screen first', async () => {
  Object.defineProperty(window, 'volplane', { configurable: true, value: {} })
  const order: string[] = []
  const onSwitch = vi.fn(async (id: string) => void order.push(`switch:${id}`))
  const onReconnect = vi.fn(() => void order.push('connect'))
  const expired: AccountsView = {
    ...accounts,
    accounts: [accounts.accounts[0]!, { ...accounts.accounts[1]!, connection: 'expired', notice: 'Session expired. Reconnect.' }]
  }
  render(<AccountsSettings {...settingsProps({ accounts: expired, onSwitch, onReconnect })} />)
  expect(screen.getByText('Session expired. Reconnect.')).toBeTruthy()
  expect(screen.getAllByRole('button', { name: 'Reconnect owner@personal.invalid' })).toHaveLength(1)
  fireEvent.click(screen.getByRole('button', { name: 'Reconnect owner@personal.invalid' }))
  await waitFor(() => expect(order).toEqual(['switch:personal', 'connect']))
})
