import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import * as Dialog from '@radix-ui/react-dialog'
import { AiProviderSettings } from '../src/renderer/AiProvider'
import { SettingsContent } from '../src/renderer/Settings'
import type { Ai } from '../src/renderer/Ai'
import type { Result, Status } from '../src/shared/contracts'
import type { AiStatus } from '../src/shared/ai'
import { defaultWorkflow } from '../src/shared/workflow'
import { DEFAULT_SETTINGS } from '../src/shared/settings'
import { assistStubs, readyAi } from './ai-bridge-stub'

// Settings → AI shows a Reasoning control under Model only for a model that takes one, with that
// model's own levels in the provider's names; nothing of it waits under Advanced.
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})
const reasoningModel = {
  slug: 'gpt-6.1-sol',
  name: 'gpt-6.1-sol',
  reasoning: { levels: ['low', 'medium', 'high', 'xhigh', 'max'] as const, default: 'medium' as const }
}
const openai = (overrides: Partial<AiStatus> = {}): AiStatus => ({
  ...readyAi,
  provider: 'openai',
  providers: readyAi.providers.map((value) =>
    value.provider === 'openai' ? { ...value, configured: true, lastFour: '9012', verifiedAt: 1 } : value
  ),
  accountId: 'account',
  models: [
    { ...reasoningModel, reasoning: { ...reasoningModel.reasoning, levels: [...reasoningModel.reasoning.levels] } },
    { slug: 'gpt-4.1', name: 'gpt-4.1' }
  ],
  selectedModel: 'gpt-6.1-sol',
  ...overrides
})
const trigger = (name: RegExp) => screen.queryByRole('button', { name })

it('shows the selected model\'s own levels under Model, with the provider\'s default named', async () => {
  const changed = openai({ reasoning: 'xhigh' })
  const aiReasoning = vi.fn(async () => changed)
  vi.stubGlobal('volplane', { aiReasoning })
  const onChange = vi.fn()
  render(<AiProviderSettings status={openai()} onChange={onChange} />)
  // Under the Model row, ahead of mail sharing.
  const rows = [...document.querySelectorAll('.setting-row')].map((row) => row.textContent ?? '')
  expect(rows.findIndex((row) => row.startsWith('Reasoning'))).toBe(rows.findIndex((row) => row.startsWith('Model')) + 1)
  await userEvent.click(screen.getByRole('button', { name: 'Reasoning: Default (medium)' }))
  expect(screen.getAllByRole('menuitemradio').map((item) => item.textContent)).toEqual([
    'Default (medium)',
    'Low',
    'Medium',
    'High',
    'Xhigh',
    'Max'
  ])
  await userEvent.click(screen.getByRole('menuitemradio', { name: 'Xhigh' }))
  expect(aiReasoning).toHaveBeenCalledWith({ effort: 'xhigh', model: 'gpt-6.1-sol', accountId: 'account' })
  await waitFor(() => expect(onChange).toHaveBeenCalledWith(changed))
})

it('shows the level chosen for the model, and nothing for a model that takes none', () => {
  const { rerender } = render(<AiProviderSettings status={openai({ reasoning: 'max' })} onChange={vi.fn()} />)
  expect(trigger(/^Reasoning: Max$/)).toBeTruthy()
  // A level the model no longer offers reads as the default.
  rerender(<AiProviderSettings status={openai({ reasoning: 'none' })} onChange={vi.fn()} />)
  expect(trigger(/^Reasoning: Default \(medium\)$/)).toBeTruthy()
  rerender(<AiProviderSettings status={openai({ selectedModel: 'gpt-4.1' })} onChange={vi.fn()} />)
  expect(trigger(/^Reasoning/)).toBeNull()
  expect(screen.queryByText('Reasoning')).toBeNull()
})

it('names no default level when the provider does not say', async () => {
  const model = { slug: 'gpt-6-astra', name: 'gpt-6-astra', reasoning: { levels: ['low' as const, 'high' as const] } }
  render(<AiProviderSettings status={openai({ models: [model], selectedModel: 'gpt-6-astra' })} onChange={vi.fn()} />)
  await userEvent.click(screen.getByRole('button', { name: 'Reasoning: Default' }))
  expect(screen.getAllByRole('menuitemradio').map((item) => item.textContent)).toEqual(['Default', 'Low', 'High'])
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
function mount(section: 'AI' | 'Advanced') {
  vi.stubGlobal('volplane', {
    ...assistStubs,
    identities: async () => [],
    aiPreferences: async () => [],
    aiModels: vi.fn(async () => openai()),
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
        ai={{ status: openai(), setStatus: () => {}, setup: () => {} } as unknown as Ai}
        workflow={workflow}
        workflowAccountId="account"
        reloadWorkflow={async () => {}}
        initialSection={section}
      />
    </Dialog.Root>
  )
}

it('the AI page holds Reasoning and the Advanced AI provider group does not', async () => {
  mount('AI')
  expect(trigger(/^Reasoning: Default \(medium\)$/)).toBeTruthy()
  cleanup()
  mount('Advanced')
  await userEvent.click(screen.getByText('AI provider'))
  expect(await screen.findByRole('button', { name: 'Reload models' })).toBeTruthy()
  expect(trigger(/^Reasoning/)).toBeNull()
  expect(within(document.body).queryByText('Reasoning')).toBeNull()
})
