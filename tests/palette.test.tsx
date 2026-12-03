import { aiBridgeStub } from './ai-bridge-stub'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/renderer/App'
import { paletteGroups, paletteMatches, rememberRecent } from '../src/renderer/palette'
import type { Bridge, Message, Row, Snapshot } from '../src/shared/contracts'

afterEach(() => {
  cleanup()
})

const command = (id: string, enabled = true, label = id) => ({ id, label, enabled })

describe('palette order', () => {
  it('lists up to three recent commands that can run now, newest first, each once', () => {
    let recents: string[] = []
    for (const id of ['inbox', 'starredView', 'compose', 'drafts', 'starredView'])
      recents = rememberRecent(recents, id)
    expect(recents.slice(0, 4)).toEqual(['starredView', 'drafts', 'compose', 'inbox'])
    const commands = [
      command('compose'),
      command('search'),
      command('inbox'),
      command('starredView'),
      command('drafts', false)
    ]
    const groups = paletteGroups(commands, recents)
    // Drafts can't run now, so Inbox fills the third place; no command shows twice.
    expect(groups[0]).toMatchObject({ heading: 'Recent' })
    expect(groups[0]!.items.map((c) => c.id)).toEqual(['starredView', 'compose', 'inbox'])
    expect(groups[1]!.items.map((c) => c.id)).toEqual(['search'])
    expect(groups.flatMap((group) => group.items.map((c) => c.id))).toHaveLength(4)
  })

  it('groups the conversation’s actions only while they can run', () => {
    const general = [command('compose'), command('search'), command('askAi'), command('inbox')]
    const actions = [
      command('trash'),
      command('toggleStar'),
      command('reply'),
      command('archive'),
      command('labels')
    ]
    expect(paletteGroups([...general, ...actions.map((c) => ({ ...c, enabled: false }))], []))
      .toEqual([{ heading: 'Commands', items: general }])
    const groups = paletteGroups([...general, ...actions], [])
    expect(groups.map((group) => group.heading)).toEqual(['This conversation', 'Commands'])
    expect(groups[0]!.items.map((c) => c.id)).toEqual([
      'archive',
      'reply',
      'labels',
      'toggleStar',
      'trash'
    ])
    expect(groups[1]!.items.map((c) => c.id)).toEqual(['compose', 'search', 'askAi', 'inbox'])
  })

  it('puts matches that can run before those that can’t', () => {
    const { enabled, disabled } = paletteMatches(
      [
        command('archive', false, 'Mark done'),
        command('spamView', false, 'Spam'),
        command('starredView', true, 'Starred'),
        command('search', true, 'Search mail')
      ],
      'ar',
      (c) => (c.id === 'archive' ? ['archive'] : undefined)
    )
    expect(enabled.map((c) => c.id).sort()).toEqual(['search', 'starredView'])
    expect(disabled.map((c) => c.id)).toEqual(['archive'])
  })
})

const row = (id: string): Row => ({
  id,
  from: `${id} sender <${id}@example.test>`,
  subject: `${id} subject`,
  snippet: '',
  date: 0,
  unread: false,
  count: 1,
  attachment: false,
  labels: ['INBOX']
})
const message = (threadId: string): Message => ({
  id: `${threadId}-message`,
  threadId,
  from: `${threadId} sender <${threadId}@example.test>`,
  to: 'owner@example.test',
  subject: `${threadId} subject`,
  date: 1,
  labels: ['INBOX'],
  text: 'body',
  html: '',
  attachments: []
})
function mount(rows: Row[]) {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
  Element.prototype.scrollIntoView = () => {}
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })
  })
  const snapshot: Snapshot = {
    status: {
      connection: 'connected',
      configured: true,
      account: { id: 'palette-account', email: 'owner@example.test', name: 'Owner' },
      sync: 'idle',
      notice: null,
      lastSync: 1,
      hasMore: false,
      cachedCount: rows.length,
      canModify: true
    },
    rows
  }
  const search = vi.fn(async (input: { requestId: string; query: string; source: string }) => ({
    accountId: 'palette-account',
    requestId: input.requestId,
    query: input.query,
    source: input.source,
    rows: [],
    messageIds: [],
    nextPageToken: null,
    cachedMessages: rows.length,
    partialCache: true
  }))
  window.volplane = {
    ...aiBridgeStub,
    snapshot: vi.fn(async () => snapshot),
    onStatus: () => () => {},
    onDraft: () => () => {},
    onOpenDraft: () => () => {},
    onReaderShortcut: () => () => {},
    onMenuCommand: () => () => {},
    publishCommands: vi.fn(async () => null),
    labels: vi.fn(async () => []),
    operations: vi.fn(async () => []),
    mailbox: vi.fn(async () => ({ status: snapshot.status, rows })),
    sends: vi.fn(async () => []),
    schedules: vi.fn(async () => []),
    drafts: vi.fn(async () => []),
    contactContext: vi.fn(async () => {
      throw new Error('isolated contact boundary')
    }),
    thread: vi.fn(async ({ id }: { id: string }) => ({ id, messages: [message(id)] })),
    refreshThread: vi.fn(async ({ id }: { id: string }) => ({ id, messages: [message(id)] })),
    bindReader: () => new Promise(() => {}),
    releaseReader: async () => null,
    measureMessage: async () => ({ height: 200 }),
    search,
    cancelSearch: async () => null,
    workflow: vi.fn(async () => {
      throw new Error('isolated workflow boundary')
    }),
    prepareAction: vi.fn().mockRejectedValue(new Error('isolated action boundary'))
  } as unknown as Bridge
  render(<App />)
  return { search, user: userEvent.setup() }
}
const openPalette = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.keyboard('{Meta>}k{/Meta}')
  return screen.findByRole('dialog', { name: 'Volplane commands' })
}
const headings = (dialog: HTMLElement) =>
  [...dialog.querySelectorAll('[cmdk-group-heading]')].map((node) => node.textContent)
const labels = (dialog: HTMLElement) =>
  within(dialog)
    .getAllByRole('option')
    .map((option) => option.querySelector('span')?.textContent)
const selectedLabel = (dialog: HTMLElement) =>
  dialog.querySelector('[cmdk-item][data-selected="true"] span')?.textContent

describe('command palette', () => {
  it('leads with the conversation’s actions while one is selected, and recent commands after a run', async () => {
    const { user } = mount([row('r0'), row('r1')])
    await waitFor(() => expect(document.querySelector('.mail-row.selected')).toBeTruthy())
    let dialog = await openPalette(user)
    expect(headings(dialog)).toEqual(['This conversation', 'Commands'])
    // Reply waits for the conversation to be open; Mark done, Remind me and Labels act on the row.
    expect(labels(dialog).slice(0, 3)).toEqual(['Mark done', 'Remind me', 'Labels'])
    expect(selectedLabel(dialog)).toBe('Mark done')
    // Run Starred from the palette; it comes first next time, and only there.
    await user.keyboard('Starred{Enter}')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    dialog = await openPalette(user)
    expect(headings(dialog)[0]).toBe('Recent')
    expect(labels(dialog)[0]).toBe('Starred')
    expect(labels(dialog).filter((label) => label === 'Starred')).toHaveLength(1)
  })

  it('shows no conversation group and no headings without a conversation', async () => {
    const { user } = mount([])
    await screen.findByRole('heading', { name: 'Inbox' })
    const dialog = await openPalette(user)
    expect(headings(dialog)).toEqual([])
    expect(labels(dialog)).not.toContain('Mark done')
    expect(labels(dialog)[0]).toBe('New message')
  })

  it('lists enabled matches first and selects the first of them', async () => {
    const { user } = mount([])
    await screen.findByRole('heading', { name: 'Inbox' })
    const dialog = await openPalette(user)
    await user.keyboard('arch')
    await waitFor(() => expect(selectedLabel(dialog)).toBeTruthy())
    const options = within(dialog).getAllByRole('option')
    const firstDisabled = options.findIndex((option) => option.getAttribute('aria-disabled') === 'true')
    expect(firstDisabled).toBeGreaterThan(0)
    expect(options.slice(firstDisabled).every((o) => o.getAttribute('aria-disabled') === 'true')).toBe(
      true
    )
    expect(options[0]!.getAttribute('data-selected')).toBe('true')
  })

  it('searches mail for the query from its own row', async () => {
    const { user, search } = mount([row('r0')])
    await waitFor(() => expect(document.querySelector('.mail-row.selected')).toBeTruthy())
    let dialog = await openPalette(user)
    expect(labels(dialog)).toContain('Search mail')
    await user.keyboard('quarterly report')
    expect(labels(dialog)).toContain('Search mail for “quarterly report”')
    expect(labels(dialog)).not.toContain('Search mail')
    await user.click(within(dialog).getByRole('option', { name: /Search mail for/ }))
    await waitFor(() => expect(search).toHaveBeenCalledTimes(1))
    expect(search.mock.calls[0]![0].query).toBe('quarterly report')
    expect((screen.getByRole('textbox', { name: 'Search mail' }) as HTMLInputElement).value).toBe(
      'quarterly report'
    )
    dialog = await openPalette(user)
    expect(labels(dialog)[0]).toBe('Search mail')
  })
})
