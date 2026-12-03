import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AiSetupCard } from '../src/renderer/AiSetupCard'
import { keyProvider, recommendedModel, type AiStatus } from '../src/shared/ai'
import { readyAi } from './ai-bridge-stub'
import type { Ai } from '../src/renderer/Ai'

// The Inbox's AI setup: one key, its provider told by its prefix (or asked), checked by main
// against the provider's models. The key is all AI needs: nothing to allow after it.
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('tells the provider from the key’s prefix, and asks when it doesn’t say', () => {
  expect(keyProvider('sk-ant-api03-abcdefghijklmnopqrstuv')).toBe('anthropic')
  expect(keyProvider('  sk-or-v1-abcdefghijklmnopqrstuv ')).toBe('openrouter')
  expect(keyProvider('sk-proj-abcdefghijklmnopqrstuv')).toBe('openai')
  expect(keyProvider('sk-abcdefghijklmnopqrstuv')).toBe('openai')
  expect(keyProvider('AIzaSyabcdefghijklmnop')).toBeNull()
})

it('a new key starts on a fast, inexpensive model, and never a paid one on OpenRouter', () => {
  const models = (...slugs: string[]) => slugs.map((slug) => ({ slug }))
  expect(recommendedModel('anthropic', models('claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'))).toBe('claude-haiku-5-5')
  expect(recommendedModel('openai', models('gpt-6.1', 'gpt-6.1-mini', 'gpt-6.1-mini-2026-09-01'))).toBe('gpt-6.1-mini')
  expect(recommendedModel('openrouter', models('anthropic/claude-opus-5-5', 'openrouter/free'))).toBe('openrouter/free')
  expect(recommendedModel('openai', models('gpt-7'))).toBe('gpt-7')
  expect(recommendedModel('openai', [])).toBeNull()
})

function mount(setKey: (input: { provider: string; key: string; accountId: string }) => Promise<AiStatus>) {
  const aiSetKey = vi.fn(setKey)
  vi.stubGlobal('volplane', { aiSetKey })
  let status: AiStatus | null = null
  const ai = { status, setStatus: vi.fn((value: AiStatus) => (status = value)) } as unknown as Ai
  const close = vi.fn(),
    dismiss = vi.fn()
  const view = render(<AiSetupCard ai={ai} accountId="account" onClose={close} onDismiss={dismiss} />)
  return { aiSetKey, ai, close, dismiss, view }
}

it('verifies a pasted key with its provider, and that sets AI up', async () => {
  const { aiSetKey, close } = mount(async ({ provider }) => ({
    ...readyAi,
    provider: provider as 'anthropic',
    selectedModel: 'claude-haiku-5-5'
  }))
  await userEvent.type(screen.getByLabelText('API key'), 'sk-ant-api03-abcdefghijklmnopqrstuv')
  await userEvent.click(screen.getByRole('button', { name: 'Continue' }))
  expect(aiSetKey).toHaveBeenCalledWith({ provider: 'anthropic', key: 'sk-ant-api03-abcdefghijklmnopqrstuv', accountId: 'account' })
  await waitFor(() => expect(close).toHaveBeenCalled())
  expect(screen.queryByRole('button', { name: 'Allow' })).toBeNull()
})

it('a key whose prefix doesn’t say asks which provider with three buttons', async () => {
  const { aiSetKey } = mount(async ({ provider }) => ({ ...readyAi, provider: provider as 'openrouter' }))
  await userEvent.type(screen.getByLabelText('API key'), 'custom-key-0123456789')
  await userEvent.click(screen.getByRole('button', { name: 'Continue' }))
  expect(aiSetKey).not.toHaveBeenCalled()
  const choice = screen.getByRole('group', { name: 'Which provider is this key for?' })
  expect([...choice.querySelectorAll('button')].map((button) => button.textContent)).toEqual(['OpenAI', 'Anthropic', 'OpenRouter'])
  await userEvent.click(screen.getByRole('button', { name: 'OpenRouter' }))
  expect(aiSetKey).toHaveBeenCalledWith({ provider: 'openrouter', key: 'custom-key-0123456789', accountId: 'account' })
})

it('a key the provider refuses says so and keeps the key to fix', async () => {
  const { close } = mount(async () => {
    throw new Error('Anthropic rejected this API key. Check it and try again.')
  })
  await userEvent.type(screen.getByLabelText('API key'), 'sk-ant-api03-wrongwrongwrongwrong')
  await userEvent.click(screen.getByRole('button', { name: 'Continue' }))
  expect((await screen.findByRole('alert')).textContent).toContain('rejected this API key')
  expect((screen.getByLabelText('API key') as HTMLInputElement).value).toBe('sk-ant-api03-wrongwrongwrongwrong')
  expect(close).not.toHaveBeenCalled()
})

it('Not now puts the card away', async () => {
  const first = mount(async () => readyAi)
  await userEvent.click(screen.getByRole('button', { name: 'Not now' }))
  expect(first.dismiss).toHaveBeenCalled()
  expect(first.close).not.toHaveBeenCalled()
})

it('a key typed for one account never goes to another: switching accounts clears it, and a check started for the first is left behind', async () => {
  let finish!: (value: AiStatus) => void
  const aiSetKey = vi.fn(() => new Promise<AiStatus>((resolve) => (finish = resolve)))
  vi.stubGlobal('volplane', { aiSetKey })
  const ai = { status: null, setStatus: vi.fn() } as unknown as Ai
  const card = (accountId: string) => <AiSetupCard ai={ai} accountId={accountId} onClose={() => {}} onDismiss={() => {}} />
  const view = render(card('a'))
  await userEvent.type(screen.getByLabelText('API key'), 'sk-ant-api03-abcdefghijklmnopqrstuv')
  view.rerender(card('b'))
  expect((screen.getByLabelText('API key') as HTMLInputElement).value).toBe('')
  expect((screen.getByRole('button', { name: 'Continue' }) as HTMLButtonElement).disabled).toBe(true)
  // A check started on the first account answers after the switch: nothing of it reaches the second.
  view.rerender(card('a'))
  await userEvent.type(screen.getByLabelText('API key'), 'sk-ant-api03-abcdefghijklmnopqrstuv')
  await userEvent.click(screen.getByRole('button', { name: 'Continue' }))
  expect(aiSetKey).toHaveBeenCalledWith({ provider: 'anthropic', key: 'sk-ant-api03-abcdefghijklmnopqrstuv', accountId: 'a' })
  view.rerender(card('b'))
  await act(async () => finish({ ...readyAi, provider: 'anthropic' }))
  expect(ai.setStatus).not.toHaveBeenCalled()
  expect(aiSetKey).toHaveBeenCalledTimes(1)
})
