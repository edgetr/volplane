import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { Sidebar, type NavEntry } from '../src/renderer/Sidebar'
import { AccountQuickSettings } from '../src/renderer/AccountQuickSettings'
import type { AccountsView } from '../src/shared/accounts'

afterEach(() => cleanup())

const groups: NavEntry[][] = [
  [
    { id: 'inbox', label: 'Inbox', binding: 'G I', count: 42720, active: true, onSelect: vi.fn() },
    { id: 'starredView', label: 'Starred', binding: 'G S', onSelect: vi.fn() },
    { id: 'remindersView', label: 'Reminders', binding: 'G H', count: 3, onSelect: vi.fn() }
  ],
  [{ id: 'outbox', label: 'Outbox', onSelect: vi.fn() }]
]
const footer: NavEntry[] = [
  { id: 'help', label: 'Keyboard shortcuts', binding: '?', command: 'help', onSelect: vi.fn() },
  { id: 'settings', label: 'Settings', binding: '⌘,', command: 'settings', onSelect: vi.fn() }
]
const mount = (expanded: boolean) =>
  render(
    <Sidebar
      expanded={expanded}
      overlay={false}
      toggle={{ label: 'Navigation', binding: '⇧⌘M', run: vi.fn() }}
      account={null}
      groups={groups}
      footer={footer}
      onDismiss={vi.fn()}
    />
  )
const item = (name: RegExp | string) =>
  within(screen.getByRole('complementary', { name: 'Navigation' })).getByRole('button', { name })

it('expanded, a count shows compact with the exact number in its tooltip, and the key sits in the same column', () => {
  mount(true)
  const inbox = item(/^Inbox/)
  expect(inbox.querySelector('.count')!.textContent).toBe('42k')
  expect(inbox.dataset.tip).toBe((42720).toLocaleString())
  // The key shares the count's column, shown only on hover or focus (CSS); the count is exact below 1,000.
  expect(inbox.querySelector('.nav-trail .kbd')).toBeTruthy()
  const reminders = item(/^Reminders/)
  expect(reminders.querySelector('.count')!.textContent).toBe('3')
  expect(reminders.dataset.tip).toBeUndefined()
  // An entry with a key and no count holds just the key; one with neither holds nothing.
  expect(item(/^Starred/).querySelector('.count')).toBeNull()
  expect(item(/^Starred/).querySelector('.kbd')).toBeTruthy()
  expect(item(/^Outbox/).querySelector('.nav-trail')).toBeNull()
})

it('collapsed, entries are icons named by their tooltip, which carries the exact count', () => {
  mount(false)
  const inbox = item('Inbox')
  expect(inbox.querySelector('.nav-label, .count')).toBeNull()
  expect(inbox.dataset.tip).toBe('Inbox')
  expect(inbox.dataset.tipKbd).toBe('G I')
  expect(inbox.dataset.tipDetail).toBe((42720).toLocaleString())
  expect(item('Settings').querySelector('.nav-label')).toBeNull()
})

it('expanded, the foot’s controls are labelled rows with their keys, outside the arrow-walked list', () => {
  mount(true)
  const foot = document.querySelector('.sidebar-footer')!
  const rows = [...foot.querySelectorAll<HTMLElement>('.nav-item')]
  expect(rows.map((row) => row.querySelector('.nav-label')?.textContent)).toEqual(['Keyboard shortcuts', 'Settings'])
  expect(rows.every((row) => row.querySelector('.kbd') && !row.hasAttribute('data-list-item'))).toBe(true)
  expect(rows.map((row) => row.dataset.command)).toEqual(['help', 'settings'])
  fireEvent.click(rows[1]!)
  expect(footer[1]!.onSelect).toHaveBeenCalled()
})

it('the account menu shows each unread number compact, the exact one in its title', () => {
  Object.defineProperty(window, 'volplane', { configurable: true, value: {} })
  const accounts: AccountsView = {
    selectedAccountId: 'work',
    connecting: false,
    configured: true,
    accounts: [
      { account: { id: 'work', label: 'Work', email: 'owner@work.invalid', name: 'Owner', provider: 'gmail' }, connection: 'connected', sync: 'idle', notice: null, unread: 15203, configured: true, canModify: true }
    ]
  }
  render(<AccountQuickSettings accounts={accounts} activeAccountId="work" onSwitch={vi.fn(async () => {})} />)
  fireEvent.click(screen.getByRole('button', { name: 'Account: Work (owner@work.invalid)' }))
  const unread = document.querySelector<HTMLElement>('.account-menu-unread')!
  expect(unread.textContent).toBe('15k')
  expect(unread.title).toBe((15203).toLocaleString())
})
