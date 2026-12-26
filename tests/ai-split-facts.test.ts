import { sharedKeys } from './ai-bridge-stub'
// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import type { MailRepository } from '../src/data/repository'
import type { CredentialStore } from '../src/main/auth/credential-store'
import type { GoogleAuth } from '../src/main/auth/oauth'
import type { MailConnection } from '../src/main/mail/connection'
import { aiMail, MailService } from '../src/main/service'
import { AiService } from '../src/main/ai/service'
import type { AiKeyStore } from '../src/main/ai/keys'
import {
  addDependencies, askEligible, dependenciesCurrent, labelFacts, labelsKey,
  messageRevision, revision, splitKey, type Dependencies
} from '../src/main/ai/context'
import { knownIds, runTool, type ToolScope } from '../src/main/ai/tools'
import type { Message, Row, Thread } from '../src/shared/contracts'
import type { AiTurnRecord } from '../src/shared/ai'
import { defaultWorkflow, type WorkflowState } from '../src/shared/workflow'
import { withAiStore } from './ai-store-stub'

vi.mock('electron', () => ({ app: {}, dialog: {}, safeStorage: {}, clipboard: {} }))

// Supplemental cache-only regression: synthetic mail, real mail-service/tool/context owners,
// no credential store, provider request, Electron runtime or native SQLite binding.
const closing: { stop: () => Promise<unknown> }[] = []
afterEach(async () => {
  await Promise.all(closing.splice(0).map((service) => service.stop()))
})
const message = (id: string, threadId: string, date: number): Message => ({
  id, threadId, date, from: 'sender@example.invalid', to: 'owner@example.invalid',
  subject: 'A commercial pitch', text: 'Would this service interest you?',
  html: '', labels: ['INBOX'], attachments: []
})

function harness() {
  const accounts = ['a', 'b'].map((id) => ({ id, email: `${id}@example.invalid`, name: id }))
  const cached = new Map(accounts.map(({ id }) => [id, new Map<string, Thread>([
    ['pitch', { id: 'pitch', messages: [message('source', 'pitch', 1000)] }],
    ['unrelated', { id: 'unrelated', messages: [message('unrelated-source', 'unrelated', 500)] }]
  ])]))
  const states = new Map<string, WorkflowState>(accounts.map(({ id }) => [id, {
    ...defaultWorkflow(),
    topics: { pitch: { split: 'noise', manual: false, noise: true, messageId: 'source' } }
  }]))
  let cacheRevision = 0
  const threads = (accountId: string) => [...(cached.get(accountId)?.values() ?? [])]
  const row = (accountId: string, id: string): Row | null => {
    const thread = cached.get(accountId)?.get(id)
    if (!thread) return null
    const last = thread.messages.at(-1)!
    return {
      id, from: last.from, subject: last.subject, snippet: last.text, date: last.date,
      unread: false, attachment: false, count: thread.messages.length,
      labels: [...new Set(thread.messages.flatMap((value) => value.labels))]
    }
  }
  const repo = withAiStore({
    account: (id = 'a') => accounts.find((account) => account.id === id) ?? null,
    accounts: () => accounts,
    workflow: (id: string) => states.get(id)!,
    thread: (id: string, threadId: string) => cached.get(id)?.get(threadId) ?? null,
    cachedThreads: threads,
    cachedMessages: (id: string) => threads(id).flatMap((thread) => thread.messages).length,
    messagesById: (id: string, ids: string[]) =>
      threads(id).flatMap((thread) => thread.messages).filter((value) => ids.includes(value.id)),
    row,
    inbox: (id: string) => threads(id).flatMap((thread) => row(id, thread.id) ?? []),
    inboxKeys: (id: string) =>
      threads(id).map((thread) => {
        const value = row(id, thread.id)!
        return { id: thread.id, date: value.date, unread: value.unread }
      }),
    changedAfter: (id: string) => threads(id).map((thread) => thread.id),
    facts: (id: string, ids: string[]) =>
      new Map(threads(id).flatMap((thread) => (ids.includes(thread.id) ? [[thread.id, thread] as const] : []))),
    rows: (id: string, ids: string[]) => new Map(ids.map((threadId) => [threadId, row(id, threadId)!])),
    inboxCounts: (id: string) => ({ total: threads(id).length, unread: 0 }),
    backfill: () => [],
    revision: () => cacheRevision,
    sentFrom: () => [],
    mentioning: () => [],
    ranked: () => [],
    scopeMessages: (id: string) => ({ matched: 1, messages: threads(id)[0]!.messages }),
    sends: () => [],
    schedules: () => []
  } as unknown as MailRepository)
  const services = new Map(accounts.map(({ id }) => {
    const service = new MailService(
      repo, {} as CredentialStore, {} as GoogleAuth, () => {}, undefined,
      { accountId: id, credential: () => null, configured: () => false } as unknown as MailConnection
    )
    closing.push(service)
    return [id, service]
  }))
  // The selected account differs from the one read by these tests.
  const mail = aiMail((id = 'b') => services.get(id) ?? null)
  const records = (id: string) => ({
    draft: () => null, timers: () => [], corrections: () => mail.corrections(id)
  })
  const current = (depends: Dependencies, accountId = 'a') =>
    dependenciesCurrent(repo, accountId, depends, askEligible(repo, accountId, null), records(accountId))
  async function listNoise(accountId = 'a') {
    const depends: Dependencies = new Map()
    const scope: ToolScope = {
      account: accounts.find((account) => account.id === accountId)!,
      zone: 'UTC', now: 2000, signal: new AbortController().signal,
      open: null, words: 'what is in noise?', known: knownIds(), pages: new Map(),
      admit: (messages, labels) => addDependencies(depends, messages.flatMap((value) => [
        [value.id, messageRevision(value)] as const,
        [labelsKey(value.id), labelFacts(value, labels?.(value) ?? [])] as const
      ]), 400),
      track: ({ corrections = [] }) => addDependencies(depends,
        corrections.map(({ threadId, value }) => [splitKey(threadId), value] as const), 400)
    }
    const result = await runTool({ repo, mail, scope }, {
      id: 'noise-list', name: 'list_view', arguments: JSON.stringify({ view: 'split', name: 'Noise' })
    })
    expect(result.ok).toBe(true)
    expect(result.content).toContain('"thread_id":"pitch"')
    expect(depends.has(splitKey('pitch'))).toBe(true)
    return depends
  }
  return { repo, cached, states, mail, current, listNoise, advance: () => cacheRevision++ }
}

it('a newer inbox message invalidates a Noise listing and omits its stored answer on follow-up', async () => {
  const h = harness()
  const depends = await h.listNoise()
  const source = h.cached.get('a')!.get('pitch')!.messages[0]!
  const originalAssignment = structuredClone(h.states.get('a')!.topics.pitch)
  const turn: AiTurnRecord = {
    id: randomUUID(), kind: 'ask', question: 'What is in Noise?', answer: 'The pitch is in Noise.',
    provider: 'openrouter', model: 'isolated', reasoning: 'default',
    startedAt: 1000, completedAt: 2000, cost: null,
    citations: { cited: [], invalid: [] }, omitted: [], depends: [...depends],
    source: {
      accountId: 'a', threadId: null, revision: revision([source]), messageIds: [source.id],
      messages: [{ id: source.id, threadId: source.threadId, from: source.from, subject: source.subject, date: source.date }],
      subject: source.subject, context: { people: [], period: null }
    }
  }
  const chat = randomUUID()
  h.repo.saveAiTurns('a', { id: chat, kind: 'ask', threadId: null, title: 'Noise' }, [turn])
  const ai = new AiService(sharedKeys({
    vault: () => ({ provider: null, mailConsent: { openai: false, anthropic: false, openrouter: false } })
  }) as unknown as AiKeyStore, h.repo, () => {}, async () => {}, async () => {
    throw new Error('This cache-only test must never request a provider.')
  }, undefined, undefined, h.mail)
  closing.push(ai)
  const followup = { accountId: 'a', threadId: null, search: null, chat, history: [turn.id] }
  expect(h.current(depends)).toBe(true)
  const before = ai.ask(followup, 'What else is in Noise?')
  expect(before.omitted).toEqual([])
  expect(JSON.stringify(before.history)).toContain(turn.answer)

  h.cached.get('a')!.get('pitch')!.messages.push(message('new-incoming', 'pitch', 2000))
  h.advance()
  expect(h.states.get('a')!.topics.pitch).toEqual(originalAssignment)
  expect(messageRevision(source)).toBe(depends.get(source.id))
  expect(h.mail.splits('a').find((split) => split.id === 'noise')!.rows).toEqual([])
  expect(h.current(depends)).toBe(false)
  const after = ai.ask(followup, 'What else is in Noise?')
  expect(after.omitted).toEqual([turn.id])
  expect(JSON.stringify(after.history)).not.toContain(turn.answer)
})

it('keeps the dependency current after unrelated thread and unstated label changes', async () => {
  const h = harness()
  const depends = await h.listNoise()
  const before = h.mail.corrections('a').pitch
  h.cached.get('a')!.get('unrelated')!.messages.push(message('other-incoming', 'unrelated', 3000))
  h.cached.get('a')!.get('pitch')!.messages[0]!.labels.push('Label_unstated')
  h.states.get('a')!.corrections.unrelated = 'noise'
  h.states.get('a')!.revision++
  h.advance()
  expect(h.mail.corrections('a').pitch).toBe(before)
  expect(h.current(depends)).toBe(true)
})

it('reads validity from the requested account when cached thread and message IDs overlap', async () => {
  const h = harness()
  const a = await h.listNoise('a'), b = await h.listNoise('b')
  h.cached.get('b')!.get('pitch')!.messages.push(message('b-incoming', 'pitch', 2000))
  h.advance()
  expect(h.current(a, 'a')).toBe(true)
  expect(h.current(b, 'b')).toBe(false)
  expect(h.mail.corrections('a').pitch).not.toBe(h.mail.corrections('b').pitch)
})
