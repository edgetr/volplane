import { aiBridgeStub } from './ai-bridge-stub'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, configure, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { App } from '../src/renderer/App'
import { MessageCard } from '../src/renderer/Reader'
import { GROUP_HEADER_HEIGHT, groupRows, itemOffsets } from '../src/renderer/date-groups'
import type { AccountsView } from '../src/shared/accounts'
import type { Bridge, Message, Row, Snapshot } from '../src/shared/contracts'
import { windowRows, type ListWindow } from '../src/shared/lists'

// Each list row writes its date once per render (MailRow.tsx): counted, to see which rows render.
const rowDates = vi.hoisted(() => ({ count: 0 }))
vi.mock('../src/renderer/ui', async (original) => {
  const actual = await original<typeof import('../src/renderer/ui')>()
  return { ...actual, rowDate: (...args: Parameters<typeof actual.rowDate>) => (rowDates.count++, actual.rowDate(...args)) }
})

// Lists load a page at a time and scroll without Load more: the keyboard carries on across pages,
// and past the conversations downloaded, older ones come from Gmail with a quiet loading row.

// Every waitFor and findBy below waits for something that does happen; a loaded machine needs far
// longer than Testing Library's one second. The wait ends the moment the thing has happened, so
// the longer limit costs nothing on a passing run.
configure({ asyncUtilTimeout: 5000 })

let testSignal: AbortSignal
let originalScrollIntoView: PropertyDescriptor | undefined
beforeEach(({ signal }) => {
  testSignal = signal
  originalScrollIntoView = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView')
  const clientHeight = Object.getOwnPropertyDescriptor(Element.prototype, 'clientHeight')!.get!
  const scrollHeight = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollHeight')!.get!
  const offsetHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight')!.get!
  // jsdom has no layout. Give the list an ordinary window's geometry so navigation exercises
  // the actual virtualized list, rather than rendering every cached row on every key.
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: Element) {
    return this.classList.contains('list-scroll') ? 640 : clientHeight.call(this)
  })
  vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: Element) {
    return this.classList.contains('list-scroll')
      ? contentHeight(this.querySelector<HTMLElement>('.inbox-list'))
      : scrollHeight.call(this)
  })
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('row') ? 40 : this.classList.contains('date-group') ? GROUP_HEADER_HEIGHT : offsetHeight.call(this)
  })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  if (originalScrollIntoView) Object.defineProperty(Element.prototype, 'scrollIntoView', originalScrollIntoView)
  else Reflect.deleteProperty(Element.prototype, 'scrollIntoView')
})

const contentHeight = (list: HTMLElement | null) =>
  list
    ? (parseFloat(list.style.paddingTop) || 0) +
      [...list.querySelectorAll<HTMLElement>(':scope > [data-item]')].reduce((sum, item) => sum + item.offsetHeight, 0) +
      (parseFloat(list.style.paddingBottom) || 0)
    : 0

// A paged list keeps every loaded row in its scroll extent, with only its viewport and overscan
// mounted. Check the full extent and the exact contiguous rendered slice, so counting DOM rows
// never mistakes virtualization for a dropped page. The date grouping has its own focused tests.
const expectWindow = (rows: readonly Row[]) => {
  const list = document.querySelector<HTMLElement>('.inbox-list')!
  expect(list).toBeTruthy()
  const items = groupRows(rows, Date.now())
  const offsets = itemOffsets(items, 40)
  const keys = items.map((item) => item.kind === 'row' ? item.row.id : `group:${item.key}`)
  const rendered = [...list.querySelectorAll<HTMLElement>(':scope > [data-item]')]
  expect(rendered.length).toBeGreaterThan(0)
  // A date header is shorter than a row. Bound by the shortest item, including a partial
  // boundary item and twelve overscan items each way, rather than assuming every item is 40px.
  const viewportHeight = list.parentElement!.clientHeight
  const maxRendered = Math.ceil(viewportHeight / Math.min(40, GROUP_HEADER_HEIGHT)) + 1 + 2 * 12
  expect(rendered.length).toBeLessThanOrEqual(maxRendered)
  const start = keys.indexOf(rendered[0]!.dataset.item!)
  expect(start).toBeGreaterThanOrEqual(0)
  expect(rendered.map((item) => item.dataset.item)).toEqual(keys.slice(start, start + rendered.length))
  expect(parseFloat(list.style.paddingTop)).toBe(offsets[start])
  expect(parseFloat(list.style.paddingBottom)).toBe(offsets.at(-1)! - offsets[start + rendered.length]!)
  expect(contentHeight(list)).toBe(offsets.at(-1))
  expect(list.parentElement!.clientHeight).toBe(640)
  expect(list.parentElement!.scrollHeight).toBe(offsets.at(-1))
}

function mount(options: {
  cached: number
  more: boolean
  firstSearchPage?: number
  backfill?: { done: number; total: number }
  compaction?: { done: number; total: number }
  // A second account, reached through the account menu, whose Inbox holds `cached` rows and no more.
  other?: { cached: number }
}) {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })
  Element.prototype.scrollIntoView = () => {}
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })
  })
  const now = Date.now()
  let cached = options.cached
  const row = (index: number): Row => ({
    id: `row-${index}`,
    from: `Sender <sender@example.test>`,
    subject: `Subject ${index}`,
    snippet: '',
    date: now - index * 10,
    unread: false,
    count: 1,
    attachment: false,
    labels: ['INBOX']
  })
  const status: Snapshot['status'] = {
    connection: 'connected',
    configured: true,
    account: { id: 'paging-account', email: 'owner@example.test', name: 'Owner' },
    sync: 'idle',
    notice: null,
    lastSync: 1,
    hasMore: options.more,
    cachedCount: cached,
    canModify: true,
    revision: 1,
    ...(options.backfill ? { backfill: options.backfill } : {}),
    ...(options.compaction ? { compaction: options.compaction } : {})
  }
  // Main's keyset paging over the cached rows (`windowRows`, as the repository pages them), new
  // arrivals on top. Once the account menu selects the other account, its rows are served.
  let arrivals = 0
  // The newest cached conversations that left the Inbox (archived on another device).
  let gone = 0
  let viewing = status.account!.id
  const otherAccount = { id: 'other-account', email: 'other@example.test', name: 'Other', label: 'Other' }
  const otherRows = () =>
    Array.from({ length: options.other?.cached ?? 0 }, (_, index) => ({ ...row(index), id: `other-${index}`, subject: `Other ${index}` }))
  const all = () =>
    viewing === otherAccount.id
      ? otherRows()
      : [
          ...Array.from({ length: arrivals }, (_, index) => ({ ...row(0), id: `arrival-${index}`, subject: `Arrival ${index}`, date: now + (index + 1) * 1000 })).reverse(),
          ...Array.from({ length: cached }, (_, index) => row(index)).slice(gone)
        ]
  const snapshot = vi.fn(async (window: ListWindow) =>
    viewing === otherAccount.id
      ? {
          status: { ...status, account: otherAccount, cachedCount: otherRows().length, hasMore: false },
          ...windowRows(all(), window),
          total: otherRows().length,
          more: false
        }
      : {
          status: { ...status, cachedCount: cached + arrivals },
          ...windowRows(all(), window),
          total: cached + arrivals,
          more: options.more
        }
  )
  const accountsView = (): AccountsView => ({
    accounts: [status.account!, otherAccount].map((account) => ({
      account,
      configured: true,
      connection: 'connected' as const,
      sync: 'idle' as const,
      notice: null,
      unread: 0,
      canModify: true
    })),
    selectedAccountId: viewing,
    connecting: false,
    configured: true
  })
  let finishOlder!: () => void
  const loadOlder = vi.fn(
    () =>
      new Promise<{ added: number; more: boolean }>((resolve) => {
        finishOlder = () => {
          cached += 40
          resolve({ added: 40, more: true })
        }
      })
  )
  const prefetch = vi.fn(async () => null)
  const rearmOlder = vi.fn(async (_input: { accountId: string; view: string }) => null)
  // Main keeps the search session's rows so far.
  const searchRows = (count: number) => Array.from({ length: count }, (_, index) => ({ ...row(index), id: `found-${index}`, subject: `Found ${index}` }))
  const search = vi.fn(async (input: { requestId: string; query: string; source: string; pageToken?: string }) => ({
    accountId: 'paging-account',
    requestId: input.requestId,
    query: input.query,
    source: input.source,
    rows: searchRows(input.pageToken ? 90 : (options.firstSearchPage ?? 60)),
    messageIds: [],
    nextPageToken: input.pageToken ? null : 'page2',
    cachedMessages: cached,
    partialCache: true as const
  }))
  let listener: (value: Snapshot['status']) => void = () => {}
  window.volplane = {
    ...aiBridgeStub,
    snapshot,
    loadOlder,
    rearmOlder,
    prefetch,
    search,
    cancelSearch: async () => null,
    ...(options.other
      ? {
          accounts: vi.fn(async () => accountsView()),
          onAccounts: () => () => {},
          selectAccount: vi.fn(async ({ accountId }: { accountId: string }) => {
            viewing = accountId
            return snapshot({})
          }),
          holdInput: vi.fn(async () => null)
        }
      : {}),
    onStatus: (value: typeof listener) => {
      listener = value
      return () => {}
    },
    onDraft: () => () => {},
    onOpenDraft: () => () => {},
    onReaderShortcut: () => () => {},
    onMenuCommand: () => () => {},
    publishCommands: vi.fn(async () => null),
    labels: vi.fn(async () => []),
    operations: vi.fn(async () => []),
    mailbox: vi.fn(async () => ({ status, rows: [] })),
    sends: vi.fn(async () => []),
    schedules: vi.fn(async () => []),
    contactContext: vi.fn(async () => {
      throw new Error('isolated contact boundary')
    }),
    thread: vi.fn(async () => new Promise(() => {})),
    workflow: vi.fn(async () => {
      throw new Error('isolated workflow boundary')
    })
  } as unknown as Bridge
  render(<App />)
  return {
    snapshot,
    loadOlder,
    rearmOlder,
    prefetch,
    search,
    expectRows: (count: number) => {
      const rows = all().slice(0, count)
      expect(rows).toHaveLength(count)
      expectWindow(rows)
    },
    expectSearchRows: (count: number) => expectWindow(searchRows(count)),
    finishOlder: () => finishOlder(),
    push: () => listener({ ...status, cachedCount: cached, revision: (status.revision ?? 0) + 1 }),
    emit: (fields: Partial<Snapshot['status']>) => listener({ ...status, cachedCount: cached, revision: (status.revision ?? 0) + 1, ...fields }),
    leave: (count: number) => {
      gone += count
      listener({ ...status, cachedCount: cached - gone, revision: (status.revision ?? 0) + 1 + gone })
    },
    arrive: () => {
      arrivals++
      listener({ ...status, cachedCount: cached + arrivals, revision: (status.revision ?? 0) + 1 + arrivals })
    }
  }
}
const selected = () => document.querySelector('.mail-row.selected')?.getAttribute('aria-label') ?? ''
// For "nothing else happened": the paging chain is promises and effects (loadNext runs from an
// effect, the bridge mocks resolve at once), with no timer in it, so what counts is the number of
// event-loop turns, not elapsed time. Each turn lets every chain pending so far finish and render
// before the next one starts; a request the view would still make is made well within 25 turns,
// however slow the machine, and a render loop that keeps asking shows on the first.
const settle = async (turns = 25) => {
  for (let turn = 0; turn < turns; turn++)
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
}
const key = async (value: string, times = 1) => {
  // A timeout does not stop an async loop by itself. Keep this test's signal so an unfinished
  // burst cannot send its remaining keys into the next test's mounted App.
  const signal = testSignal
  for (let index = 0; index < times; index++)
    await act(async () => {
      signal.throwIfAborted()
      const target = document.activeElement ?? document.body
      target.dispatchEvent(new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true }))
    })
  signal.throwIfAborted()
  if (value === 'j' || value === 'k') {
    const row = document.querySelector('.mail-row.selected')
    expect(row).toBeTruthy()
    expect(document.activeElement).toBe(row)
  }
}

// This complete 192-key paging journey takes about 30 s on the Windows laptop under suite load.
it('offers no Load more: J near the end loads the next cached rows and carries on across pages', { timeout: 60_000 }, async () => {
  const { snapshot, loadOlder, push, expectRows } = mount({ cached: 250, more: false })
  const first = await screen.findByRole('button', { name: /Selected.*Subject 0\./ })
  act(() => first.focus())
  expect(screen.queryByRole('button', { name: /Load more/ })).toBeNull()
  expectRows(100)
  await key('j', 92)
  // The page after the last row: only that page crosses, not every row so far.
  await waitFor(() => expect(snapshot).toHaveBeenCalledWith({ after: { date: expect.any(Number), id: 'row-99' } }))
  await waitFor(() => expectRows(200))
  const page = await snapshot.mock.results.at(-1)!.value
  expect(page.rows).toHaveLength(100)
  // On past the first page's last row, the selection never stopping at its end.
  await key('j', 20)
  expect(selected()).toMatch(/Subject 112\./)
  // A status push reads the window again through its last row, so it keeps its 200 rows.
  snapshot.mockClear()
  await act(async () => push())
  await waitFor(() => expect(snapshot).toHaveBeenCalledWith({ through: { date: expect.any(Number), id: 'row-199' } }))
  expectRows(200)
  expect(selected()).toMatch(/Subject 112\./)
  await key('j', 80)
  await waitFor(() => expectRows(250))
  expect(selected()).toMatch(/Subject 192\./)
  expect(loadOlder).not.toHaveBeenCalled()
})

it.each(['Home', 'End', 'wait'])('keeps the chosen row when older mail arrives after %s', async (choice) => {
  const { loadOlder, finishOlder, expectRows } = mount({ cached: 60, more: true })
  const first = await screen.findByRole('button', { name: /Selected.*Subject 0\./ })
  act(() => first.focus())
  await key('End')
  await waitFor(() => expect(loadOlder).toHaveBeenCalledOnce())
  expect(document.activeElement?.getAttribute('data-thread')).toBe('row-59')
  await key('j')
  if (choice !== 'wait') await key(choice)
  await act(async () => finishOlder())
  await waitFor(() => expectRows(100))
  await settle()
  // Next is disabled while there is no next loaded row. Once the page
  // arrives, the next J crosses the boundary without skipping a message.
  const expected = choice === 'Home' ? 0 : 59
  expect(document.activeElement?.getAttribute('data-thread')).toBe(`row-${expected}`)
  expect(document.querySelector('.mail-row.selected')).toBe(document.activeElement)
  await key('j')
  expect(document.activeElement?.getAttribute('data-thread')).toBe(`row-${expected + 1}`)
})

it('past the conversations downloaded, older ones come from Gmail with a quiet loading row', { timeout: 30_000 }, async () => {
  const { snapshot, loadOlder, finishOlder, expectRows } = mount({ cached: 60, more: true })
  const first = await screen.findByRole('button', { name: /Selected.*Subject 0\./ })
  act(() => first.focus())
  await key('j', 55)
  await waitFor(() => expect(loadOlder).toHaveBeenCalledWith({ accountId: 'paging-account', view: 'INBOX' }))
  expect(await screen.findByRole('status', { name: '' })).toBeTruthy()
  expect(document.querySelector('.list-footer')?.textContent).toBe('Loading…')
  await act(async () => finishOlder())
  // The page after the last row the window had, now that the cache holds it.
  await waitFor(() => expect(snapshot).toHaveBeenLastCalledWith({ after: { date: expect.any(Number), id: 'row-59' } }))
  await waitFor(() => expectRows(100))
  expect(document.querySelector('.list-footer')).toBeNull()
  await key('j', 10)
  expect(selected()).toMatch(/Subject 65\./)
  expect(loadOlder).toHaveBeenCalledOnce()
})

it('an automatic second page lets the first search result take keyboard focus', async () => {
  const user = userEvent.setup()
  const { expectSearchRows } = mount({ cached: 60, more: false, firstSearchPage: 20 })
  const first = await screen.findByRole('button', { name: /Selected.*Subject 0\./ })
  act(() => first.focus())
  await user.keyboard('/')
  const field = await screen.findByRole('textbox', { name: 'Search mail' })
  await user.type(field, 'notes{Enter}')
  await waitFor(() => expectSearchRows(90))
  await waitFor(() => expect(document.activeElement).toBe(document.querySelector('.mail-row.selected')))
  await key('j')
  expect(selected()).toMatch(/Found 1\./)
  expect((field as HTMLInputElement).value).toBe('notes')
})

it('a search pages on as the list scrolls, the keyboard carrying on across its pages', { timeout: 30_000 }, async () => {
  const { search, loadOlder, expectSearchRows } = mount({ cached: 20, more: true })
  const first = await screen.findByRole('button', { name: /Selected.*Subject 0\./ })
  act(() => first.focus())
  const user = userEvent.setup()
  // Twenty cached rows already put an ordinary viewport near the Inbox's end. Its initial
  // fill belongs to the Inbox; only requests made after Search opens belong to this check.
  await waitFor(() => expect(loadOlder).toHaveBeenCalledOnce())
  expect(loadOlder).toHaveBeenCalledWith({ accountId: 'paging-account', view: 'INBOX' })
  await user.keyboard('/')
  await screen.findByRole('textbox', { name: 'Search mail' })
  loadOlder.mockClear()
  await user.type(await screen.findByRole('textbox', { name: 'Search mail' }), 'notes{Enter}')
  await waitFor(() => expectSearchRows(60))
  expect(screen.getByRole('status').textContent).toContain('60 conversations')
  await waitFor(() => expect(selected()).toMatch(/Found 0\./))
  await key('j', 55)
  await waitFor(() => expect(search).toHaveBeenLastCalledWith(expect.objectContaining({ query: 'notes', pageToken: 'page2' })))
  await waitFor(() => expectSearchRows(90))
  expect(screen.getByRole('status').textContent).toContain('90 conversations')
  await key('j', 20)
  expect(selected()).toMatch(/Found 75\./)
  expect(search).toHaveBeenCalledTimes(2)
  // A search's end is its own: the Inbox's older mail isn't asked for.
  expect(loadOlder).not.toHaveBeenCalled()
})

it('new mail at the top keeps the selected last row of a first page (round 1, 7)', { timeout: 30_000 }, async () => {
  const { snapshot, arrive, expectRows } = mount({ cached: 100, more: false })
  const first = await screen.findByRole('button', { name: /Selected.*Subject 0\./ })
  act(() => first.focus())
  await key('j', 99)
  expect(selected()).toMatch(/Subject 99\./)
  snapshot.mockClear()
  await act(async () => arrive())
  // Read again through the first page's last row: every row it showed, and the new one on top.
  await waitFor(() => expect(snapshot).toHaveBeenCalledWith({ through: { date: expect.any(Number), id: 'row-99' } }))
  await waitFor(() => expectRows(101))
  expect(selected()).toMatch(/Subject 99\./)
  expect(document.activeElement).toBe(document.querySelector('.mail-row.selected'))
  // The arrival is above the viewport while the cursor stays at its last row. Scroll to prove
  // it is shown at the top, then return to prove scrolling did not change the selected row.
  const scroller = document.querySelector<HTMLElement>('.list-scroll')!
  const previousTop = scroller.scrollTop
  fireEvent.scroll(scroller, { target: { scrollTop: 0 } })
  await waitFor(() => expect(document.querySelector('.mail-row')?.getAttribute('data-thread')).toBe('arrival-0'))
  expectRows(101)
  fireEvent.scroll(scroller, { target: { scrollTop: previousTop } })
  await waitFor(() => expect(selected()).toMatch(/Subject 99\./))
  expectRows(101)
  act(() => document.querySelector<HTMLElement>('.mail-row.selected')!.focus())
  expect(document.activeElement).toBe(document.querySelector('.mail-row.selected'))
})

it('a list whose every row left at once reads its first page again rather than waiting on nothing', { timeout: 30_000 }, async () => {
  const { snapshot, leave } = mount({ cached: 250, more: true })
  await screen.findByRole('button', { name: /Selected.*Subject 0\./ })
  snapshot.mockClear()
  // The whole first page was archived elsewhere while the window waited: read again through its
  // last row, the view has nothing, though the cache holds 150 older conversations.
  await act(async () => leave(100))
  await waitFor(() => expect(snapshot).toHaveBeenCalledWith({ through: { date: expect.any(Number), id: 'row-99' } }))
  await waitFor(() => expect(snapshot).toHaveBeenLastCalledWith({}))
  await screen.findByRole('button', { name: /Selected.*Subject 100\./ })
  expect(screen.queryByText('Loading…')).toBeNull()
})

it('a scan that found only conversations already cached asks for the next one at once (round 1, 6)', { timeout: 30_000 }, async () => {
  const { loadOlder } = mount({ cached: 60, more: true })
  // Ten pages of conversations already cached, then a page with 40 new ones.
  loadOlder.mockImplementationOnce(async () => ({ added: 0, more: true }))
  const first = await screen.findByRole('button', { name: /Selected.*Subject 0\./ })
  act(() => first.focus())
  await key('j', 55)
  await waitFor(() => expect(loadOlder).toHaveBeenCalledTimes(2))
  expect(document.querySelector('.list-footer')?.textContent).toBe('Loading…')
})

it('an Inbox that reached its end does not stop Starred from asking for older mail', { timeout: 30_000 }, async () => {
  const { loadOlder, snapshot } = mount({ cached: 60, more: true })
  // Gmail's Inbox listing has nothing more: the request brings nothing and says so.
  loadOlder.mockImplementationOnce(async () => ({ added: 0, more: false }))
  const first = await screen.findByRole('button', { name: /Selected.*Subject 0\./ })
  act(() => first.focus())
  await key('j', 55)
  await waitFor(() => expect(loadOlder).toHaveBeenCalledWith({ accountId: 'paging-account', view: 'INBOX' }))
  await waitFor(() => expect(snapshot).toHaveBeenCalledWith({ after: { date: expect.any(Number), id: 'row-59' } }))
  const { status } = await snapshot.mock.results[0]!.value
  const now = Date.now()
  const starred: Row[] = Array.from({ length: 30 }, (_, index) => ({
    id: `star-${index}`,
    from: 'Sender <sender@example.test>',
    subject: `Starred ${index}`,
    snippet: '',
    date: now - index * 10,
    unread: false,
    count: 1,
    attachment: false,
    labels: ['INBOX', 'STARRED']
  }))
  window.volplane.mailbox = vi.fn(async () => ({ status, rows: starred, total: 30, more: true })) as unknown as Bridge['mailbox']
  await key('g')
  await key('s')
  await waitFor(() => expect(document.querySelector('.mail-row[data-thread="star-0"]')).toBeTruthy())
  const row = await screen.findByRole('button', { name: /Selected.*Starred 0\./ })
  act(() => row.focus())
  await key('j', 25)
  // The Inbox's end is the Inbox's own: Starred asks Gmail for its older mail.
  await waitFor(() => expect(loadOlder).toHaveBeenLastCalledWith({ accountId: 'paging-account', view: 'STARRED' }))
  expect(loadOlder).toHaveBeenCalledTimes(2)
})

// A view with nothing cached mounts no list, so no viewport nears its end: its first page is asked
// for on its own, and "is empty" is said only once Gmail has nothing.
const listed = (view: string, count: number): Row[] =>
  Array.from({ length: count }, (_, index) => ({
    id: `${view.toLowerCase()}-${index}`,
    from: 'Sender <sender@example.test>',
    subject: `${view} ${index}`,
    snippet: '',
    date: Date.now() - index * 10,
    unread: false,
    count: 1,
    attachment: false,
    labels: [view]
  }))
const openTrash = async (snapshot: ReturnType<typeof mount>['snapshot']) => {
  await screen.findByText('Inbox zero')
  const { status } = await snapshot.mock.results[0]!.value
  let held: Row[] = []
  let more = true
  const mailbox = vi.fn(async () => ({ status, rows: held, total: held.length, more }))
  window.volplane.mailbox = mailbox as unknown as Bridge['mailbox']
  await key('g')
  await key('t')
  await waitFor(() => expect(mailbox).toHaveBeenCalled())
  return {
    mailbox,
    // What Gmail's listing of the view brought, as the cache holds it afterwards.
    arrive: (rows: Row[], rest: boolean) => {
      held = rows
      more = rest
    }
  }
}

it('an uncached Trash asks Gmail for its first page, with the loading row, then shows what came', { timeout: 30_000 }, async () => {
  const { snapshot, loadOlder } = mount({ cached: 0, more: false })
  let finish!: () => void
  let arrive!: (rows: Row[], rest: boolean) => void
  loadOlder.mockImplementationOnce(
    () =>
      new Promise<{ added: number; more: boolean }>((resolve) => {
        finish = () => {
          arrive(listed('TRASH', 3), false)
          resolve({ added: 3, more: false })
        }
      })
  )
  const trash = await openTrash(snapshot)
  arrive = trash.arrive
  await waitFor(() => expect(loadOlder).toHaveBeenCalledWith({ accountId: 'paging-account', view: 'TRASH' }))
  // While Gmail's answer is on its way the view is loading, not empty.
  expect(document.querySelector('.list-footer')?.textContent).toBe('Loading…')
  expect(screen.queryByText('Trash is empty')).toBeNull()
  await act(async () => finish())
  await waitFor(() => expect(document.querySelectorAll('.mail-row')).toHaveLength(3))
  expect(screen.queryByText('Trash is empty')).toBeNull()
  expect(document.querySelector('.list-footer')).toBeNull()
  expect(loadOlder).toHaveBeenCalledOnce()
})

it('an empty Trash that Gmail confirms empty says so and does not ask again', { timeout: 30_000 }, async () => {
  const { snapshot, loadOlder } = mount({ cached: 0, more: false })
  loadOlder.mockImplementation(async () => ({ added: 0, more: false }))
  // The listing keeps saying it has more, so only the stall guard can stop the asking.
  await openTrash(snapshot)
  await waitFor(() => expect(loadOlder).toHaveBeenCalledOnce())
  expect(loadOlder).toHaveBeenCalledWith({ accountId: 'paging-account', view: 'TRASH' })
  expect(await screen.findByText('Trash is empty')).toBeTruthy()
  expect(document.querySelector('.list-footer')).toBeNull()
  // Nothing changed in the mail cache, however often the window renders.
  await settle()
  expect(loadOlder).toHaveBeenCalledOnce()
  expect(screen.getByText('Trash is empty')).toBeTruthy()
})

// Gmail's listing of Trash, Spam or Starred ended for the session, and mail reaches the view
// afterwards (sync ignores uncached conversations there): opening the view or refreshing it starts
// its listing over from the newest page, once.
const endedTrash = async () => {
  const mounted = mount({ cached: 0, more: false })
  let end!: () => void
  mounted.loadOlder.mockImplementationOnce(
    () =>
      new Promise<{ added: number; more: boolean }>((resolve) => {
        end = () => {
          trash.arrive([], false)
          resolve({ added: 0, more: false })
        }
      })
  )
  const trash = await openTrash(mounted.snapshot)
  await waitFor(() => expect(mounted.loadOlder).toHaveBeenCalledOnce())
  await act(async () => end())
  expect(await screen.findByText('Trash is empty')).toBeTruthy()
  // Main's re-arm opens the listing again, and what it finds is new mail.
  mounted.rearmOlder.mockClear()
  mounted.rearmOlder.mockImplementation(async () => {
    trash.arrive([], true)
    return null
  })
  mounted.loadOlder.mockImplementation(async () => {
    trash.arrive(listed('TRASH', 2), false)
    return { added: 2, more: false }
  })
  return mounted
}
it('reopening a Trash whose listing ended lists it again from the newest page, once', { timeout: 30_000 }, async () => {
  const { loadOlder, rearmOlder } = await endedTrash()
  await key('g')
  await key('i')
  await screen.findByText('Inbox zero')
  await key('g')
  await key('t')
  await waitFor(() => expect(loadOlder).toHaveBeenCalledTimes(2))
  expect(loadOlder).toHaveBeenLastCalledWith({ accountId: 'paging-account', view: 'TRASH' })
  expect(rearmOlder).toHaveBeenCalledOnce()
  expect(rearmOlder).toHaveBeenCalledWith({ accountId: 'paging-account', view: 'TRASH' })
  await waitFor(() => expect(document.querySelectorAll('.mail-row')).toHaveLength(2))
  expect(screen.queryByText('Trash is empty')).toBeNull()
  // One re-arm, one request: nothing asks again however often the window renders.
  await settle()
  expect(loadOlder).toHaveBeenCalledTimes(2)
  expect(rearmOlder).toHaveBeenCalledOnce()
})

it('Refresh in a Trash whose listing ended lists it again from the newest page, once', { timeout: 30_000 }, async () => {
  const { snapshot, loadOlder, rearmOlder } = await endedTrash()
  const refresh = vi.fn(async () => snapshot({}))
  window.volplane.refresh = refresh as unknown as Bridge['refresh']
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', metaKey: true, bubbles: true, cancelable: true }))
  })
  await waitFor(() => expect(loadOlder).toHaveBeenCalledTimes(2))
  expect(refresh).toHaveBeenCalledOnce()
  expect(rearmOlder).toHaveBeenCalledOnce()
  expect(rearmOlder).toHaveBeenCalledWith({ accountId: 'paging-account', view: 'TRASH' })
  await waitFor(() => expect(document.querySelectorAll('.mail-row')).toHaveLength(2))
  await settle()
  expect(loadOlder).toHaveBeenCalledTimes(2)
  expect(rearmOlder).toHaveBeenCalledOnce()
})

it('reopening a Trash of 300 cached conversations asks for the newest page at once, wherever the list is, and shows what is new on top', { timeout: 30_000 }, async () => {
  const { snapshot, loadOlder, rearmOlder } = mount({ cached: 0, more: false })
  await screen.findByText('Inbox zero')
  const { status } = await snapshot.mock.results[0]!.value
  let held = listed('TRASH', 300)
  let more = true
  const mailbox = vi.fn(async (input: ListWindow) => ({ status, ...windowRows(held, input), total: held.length, more }))
  window.volplane.mailbox = mailbox as unknown as Bridge['mailbox']
  // Gmail's listing of Trash ended on the first open: nothing new.
  loadOlder.mockImplementationOnce(async () => {
    more = false
    return { added: 0, more: false }
  })
  await key('g')
  await key('t')
  await waitFor(() => expectWindow(held.slice(0, 100)))
  await waitFor(() => expect(loadOlder).toHaveBeenCalledOnce())
  await settle()
  expect(loadOlder).toHaveBeenCalledOnce()
  // A conversation reaches Trash on Gmail; sync ignores it, so only the re-armed listing finds it.
  rearmOlder.mockClear()
  rearmOlder.mockImplementation(async () => {
    more = true
    return null
  })
  loadOlder.mockImplementation(async () => {
    held = [{ ...listed('TRASH', 1)[0]!, id: 'trash-new', subject: 'TRASH new', date: Date.now() + 1000 }, ...held]
    more = false
    return { added: 1, more: false }
  })
  await key('g')
  await key('i')
  await screen.findByText('Inbox zero')
  await key('g')
  await key('t')
  // The list sits at its top, far from its end: the request still goes out, once.
  await waitFor(() => expect(loadOlder).toHaveBeenCalledTimes(2))
  expect(loadOlder).toHaveBeenLastCalledWith({ accountId: 'paging-account', view: 'TRASH' })
  expect(rearmOlder).toHaveBeenCalledOnce()
  await waitFor(() => expect(document.querySelector('.mail-row')?.getAttribute('data-thread')).toBe('trash-new'))
  expectWindow(held.slice(0, 101))
  await settle()
  expect(loadOlder).toHaveBeenCalledTimes(2)
  expect(rearmOlder).toHaveBeenCalledOnce()
})

it('switching back to an account restores its Trash and lists it again from the newest page, once', { timeout: 30_000 }, async () => {
  const { snapshot, loadOlder, rearmOlder } = mount({ cached: 0, more: false, other: { cached: 3 } })
  await screen.findByText('Inbox zero')
  const { status } = await snapshot.mock.results[0]!.value
  const rows = listed('TRASH', 3)
  const mailbox = vi.fn(async () => ({ status, rows, total: rows.length, more: true }))
  window.volplane.mailbox = mailbox as unknown as Bridge['mailbox']
  loadOlder.mockImplementation(async () => ({ added: 0, more: false }))
  await key('g')
  await key('t')
  await waitFor(() => expect(document.querySelectorAll('.mail-row')).toHaveLength(3))
  await waitFor(() => expect(loadOlder).toHaveBeenCalledOnce())
  fireEvent.click(await screen.findByRole('button', { name: /^Account:/ }))
  fireEvent.click(await screen.findByRole('menuitemradio', { name: /^Other/ }))
  await screen.findByRole('button', { name: /Selected.*Other 0\./ })
  rearmOlder.mockClear()
  loadOlder.mockClear()
  fireEvent.click(await screen.findByRole('button', { name: /^Account:/ }))
  fireEvent.click(await screen.findByRole('menuitemradio', { name: /^owner@example.test/ }))
  // Its Trash comes back as it was left, and is listed again from the newest page.
  await waitFor(() => expect(loadOlder).toHaveBeenCalledOnce())
  expect(loadOlder).toHaveBeenCalledWith({ accountId: 'paging-account', view: 'TRASH' })
  expect(rearmOlder).toHaveBeenCalledOnce()
  expect(rearmOlder).toHaveBeenCalledWith({ accountId: 'paging-account', view: 'TRASH' })
  expect(document.querySelectorAll('.mail-row')).toHaveLength(3)
  await settle()
  expect(loadOlder).toHaveBeenCalledOnce()
})

it('a search whose page brought no rows but names a next one pages on', { timeout: 30_000 }, async () => {
  const { search } = mount({ cached: 0, more: false })
  await screen.findByText('Inbox zero')
  const found = listed('INBOX', 2).map((row, index) => ({ ...row, id: `found-${index}`, subject: `Found ${index}` }))
  const pages = vi.fn(async (input: { requestId: string; query: string; source: string; pageToken?: string }) => ({
    accountId: 'paging-account',
    requestId: input.requestId,
    query: input.query,
    source: input.source,
    rows: input.pageToken ? found : [],
    messageIds: [],
    nextPageToken: input.pageToken ? null : 'page2',
    cachedMessages: 0,
    partialCache: true as const
  }))
  window.volplane.search = pages as unknown as Bridge['search']
  const user = userEvent.setup()
  await user.keyboard('/')
  await user.type(await screen.findByRole('textbox', { name: 'Search mail' }), 'notes{Enter}')
  await waitFor(() => expect(pages).toHaveBeenLastCalledWith(expect.objectContaining({ query: 'notes', pageToken: 'page2' })))
  await waitFor(() => expect(document.querySelectorAll('.mail-row')).toHaveLength(2))
  expect(pages).toHaveBeenCalledTimes(2)
  expect(screen.queryByText('No matching messages')).toBeNull()
  expect(search).not.toHaveBeenCalled()
})

// This journey delivers 250 separate keys across an account switch and three virtualized pages.
// Its ceiling allows the jsdom work on Windows; the page/cursor assertions still prove every key.
it('older mail still loading for one account does not hold back another account\'s pages', { timeout: 60_000 }, async () => {
  const { snapshot, loadOlder, finishOlder, expectRows } = mount({ cached: 60, more: true, other: { cached: 250 } })
  const first = await screen.findByRole('button', { name: /Selected.*Subject 0\./ })
  act(() => first.focus())
  await key('j', 55)
  await waitFor(() => expect(loadOlder).toHaveBeenCalledWith({ accountId: 'paging-account', view: 'INBOX' }))
  expect(document.querySelector('.list-footer')?.textContent).toBe('Loading…')
  // Account A's request for older mail is still on its way when the other account is chosen.
  fireEvent.click(await screen.findByRole('button', { name: /^Account:/ }))
  fireEvent.click(await screen.findByRole('menuitemradio', { name: /^Other/ }))
  const start = await screen.findByRole('button', { name: /Selected.*Other 0\./ })
  expectRows(100)
  // A's loading row is A's own.
  expect(document.querySelector('.list-footer')).toBeNull()
  act(() => start.focus())
  // The other account's own next page is held back, so it is in flight when A's request ends.
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  const read = snapshot.getMockImplementation()!
  snapshot.mockImplementation(async (request: ListWindow) => {
    if (request.after) await held
    return read(request)
  })
  await key('j', 92)
  await waitFor(() => expect(snapshot).toHaveBeenCalledWith({ after: { date: expect.any(Number), id: 'other-99' } }))
  // A's late answer touches nothing of the other account's: no rows, no second page request.
  await act(async () => finishOlder())
  await key('j', 3)
  expect(snapshot.mock.calls.filter(([request]) => request.after)).toHaveLength(1)
  expectRows(100)
  expect(document.querySelector('.mail-row[data-thread^="row-"]')).toBeNull()
  expect(loadOlder).toHaveBeenCalledOnce()
  await act(async () => release())
  await waitFor(() => expectRows(200))
  // The other account carries on to the end of its cache.
  await key('j', 100)
  await waitFor(() => expectRows(250))
  expect(document.querySelector('.mail-row[data-thread^="row-"]')).toBeNull()
  expect(document.querySelector('.list-footer')).toBeNull()
  expect(loadOlder).toHaveBeenCalledOnce()
})

it('downloads the bodies around the selected row ahead of opening, and says what the background download is doing', { timeout: 30_000 }, async () => {
  const { prefetch } = mount({ cached: 20, more: true, backfill: { done: 1240, total: 5000 } })
  const first = await screen.findByRole('button', { name: /Selected.*Subject 0\./ })
  act(() => first.focus())
  await waitFor(() =>
    expect(prefetch).toHaveBeenCalledWith({ accountId: 'paging-account', threadIds: ['row-0', 'row-1', 'row-2', 'row-3'] })
  )
  await key('j', 2)
  await waitFor(() =>
    expect(prefetch).toHaveBeenLastCalledWith({
      accountId: 'paging-account',
      threadIds: ['row-2', 'row-3', 'row-4', 'row-5', 'row-1', 'row-0']
    })
  )
  // The download is a bar beside Refresh, filled as far as it got; Refresh itself doesn't turn.
  const bar = screen.getByRole('progressbar', { name: 'Downloading mail: 1,240 of ~5,000' })
  expect(bar.getAttribute('aria-valuenow')).toBe('1240')
  expect(bar.querySelector<HTMLElement>('.background-progress-track > span')!.style.width).toBe('24.8%')
  expect(document.querySelector('.activity-button')!.classList.contains('busy')).toBe(false)
})

it('a message only listed so far shows its snippet while its body downloads, or says to reconnect', () => {
  const message: Message = {
    id: 'm',
    threadId: 't',
    from: 'Ada <ada@example.test>',
    to: 'owner@example.test',
    subject: 'Hello',
    date: Date.now(),
    labels: ['INBOX'],
    text: '',
    html: '',
    preview: 'The first lines of the message',
    attachments: [],
    partial: { attachments: false }
  }
  const card = (connected: boolean) =>
    render(
      <MessageCard
        message={message}
        accountId="a"
        accountEmail="owner@example.test"
        dark={false}
        expanded
        active
        onFocus={() => {}}
        onToggle={() => {}}
        connected={connected}
      />
    )
  const online = card(true)
  expect(online.container.querySelector('.message-partial-text')?.textContent).toBe('The first lines of the message')
  expect(screen.getByRole('status').textContent).toBe('Loading message…')
  expect(online.container.querySelector('iframe')).toBeNull()
  online.unmount()
  const offline = card(false)
  expect(screen.getByRole('status').textContent).toBe('Reconnect to read this message.')
  offline.unmount()
  // Opening read the conversation and the message is still only listed: its download failed.
  render(
    <MessageCard
      message={message}
      accountId="a"
      accountEmail="owner@example.test"
      dark={false}
      expanded
      active
      onFocus={() => {}}
      onToggle={() => {}}
      connected
      loading={false}
    />
  )
  expect(screen.getByRole('status').textContent).toBe('This message couldn’t be downloaded.')
})

it('a view opened under the Unread filter asks the cache for unread conversations on its first read', { timeout: 30_000 }, async () => {
  const { snapshot } = mount({ cached: 0, more: false })
  await screen.findByText('Inbox zero')
  await act(async () => {
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'U', shiftKey: true, bubbles: true, cancelable: true }))
  })
  await screen.findByText('No unread conversations')
  const { status } = await snapshot.mock.results[0]!.value
  const mailbox = vi.fn(async () => ({ status, rows: [], total: 0, more: false }))
  window.volplane.mailbox = mailbox as unknown as Bridge['mailbox']
  await key('g')
  await key('t')
  await waitFor(() => expect(mailbox).toHaveBeenCalled())
  expect((mailbox.mock.calls[0] as unknown[])[0]).toMatchObject({ view: 'TRASH', unread: true })
})

it('a view read before the Unread filter was turned on reads its first page again under it', { timeout: 30_000 }, async () => {
  const { snapshot } = mount({ cached: 0, more: false })
  await screen.findByText('Inbox zero')
  const { status } = await snapshot.mock.results[0]!.value
  // Starred shows read conversations first; its end is the last of them.
  const starred = listed('STARRED', 3).map((row) => ({ ...row, unread: false }))
  const mailbox = vi.fn(async () => ({ status, rows: starred, total: 3, rest: true, more: false }))
  window.volplane.mailbox = mailbox as unknown as Bridge['mailbox']
  await key('g')
  await key('s')
  await waitFor(() => expect(document.querySelectorAll('.mail-row')).toHaveLength(3))
  await key('g')
  await key('i')
  await act(async () => {
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'U', shiftKey: true, bubbles: true, cancelable: true }))
  })
  await screen.findByText('No unread conversations')
  mailbox.mockClear()
  await key('g')
  await key('s')
  await waitFor(() => expect(mailbox).toHaveBeenCalled())
  const request = (mailbox.mock.calls[0] as unknown[])[0] as Record<string, unknown>
  expect(request).toMatchObject({ view: 'STARRED', unread: true })
  expect(request.through).toBeUndefined()
})

it('reads the list again only when mail changed, not for the background download’s progress', { timeout: 30_000 }, async () => {
  const { snapshot, push, arrive } = mount({ cached: 20, more: false })
  await screen.findByRole('button', { name: /Selected.*Subject 0\./ })
  // No message is shown here, so the window keeps no frame anchor (Reader.tsx, FrameAnchor) and no
  // process for one.
  expect(document.querySelectorAll('iframe.frame-anchor')).toHaveLength(0)
  await settle()
  const operations = window.volplane.operations as unknown as ReturnType<typeof vi.fn>
  // The revision the window read at, then status that changed no mail (the download's progress).
  await act(async () => push())
  await settle()
  snapshot.mockClear()
  operations.mockClear()
  for (let turn = 0; turn < 5; turn++) await act(async () => push())
  await settle()
  expect(snapshot).not.toHaveBeenCalled()
  expect(operations).not.toHaveBeenCalled()
  // Mail changed: one read of the list and of the journal.
  await act(async () => arrive())
  await settle()
  expect(snapshot).toHaveBeenCalledTimes(1)
  expect(operations).toHaveBeenCalledTimes(1)
})

it('renders no row again for a status event, and only the two rows the cursor leaves and reaches for J', { timeout: 30_000 }, async () => {
  const { push } = mount({ cached: 30, more: false })
  const first = await screen.findByRole('button', { name: /Selected.*Subject 0\./ })
  act(() => first.focus())
  await settle()
  rowDates.count = 0
  // Status with no mail changed, then a revision that read the list again with the same rows.
  for (let turn = 0; turn < 3; turn++) await act(async () => push())
  await settle()
  expect(window.volplane.snapshot).toHaveBeenCalled()
  expect(rowDates.count).toBe(0)
  await key('j')
  await settle()
  expect(selected()).toMatch(/Subject 1\./)
  expect(rowDates.count).toBe(2)
})

it('times each view chosen, from the keys to its rows drawn (perf-marks.ts)', { timeout: 30_000 }, async () => {
  const { snapshot } = mount({ cached: 10, more: false })
  const first = await screen.findByRole('button', { name: /Selected.*Subject 0\./ })
  act(() => first.focus())
  const { status } = await snapshot.mock.results[0]!.value
  window.volplane.mailbox = vi.fn(async () => ({ status, rows: listed('STARRED', 3), total: 3, rest: false, more: false })) as unknown as Bridge['mailbox']
  performance.clearMeasures()
  await key('g')
  await key('s')
  await waitFor(() => expect(document.querySelectorAll('.mail-row')).toHaveLength(3))
  await waitFor(() => expect(performance.getEntriesByName('volplane:view', 'measure')).toHaveLength(1))
  // A generous limit for a test machine: the cache answers at once here.
  expect(performance.getEntriesByName('volplane:view', 'measure')[0]!.duration).toBeLessThan(1000)
})

it('the one-time shrinking of an earlier cache shows in the same quiet bar, filled by its own count', async () => {
  mount({ cached: 20, more: false, compaction: { done: 6000, total: 30000 } })
  const bar = await screen.findByRole('progressbar', { name: 'Reducing the space your mail takes: 6,000 of 30,000' })
  expect(bar.querySelector<HTMLElement>('.background-progress-track > span')!.style.width).toBe('20%')
})

it('reads the list again when a timer changed with no mail changed, as a snooze missed in sleep returns (review P2)', { timeout: 30_000 }, async () => {
  const { snapshot, emit } = mount({ cached: 20, more: false })
  await screen.findByRole('button', { name: /Selected.*Subject 0\./ })
  await act(async () => emit({ schedules: 3, reminders: 1 }))
  await settle()
  snapshot.mockClear()
  // pending → overdue: the same reminder count and mail revision, a new schedule revision.
  await act(async () => emit({ schedules: 4, reminders: 1 }))
  await settle()
  expect(snapshot).toHaveBeenCalledTimes(1)
})

it('dismissal cannot turn a failed search into no matches, and retry starts over', async () => {
  const user = userEvent.setup()
  const { search } = mount({ cached: 60, more: false })
  search.mockRejectedValueOnce(new Error('Search failed')).mockRejectedValueOnce(new Error('Search failed'))
  await screen.findByRole('button', { name: /Selected.*Subject 0\./ })
  await user.keyboard('/')
  const field = await screen.findByRole('textbox', { name: 'Search mail' })
  await user.type(field, 'notes{Enter}')
  await user.click(await screen.findByRole('button', { name: 'Dismiss error' }))
  expect(screen.getByText('Search unavailable')).toBeTruthy()
  await user.click(screen.getByRole('button', { name: 'Search again' }))
  expect(await screen.findByText('Search failed')).toBeTruthy()
  await user.click(screen.getByRole('button', { name: 'Search again' }))
  await waitFor(() => expect(selected()).toMatch(/Found 0\./))
  expect(search).toHaveBeenCalledTimes(3)
  expect(screen.queryByText('Search unavailable')).toBeNull()
})

it('cancelling a search page keeps the rows and never reuses its expired token', async () => {
  const user = userEvent.setup()
  const { search } = mount({ cached: 60, more: false, firstSearchPage: 3, other: { cached: 3 } })
  const read = search.getMockImplementation()!
  let finish!: () => void
  search.mockImplementationOnce(read).mockImplementationOnce((input) =>
    new Promise((resolve) => { finish = () => resolve(read(input)) })
  )
  const first = await screen.findByRole('button', { name: /Selected.*Subject 0\./ })
  act(() => first.focus())
  await user.keyboard('/')
  await user.type(await screen.findByRole('textbox', { name: 'Search mail' }), 'notes{Enter}')
  await user.click(await screen.findByRole('button', { name: 'Cancel' }))
  await act(async () => finish())
  act(() => document.querySelector<HTMLElement>('.mail-row.selected')!.focus())
  await key('j')
  expect(selected()).toMatch(/Found 1\./)
  expect(search).toHaveBeenCalledTimes(2)
  for (let i = 0; i < 2; i++) {
    fireEvent.click(screen.getByRole('button', { name: /^Account:/ }))
    fireEvent.click(await screen.findByRole('menuitemradio', { name: /^Other/ }))
    await screen.findByRole('button', { name: /Selected.*Other 0\./ })
    expect(screen.queryByRole('button', { name: 'Search again' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /^Account:/ }))
    fireEvent.click(await screen.findByRole('menuitemradio', { name: /^owner@example.test/ }))
    await screen.findByRole('button', { name: 'Search again' })
    expect(search).toHaveBeenCalledTimes(2)
  }
  await user.click(screen.getByRole('button', { name: 'Search again' }))
  await waitFor(() => expect(search).toHaveBeenCalledTimes(4))
  expect(search.mock.calls[2]![0].requestId).not.toBe(search.mock.calls[0]![0].requestId)
  expect(search.mock.calls[2]![0].pageToken).toBeUndefined()
})
