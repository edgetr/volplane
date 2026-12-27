import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor, within, fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import * as Dialog from '@radix-ui/react-dialog'
import { SettingsContent } from '../src/renderer/Settings'
import type { Ai } from '../src/renderer/Ai'
import type { Result, Status } from '../src/shared/contracts'
import { defaultWorkflow } from '../src/shared/workflow'
import { DEFAULT_SETTINGS } from '../src/shared/settings'
import { assistStubs, readyAi } from './ai-bridge-stub'

// Settings for a new user: Account, Appearance, Notifications, Mail and AI hold what they decide,
// with one Sort my inbox switch; everything else waits under Advanced. Mail (signatures, snippets,
// splits) and Advanced hold their groups closed until opened.
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})
const status: Status = {
  configured: true,
  connection: 'connected',
  account: { id: 'account', email: 'self@example.invalid', name: 'Self' },
  sync: 'idle',
  notice: null,
  lastSync: 1,
  hasMore: false,
  cachedCount: 0,
  canModify: true
}
const workflow = { state: defaultWorkflow(), splits: [] } as unknown as Result<'workflow'>
function mount(section: 'AI' | 'Mail' | 'Advanced') {
  vi.stubGlobal('volplane', {
    ...assistStubs,
    identities: async () => [],
    aiPreferences: async () => [],
    aiModels: vi.fn(async () => readyAi),
    workflow: async () => workflow,
    accounts: async () => ({ accounts: [], connecting: false }),
    onAccounts: () => () => {},
    aiStyle: async () => null,
    agents: async () => ({ agents: [], settings: { agents: {}, projects: [], folder: null }, tasks: [] }),
    onAgents: () => () => {}
  })
  render(
    <Dialog.Root open>
      <SettingsContent
        title="Settings"
        status={status}
        busy={false}
        perform={async () => {}}
        settings={DEFAULT_SETTINGS}
        update={() => {}}
        ai={{ status: readyAi, setStatus: () => {}, setup: () => {} } as unknown as Ai}
        workflow={workflow}
        workflowAccountId="account"
        reloadWorkflow={async () => {}}
        initialSection={section}
      />
    </Dialog.Root>
  )
}

it('lists six sections, and AI holds only the provider, key, model, Sort my inbox and Draft replies', async () => {
  mount('AI')
  const nav = screen.getByRole('navigation', { name: 'Settings sections' })
  expect(within(nav).getAllByRole('button').map((button) => button.textContent)).toEqual([
    'Account',
    'Appearance',
    'Notifications',
    'Mail',
    'AI',
    'Advanced'
  ])
  const providers = screen.getByRole('group', { name: 'AI provider' })
  expect(within(providers).getByRole('button', { name: 'OpenRouter', pressed: true })).toBeTruthy()
  // A working key shows no field until Replace key.
  expect(screen.queryByLabelText('OpenRouter API key')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Replace key' }))
  expect(screen.getByLabelText('OpenRouter API key')).toBeTruthy()
  // A key is all AI needs: no switch shares mail first.
  expect(screen.queryByRole('switch', { name: /Send the mail text I select/ })).toBeNull()
  expect(screen.queryAllByRole('checkbox')).toHaveLength(0)
  expect(screen.getByRole('switch', { name: /^Sort my inbox/ })).toBeTruthy()
  await waitFor(() => expect(screen.getByRole('switch', { name: /^Draft replies/ })).toBeTruthy())
  // The switches Sort my inbox replaces, and what moved to Advanced, are not here.
  for (const name of [/^Auto organize/, /^Sort new mail by topic/, /^Noise/, /^Move read Promotions/, /^Open Ask AI/])
    expect(screen.queryByRole('switch', { name })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Reload models' })).toBeNull()
  expect(screen.queryByText('Use AI keys for')).toBeNull()
})

it('Advanced keeps its groups closed until one opens, one at a time', async () => {
  mount('Advanced')
  const groups = [...document.querySelectorAll('details.settings-group')] as HTMLDetailsElement[]
  expect(groups.map((group) => group.querySelector('summary')!.textContent)).toEqual([
    'Sorting and cleanup',
    'AI provider',
    'Writing',
    'Files',
    'Coding agents'
  ])
  expect(groups.every((group) => !group.open)).toBe(true)
  expect(screen.queryByRole('switch', { name: /^Move read Promotions/ })).toBeNull()
  await userEvent.click(screen.getByText('Sorting and cleanup'))
  expect(await screen.findByRole('switch', { name: /^Move read Promotions/ })).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Organize now' })).toBeTruthy()
  await userEvent.click(screen.getByText('AI provider'))
  expect(await screen.findByRole('button', { name: 'Reload models' })).toBeTruthy()
  expect(groups[0]!.open).toBe(false)
  expect(screen.queryByRole('switch', { name: /^Move read Promotions/ })).toBeNull()
})

it('Mail holds Signatures, Snippets and Splits, closed until opened, one at a time', async () => {
  mount('Mail')
  expect(screen.getByRole('heading', { name: 'Mail' })).toBeTruthy()
  const groups = [...document.querySelectorAll('details.settings-group')] as HTMLDetailsElement[]
  expect(groups.map((group) => group.querySelector('summary')!.textContent)).toEqual(['Signatures', 'Snippets', 'Splits'])
  expect(groups.every((group) => !group.open)).toBe(true)
  await userEvent.click(screen.getByText('Snippets'))
  expect(groups[1]!.open).toBe(true)
  expect(await screen.findByRole('button', { name: 'Create snippet' })).toBeTruthy()
  await userEvent.click(screen.getByText('Signatures'))
  expect(groups[1]!.open).toBe(false)
  expect(groups[0]!.open).toBe(true)
  expect(await screen.findByRole('button', { name: 'Create signature' })).toBeTruthy()
})

it('a deep link to a moved group opens it under Mail', async () => {
  vi.stubGlobal('volplane', { ...assistStubs, identities: async () => [], workflow: async () => workflow, labels: async () => [] })
  render(
    <Dialog.Root open>
      <SettingsContent
        title="Settings"
        status={status}
        busy={false}
        perform={async () => {}}
        settings={DEFAULT_SETTINGS}
        update={() => {}}
        ai={{ status: readyAi, setStatus: () => {}, setup: () => {} } as unknown as Ai}
        workflow={workflow}
        workflowAccountId="account"
        reloadWorkflow={async () => {}}
        initialSection="Mail"
        initialGroup="Splits"
      />
    </Dialog.Root>
  )
  expect((document.querySelector('details.settings-group[open] > summary') as HTMLElement).textContent).toBe('Splits')
})
