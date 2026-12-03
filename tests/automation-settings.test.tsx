import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AutomationSettings, SortInboxSetting } from '../src/renderer/AutomationSettings'
import { defaultWorkflow } from '../src/shared/workflow'
import { readyAi } from './ai-bridge-stub'
import type { Ai } from '../src/renderer/Ai'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})
it('Sort my inbox turns sorting by topic and Noise on together through main, with nothing to allow first', async () => {
  const state = defaultWorkflow()
  const saveAutomation = vi.fn(async () => ({ ...state, autoOrganize: true }))
  const aiOrganize = vi.fn(async () => ({ splits: [], cost: 0 }))
  const saveSplits = vi.fn()
  vi.stubGlobal('volplane', {
    workflow: async () => ({ state }),
    saveAutomation,
    aiOrganize,
    saveSplits
  })
  render(
    <SortInboxSetting
      accountId="account"
      email="self@example.invalid"
      state={state}
      ai={{ status: { ...readyAi } } as unknown as Ai}
      onChange={() => {}}
    />
  )
  await userEvent.click(screen.getByRole('switch', { name: /^Sort my inbox/ }))
  expect(screen.queryByRole('button', { name: 'Allow' })).toBeNull()
  expect(saveAutomation).toHaveBeenCalledWith({
    accountId: 'account',
    revision: state.revision,
    autoOrganize: true,
    topicOrganize: true,
    noiseSorting: true,
    autoCleanup: false
  })
  // Sorting by topic starts by itself after the next sync; nothing runs now.
  expect(aiOrganize).not.toHaveBeenCalled()
  expect(saveSplits).not.toHaveBeenCalled()
})
it('Sort my inbox shows on while any sorting is on, and turns all of it off together without asking', async () => {
  const state = { ...defaultWorkflow(), noiseSorting: true, autoCleanup: true }
  const saveAutomation = vi.fn(async () => state)
  vi.stubGlobal('volplane', { workflow: async () => ({ state }), saveAutomation })
  render(
    <SortInboxSetting
      accountId="account"
      email="self@example.invalid"
      state={state}
      ai={{ status: { ...readyAi } } as unknown as Ai}
      onChange={() => {}}
    />
  )
  const toggle = screen.getByRole('switch', { name: /^Sort my inbox/ }) as HTMLInputElement
  expect(toggle.checked).toBe(true)
  await userEvent.click(toggle)
  expect(saveAutomation).toHaveBeenCalledWith({
    accountId: 'account',
    revision: state.revision,
    autoOrganize: false,
    topicOrganize: false,
    noiseSorting: false,
    autoCleanup: true
  })
})

it('the organize line names what Organize now will use; the last run, with its own model and cost, sits in its summary', () => {
  const run = (provider: 'openrouter' | 'openai', model: string, cost: number | null) => ({
    id: '00000000-0000-4000-8000-000000000001',
    accountId: 'account',
    at: 1,
    state: 'completed' as const,
    provider,
    model,
    cost,
    added: 0,
    source: { accountId: 'account', threadId: null, revision: 'a'.repeat(64), messageIds: ['m1', 'm2'], messages: [] },
    error: null
  })
  const status = {
    ...readyAi,
    provider: 'openai' as const,
    selectedModel: 'gpt-6.1-terra',
    models: [{ slug: 'gpt-6.1-terra', name: 'GPT-6.1 Terra', free: false }],
    organization: run('openrouter', 'openrouter/free', 0),
    topics: { ...run('openrouter', 'openrouter/free', 0.0042), sorted: 4, failures: 0, nextAt: 0 }
  }
  const view = (ai: Record<string, unknown>) => (
    <AutomationSettings
      accountId="account"
      state={{ ...defaultWorkflow(), autoOrganize: true, topicOrganize: true }}
      ai={{ status: { ...status, ...ai } } as unknown as Ai}
      onChange={() => {}}
    />
  )
  const { rerender } = render(view({}))
  // The note under "AI splits" is the provider and model chosen now, never the last run's.
  const row = screen.getByText('AI splits').closest('.setting-row')!
  expect(row.textContent).toContain('OpenAI GPT-6.1 Terra')
  expect(row.textContent).not.toContain('openrouter')
  expect(screen.getByText('Last run: 2 inbox messages, OpenRouter openrouter/free, $0')).toBeTruthy()
  expect(screen.getByText('OpenRouter openrouter/free, $0.0042')).toBeTruthy()
  // Without a connected provider there is no note.
  rerender(view({ connection: 'disconnected', provider: null, selectedModel: null }))
  expect(screen.getByText('AI splits').closest('.setting-row')!.textContent).toBe('AI splitsOrganize now')
})
