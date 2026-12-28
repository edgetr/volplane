import { StrictMode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import * as Dialog from '@radix-ui/react-dialog'
import { SortInboxSetting } from '../src/renderer/AutomationSettings'
import { NoiseLearning } from '../src/renderer/NoiseLearning'
import { AutoDraftSettings } from '../src/renderer/AiAssist'
import { SettingsContent } from '../src/renderer/Settings'
import type { Ai } from '../src/renderer/Ai'
import type { NoiseExample } from '../src/shared/noise'
import type { Result, Status } from '../src/shared/contracts'
import { defaultWorkflow, type WorkflowState } from '../src/shared/workflow'
import { DEFAULT_SETTINGS } from '../src/shared/settings'
import { assistStubs, readyAi } from './ai-bridge-stub'

vi.mock('../src/renderer/AiProvider', async (original) => ({
  ...(await original<typeof import('../src/renderer/AiProvider')>()),
  AiProviderSettings: () => null
}))
vi.mock('../src/renderer/Ai', async (original) => ({
  ...(await original<typeof import('../src/renderer/Ai')>()),
  WritingPreferences: () => null
}))

const example = (
  index: number,
  classification: NoiseExample['classification'] = 'noise'
): NoiseExample => ({
  source: {
    messageId: `message_${index}`,
    threadId: `thread_${index}`,
    from: `sender${index}@example.invalid`,
    subject: `Subject ${index}`,
    text: `Recorded excerpt ${index}`,
    date: index,
    replied: false
  },
  classification,
  correctionRevision: index,
  correctedAt: index + 100
})
const deferred = <T,>() => {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}
const workflow = (state: WorkflowState): Result<'workflow'> => ({
  state,
  splits: [],
  cachedInboxThreads: 0,
  cachedMessages: 0,
  coverage: 'downloaded_inbox',
  overlap: true
})
const aiFor = (accountId = 'account', fields: Partial<NonNullable<Ai['status']>> = {}): Ai =>
  ({ status: { ...readyAi, accountId, ...fields } }) as Ai
const keys = () => userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
let server: WorkflowState
let api: {
  workflow: ReturnType<typeof vi.fn>
  forgetNoiseFeedback: ReturnType<typeof vi.fn>
  restoreNoiseFeedback: ReturnType<typeof vi.fn>
  saveAutomation: ReturnType<typeof vi.fn>
  aiOrganize: ReturnType<typeof vi.fn>
  aiCancel: ReturnType<typeof vi.fn>
}
const changed = vi.fn()
beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  changed.mockReset()
  server = {
    ...defaultWorkflow(),
    revision: 7,
    noiseFeedback: [example(1), example(2, 'notNoise')],
    corrections: { thread_1: 'noise' }
  }
  let receipt: { token: string; epoch: number; examples: NoiseExample[] } | null = null
  let sequence = 0
  api = {
    workflow: vi.fn(async () => workflow(server)),
    saveAutomation: vi.fn(async () => server),
    aiOrganize: vi.fn(async () => ({ splits: [] })),
    aiCancel: vi.fn(async () => null),
    forgetNoiseFeedback: vi.fn(
      async ({ revision, threadId }: { revision: number; threadId?: string }) => {
        if (revision !== server.revision) throw new Error('Examples changed. Reload and try again.')
        const removed = server.noiseFeedback.filter(
          (item) => !threadId || item.source.threadId === threadId
        )
        const previous = server.noiseFeedback
        server = {
          ...server,
          revision: server.revision + 1,
          topicEpoch: server.topicEpoch + 1,
          noiseFeedback: server.noiseFeedback.filter((item) => !removed.includes(item))
        }
        const token = `00000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}`
        receipt = { token, epoch: server.topicEpoch, examples: previous }
        return { state: server, token }
      }
    ),
    restoreNoiseFeedback: vi.fn(async ({ token }: { token: string }) => {
      if (!receipt || receipt.token !== token || receipt.epoch !== server.topicEpoch)
        throw new Error('Examples changed. This Undo is no longer available.')
      server = {
        ...server,
        revision: server.revision + 1,
        topicEpoch: server.topicEpoch + 1,
        noiseFeedback: receipt.examples
      }
      receipt = null
      return server
    })
  }
  vi.stubGlobal('volplane', { ...assistStubs, ...api })
})
afterEach(() => {
  cleanup()
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('Sort my inbox turns Noise on with sorting by topic at once and keeps fresh cleanup settings', async () => {
  server = { ...server, revision: 19, autoOrganize: false, topicOrganize: true, autoCleanup: true }
  render(
    <SortInboxSetting
        email="self@example.invalid"
      accountId="account"
      state={defaultWorkflow()}
      ai={aiFor('account')}
      onChange={changed}
    />
  )
  const noise = screen.getByRole('switch', { name: /^Sort my inbox/ })
  expect(noise.closest('[inert]')).toBeNull()
  await keys().click(noise)
  expect(api.saveAutomation).toHaveBeenCalledWith({
    accountId: 'account',
    revision: 19,
    autoOrganize: true,
    topicOrganize: true,
    noiseSorting: true,
    includeDeliveries: true,
    autoCleanup: true
  })
  expect(api.aiOrganize).not.toHaveBeenCalled()
})

it('does not enable Noise while AI settings are still for another account', async () => {
  render(
    <SortInboxSetting
      email="self@example.invalid"
      accountId="account"
      state={server}
      ai={aiFor('another')}
      onChange={changed}
    />
  )
  await keys().click(screen.getByRole('switch', { name: /^Sort my inbox/ }))
  expect(api.workflow).not.toHaveBeenCalled()
  expect(api.saveAutomation).not.toHaveBeenCalled()
  expect(api.aiOrganize).not.toHaveBeenCalled()
})

it('Sort my inbox turns Noise and sorting off together through the automation owner', async () => {
  server = {
    ...server,
    autoOrganize: true,
    topicOrganize: true,
    noiseSorting: true,
    autoCleanup: true
  }
  render(
    <SortInboxSetting
        email="self@example.invalid"
      accountId="account"
      state={server}
      ai={aiFor('account')}
      onChange={changed}
    />
  )
  await keys().click(screen.getByRole('switch', { name: /^Sort my inbox/ }))
  expect(api.saveAutomation).toHaveBeenCalledWith({
    accountId: 'account',
    revision: 7,
    autoOrganize: false,
    topicOrganize: false,
    noiseSorting: false,
    autoCleanup: true
  })
  expect(api.aiOrganize).not.toHaveBeenCalled()
})

it('without an AI key, Sort my inbox and Draft replies show off and cannot be switched, whatever is saved', async () => {
  server = { ...server, autoOrganize: true, topicOrganize: true, noiseSorting: true }
  const saveAutoDraft = vi.fn()
  vi.stubGlobal('volplane', {
    ...assistStubs,
    ...api,
    aiAutoDraftStatus: vi.fn(async () => ({
      settings: { enabled: true, enabledAt: 1, allow: [], block: [] },
      running: false,
      drafted: 0,
      skipped: 0,
      cost: null,
      error: null
    })),
    aiSaveAutoDraft: saveAutoDraft
  })
  const ai = aiFor('account', { connection: 'disconnected', provider: null })
  render(
    <>
      <SortInboxSetting email="self@example.invalid" accountId="account" state={server} ai={ai} onChange={changed} />
      <AutoDraftSettings ai={ai} accountId="account" part="switch" />
    </>
  )
  const sort = screen.getByRole('switch', { name: /^Sort my inbox/ })
  const drafts = await screen.findByRole('switch', { name: /^Draft replies/ })
  for (const control of [sort, drafts] as HTMLInputElement[]) {
    expect(control.checked).toBe(false)
    expect(control.disabled).toBe(true)
  }
  await keys().click(sort)
  await keys().click(drafts)
  expect(api.saveAutomation).not.toHaveBeenCalled()
  expect(saveAutoDraft).not.toHaveBeenCalled()
})

it('fences a delayed workflow read before a Noise save across account switching', async () => {
    const read = deferred<Result<'workflow'>>()
    const ai = aiFor('account')
    api.workflow.mockReturnValueOnce(read.promise)
    const { rerender } = render(
      <SortInboxSetting email="self@example.invalid" accountId="account" state={server} ai={ai} onChange={changed} />
    )
    await keys().click(screen.getByRole('switch', { name: /^Sort my inbox/ }))
    rerender(
      <SortInboxSetting
        email="self@example.invalid"
        accountId="other"
        state={defaultWorkflow()}
        ai={aiFor('other')}
        onChange={changed}
      />
    )
    await act(async () => {
      read.resolve(workflow(server))
    })
    expect(api.saveAutomation).not.toHaveBeenCalled()
    expect(api.aiOrganize).not.toHaveBeenCalled()
    expect(changed).not.toHaveBeenCalled()
    expect(screen.queryByRole('status')).toBeNull()
})

it.each(['provider', 'model'] as const)(
  'does not enable Noise after its %s changes during the fresh read',
  async (field) => {
    const held = deferred<Result<'workflow'>>()
    api.workflow.mockReturnValueOnce(held.promise)
    const view = render(
      <SortInboxSetting email="self@example.invalid" accountId="account" state={server} ai={aiFor()} onChange={changed} />
    )
    await keys().click(screen.getByRole('switch', { name: /^Sort my inbox/ }))
    const change = field === 'provider' ? { provider: 'openai' as const } : { selectedModel: 'another-model' }
    view.rerender(
      <SortInboxSetting
        email="self@example.invalid"
        accountId="account"
        state={server}
        ai={aiFor('account', change)}
        onChange={changed}
      />
    )
    await act(async () => held.resolve(workflow(server)))
    expect(api.saveAutomation).not.toHaveBeenCalled()
    expect(api.aiOrganize).not.toHaveBeenCalled()
  }
)

it('forgets one immediately, retains the conversation override and restores only through the main receipt', async () => {
  render(<NoiseLearning accountId="account" state={server} onChange={changed} />)
  await keys().click(screen.getByRole('button', { name: 'Forget Subject 1' }))
  expect(api.forgetNoiseFeedback).toHaveBeenCalledWith({
    accountId: 'account',
    revision: 7,
    threadId: 'thread_1'
  })
  // Main's answer may land after the click returns on a slower machine.
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Forget Subject 1' })).toBeNull())
  expect(server.corrections.thread_1).toBe('noise')
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Forget Subject 2' }))
  expect(changed).toHaveBeenCalledOnce()
  await keys().click(screen.getByRole('button', { name: 'Undo' }))
  expect(api.restoreNoiseFeedback).toHaveBeenCalledWith({
    accountId: 'account',
    token: '00000000-0000-4000-8000-000000000001'
  })
  expect(await screen.findByRole('button', { name: 'Forget Subject 1' })).toBeTruthy()
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Forget Subject 1' }))
  expect(changed).toHaveBeenCalledTimes(2)
})

it('forgets all without a confirmation and restores the returned state through Undo', async () => {
  render(<NoiseLearning accountId="account" state={server} onChange={changed} />)
  await keys().click(screen.getByRole('button', { name: 'Forget all' }))
  await screen.findByRole('button', { name: 'Undo' })
  expect(api.forgetNoiseFeedback).toHaveBeenCalledWith({ accountId: 'account', revision: 7 })
  expect(screen.queryAllByRole('button', { name: /^Forget Subject/ })).toHaveLength(0)
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Undo' }))
  await keys().click(screen.getByRole('button', { name: 'Undo' }))
  expect(screen.getAllByRole('button', { name: /^Forget Subject/ })).toHaveLength(2)
})

it('retains a valid Undo after a recoverable restore failure and lets the same receipt be retried', async () => {
  render(<NoiseLearning accountId="account" state={server} onChange={changed} />)
  await keys().click(screen.getByRole('button', { name: 'Forget all' }))
  await screen.findByRole('button', { name: 'Undo' })
  api.restoreNoiseFeedback.mockRejectedValueOnce(new Error('Could not save examples. Try again.'))
  // Unrelated workflow edits do not invalidate main's learning receipt.
  server = { ...server, revision: server.revision + 1 }
  await keys().click(screen.getByRole('button', { name: 'Undo' }))
  expect(screen.getByRole('alert').textContent).toContain('Could not save examples.')
  expect(screen.getByRole('button', { name: 'Undo' })).toHaveProperty('disabled', false)
  expect(screen.queryAllByRole('button', { name: /^Forget Subject/ })).toHaveLength(0)
  await keys().click(screen.getByRole('button', { name: 'Undo' }))
  expect(api.restoreNoiseFeedback).toHaveBeenNthCalledWith(1, {
    accountId: 'account',
    token: '00000000-0000-4000-8000-000000000001'
  })
  expect(api.restoreNoiseFeedback).toHaveBeenNthCalledWith(2, {
    accountId: 'account',
    token: '00000000-0000-4000-8000-000000000001'
  })
  expect(screen.getAllByRole('button', { name: /^Forget Subject/ })).toHaveLength(2)
  expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
})

it('a stale Undo reports the conflict, reloads and never resurrects an old correction', async () => {
  render(<NoiseLearning accountId="account" state={server} onChange={changed} />)
  await keys().click(screen.getByRole('button', { name: 'Forget Subject 1' }))
  await screen.findByRole('button', { name: 'Undo' })
  server = {
    ...server,
    revision: server.revision + 1,
    topicEpoch: server.topicEpoch + 1,
    noiseFeedback: [example(1, 'notNoise'), example(2)]
  }
  await keys().click(screen.getByRole('button', { name: 'Undo' }))
  expect(screen.getByRole('alert').textContent).toContain('This Undo is no longer available')
  const row = screen.getByRole('button', { name: 'Forget Subject 1' }).closest('.noise-example')!
  expect(within(row as HTMLElement).getByText('Not Noise')).toBeTruthy()
  expect(api.workflow).toHaveBeenCalledWith({ accountId: 'account' })
  expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
})

it('fences a delayed Forget result after switching away and back, and prevents duplicate writes', async () => {
  const held = deferred<Result<'forgetNoiseFeedback'>>()
  api.forgetNoiseFeedback.mockReturnValueOnce(held.promise)
  const view = render(<NoiseLearning accountId="account" state={server} onChange={changed} />)
  const button = screen.getByRole('button', { name: 'Forget Subject 1' })
  fireEvent.click(button)
  fireEvent.click(button)
  expect(api.forgetNoiseFeedback).toHaveBeenCalledOnce()
  view.rerender(<NoiseLearning accountId="other" state={defaultWorkflow()} onChange={changed} />)
  view.rerender(<NoiseLearning accountId="account" state={defaultWorkflow()} onChange={changed} />)
  await act(async () => held.resolve({ state: { ...server, revision: 9 }, token: 'old' }))
  expect(changed).not.toHaveBeenCalled()
  expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Forget Subject 1' })).toBeNull()
})

it('fences a delayed Undo after changing accounts', async () => {
  const held = deferred<WorkflowState>()
  api.restoreNoiseFeedback.mockReturnValueOnce(held.promise)
  const view = render(<NoiseLearning accountId="account" state={server} onChange={changed} />)
  await keys().click(screen.getByRole('button', { name: 'Forget all' }))
  await screen.findByRole('button', { name: 'Undo' })
  changed.mockClear()
  await keys().click(screen.getByRole('button', { name: 'Undo' }))
  view.rerender(<NoiseLearning accountId="other" state={defaultWorkflow()} onChange={changed} />)
  await act(async () => held.resolve({ ...server, noiseFeedback: [example(1)] }))
  expect(changed).not.toHaveBeenCalled()
  expect(api.workflow).not.toHaveBeenCalled()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Forget Subject 1' })).toBeNull()
})

it('works after StrictMode effect replay and does not intercept Escape', async () => {
  const escape = vi.fn()
  render(
    <StrictMode>
      <div onKeyDown={(event) => event.key === 'Escape' && escape()}>
        <NoiseLearning accountId="account" state={server} onChange={changed} />
      </div>
    </StrictMode>
  )
  await keys().click(screen.getByRole('button', { name: 'Forget Subject 1' }))
  ;(await screen.findByRole('button', { name: 'Undo' })).focus()
  await keys().keyboard('{Escape}')
  expect(escape).toHaveBeenCalledOnce()
})

it('Advanced shows learned examples with sorting off and hides the previous account snapshot while reloading', async () => {
  const state = workflow(server)
  const status: Status = {
    configured: true,
    connection: 'connected',
    account: { id: 'account', email: 'self@example.invalid', name: 'Self' },
    revision: 0,
    lastSync: null,
    sync: 'idle',
    notice: null,
    hasMore: false,
    cachedCount: 0,
    canModify: true
  }
  const held = deferred<Result<'workflow'>>()
  api.workflow.mockReturnValue(held.promise)
  const page = (accountId: string) => (
    <Dialog.Root open>
      <SettingsContent
        title="Settings"
        status={{ ...status, account: { ...status.account!, id: accountId } }}
        busy={false}
        perform={async () => {}}
        settings={DEFAULT_SETTINGS}
        update={() => {}}
        ai={aiFor(accountId)}
        workflow={state}
        workflowAccountId="account"
        reloadWorkflow={changed}
        initialSection="Advanced"
        initialGroup="Sorting and cleanup"
      />
    </Dialog.Root>
  )
  const view = render(page('account'))
  expect(screen.getByRole('switch', { name: /^Move read Promotions/ })).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Forget Subject 1' })).toBeTruthy()
  view.rerender(page('other'))
  expect(screen.queryByRole('button', { name: 'Forget Subject 1' })).toBeNull()
  // Nothing is shown for the other account until its own examples are read, and nothing without any.
  expect(screen.queryByRole('region', { name: 'Noise corrections' })).toBeNull()
  await act(async () => held.resolve(workflow(defaultWorkflow())))
  expect(screen.queryByRole('region', { name: 'Noise corrections' })).toBeNull()
})

it('does not trust an unowned workflow on initial Settings mount for another account', async () => {
  const previous = workflow(server)
  server = { ...server, noiseFeedback: [example(9)] }
  const status: Status = {
    configured: true,
    connection: 'connected',
    account: { id: 'other', email: 'other@example.invalid', name: 'Other' },
    sync: 'idle',
    notice: null,
    lastSync: null,
    hasMore: false,
    cachedCount: 0,
    canModify: true
  }
  render(
    <Dialog.Root open>
      <SettingsContent
        title="Settings"
        status={status}
        busy={false}
        perform={async () => {}}
        settings={DEFAULT_SETTINGS}
        update={() => {}}
        ai={aiFor('other')}
        workflow={previous}
        reloadWorkflow={changed}
        initialSection="Advanced"
        initialGroup="Sorting and cleanup"
      />
    </Dialog.Root>
  )
  expect(screen.queryByRole('button', { name: 'Forget Subject 1' })).toBeNull()
  await waitFor(() => expect(screen.getByRole('button', { name: 'Forget Subject 9' })).toBeTruthy())
  await keys().click(screen.getByRole('button', { name: 'Forget all' }))
  expect(api.forgetNoiseFeedback).toHaveBeenCalledWith({ accountId: 'other', revision: 7 })
  expect(screen.queryByRole('button', { name: 'Forget Subject 1' })).toBeNull()
})
