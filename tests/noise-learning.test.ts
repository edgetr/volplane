// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import type { MailRepository } from '../src/data/repository'
import { PersonalWorkflow } from '../src/main/mail/workflow'
import type { Thread } from '../src/shared/contracts'
import { noiseSource, NOISE_EXAMPLES } from '../src/shared/noise'
import { defaultWorkflow, WorkflowState } from '../src/shared/workflow'

// Supplemental temporal probes, with synthetic mail and transactional in-memory storage.
// Native persistence and migration are exercised separately in workflow-native-check.ts.
afterEach(() => vi.useRealTimers())
const thread = (id = 'pitch'): Thread => ({ id, messages: [{
  id: `${id}-1`, threadId: id, from: 'seller@example.invalid', to: 'owner@example.invalid',
  subject: 'An offer', text: 'Would you like this?', html: '', date: 1,
  labels: ['INBOX'], attachments: []
}] })
function harness() {
  const states = new Map(['a', 'b'].map((id) => [id, defaultWorkflow()]))
  const threads = new Map(['a', 'b'].map((id) => [id, new Map([['pitch', thread()]])]))
  let fail = false
  const repo = {
    thread: (account: string, id: string) => structuredClone(threads.get(account)?.get(id) ?? null),
    workflow: (account: string) => structuredClone(states.get(account)!),
    editWorkflow: (account: string, revision: number, edit: (value: WorkflowState) => void) => {
      const state = structuredClone(states.get(account)!)
      if (state.revision !== revision) throw new Error('Settings changed')
      edit(state)
      state.revision++
      const value = WorkflowState.parse(state)
      if (fail) throw new Error('Storage failed')
      states.set(account, value)
      return structuredClone(value)
    }
  } as unknown as MailRepository
  const owner = new PersonalWorkflow(repo, (id) => {
    if (!states.has(id)) throw new Error('Wrong account')
    return { id, email: `${id}@example.invalid`, name: id }
  }, () => {})
  const state = (account = 'a') => repo.workflow(account)
  const correct = (classification: 'noise' | 'notNoise' | 'default' | 'important', account = 'a', id = 'pitch') =>
    owner.correct({ accountId: account, threadId: id, classification,
      expectedCorrectionRevision: state(account).correctionRevisions[id] ?? 0,
      source: noiseSource(threads.get(account)!.get(id)!)! })
  const undo = (revision: number, account = 'a', id = 'pitch') => owner.correct({
    accountId: account, threadId: id, classification: 'default',
    expectedCorrectionRevision: revision, undo: true
  })
  const forget = (id?: string, account = 'a') => owner.forgetNoiseFeedback({
    accountId: account, revision: state(account).revision, ...(id ? { threadId: id } : {})
  })
  return { owner, threads, states, state, correct, undo, forget, fail: (value: boolean) => { fail = value } }
}

it('learns only explicit Noise choices, keeps the latest label and removes it on automatic sorting', () => {
  const h = harness()
  h.states.get('a')!.topics.pitch = { split: null, manual: false, noise: true, noiseMessageId: 'pitch-1' }
  expect(h.state().noiseFeedback).toEqual([])
  const first = h.correct('noise')
  expect(first.noiseFeedback).toEqual([{ source: noiseSource(thread()), classification: 'noise',
    correctionRevision: first.correctionRevisions.pitch, correctedAt: expect.any(Number) }])
  const opposite = h.correct('notNoise')
  expect(opposite.noiseFeedback).toHaveLength(1)
  expect(opposite.noiseFeedback[0]!.classification).toBe('notNoise')
  const reset = h.correct('default')
  expect(reset.corrections.pitch).toBeUndefined()
  expect(reset.noiseFeedback).toEqual([])
  expect(reset.topicEpoch).toBeGreaterThan(opposite.topicEpoch)
  h.owner.correct({ accountId: 'a', threadId: 'pitch', classification: 'noise' })
  expect(h.state().noiseFeedback).toEqual([])
})

it('rejects changed or forged observed mail before changing the override or saved example', () => {
  const h = harness(), observed = noiseSource(thread())!
  h.correct('noise')
  h.threads.get('a')!.get('pitch')!.messages.push({ ...thread().messages[0]!, id: 'new-reply', date: 2 })
  const before = h.state()
  expect(() => h.owner.correct({ accountId: 'a', threadId: 'pitch', classification: 'notNoise', source: observed })).toThrow('changed')
  const current = noiseSource(h.threads.get('a')!.get('pitch')!)!
  expect(() => h.owner.correct({ accountId: 'a', threadId: 'pitch', classification: 'notNoise', source: { ...current, text: 'forged' } })).toThrow('changed')
  expect(h.state()).toEqual(before)
})

it('Undo restores the exact earlier snapshot after newer mail, including opposite labels and automatic sorting', () => {
  const h = harness()
  const first = h.correct('noise'), original = first.noiseFeedback[0]!
  h.threads.get('a')!.get('pitch')!.messages.push({ ...thread().messages[0]!, id: 'new-reply', date: 2, text: 'A wanted reply' })
  expect(h.state().noiseFeedback[0]).toEqual(original)
  const opposite = h.correct('notNoise')
  expect(opposite.noiseFeedback[0]!.source.messageId).toBe('new-reply')
  const restored = h.undo(opposite.correctionRevisions.pitch!)
  expect(restored.corrections.pitch).toBe('noise')
  expect(restored.noiseFeedback).toEqual([original])
  const reset = h.correct('default')
  expect(reset.noiseFeedback).toEqual([])
  expect(h.undo(reset.correctionRevisions.pitch!).noiseFeedback).toEqual([original])
})

it('guards Undo against later same-value choices but allows unrelated edits and isolates accounts', () => {
  const h = harness(), first = h.correct('noise')
  h.correct('notNoise'); h.correct('noise')
  expect(() => h.undo(first.correctionRevisions.pitch!)).toThrow('undone')
  const current = h.correct('notNoise')
  h.correct('noise', 'b')
  h.threads.get('a')!.set('other', thread('other'))
  h.correct('noise', 'a', 'other')
  expect(h.undo(current.correctionRevisions.pitch!).corrections.pitch).toBe('noise')
  expect(h.state('b').noiseFeedback[0]!.classification).toBe('noise')
})

it('a failed transaction leaves correction, example and the earlier Undo receipt intact', () => {
  const h = harness(), first = h.correct('noise'), before = h.state()
  h.fail(true)
  expect(() => h.correct('notNoise')).toThrow('Storage failed')
  expect(h.state()).toEqual(before)
  h.fail(false)
  expect(h.undo(first.correctionRevisions.pitch!).noiseFeedback).toEqual([])
})

it('Forget keeps the override, invalidates correction Undo and has its own account-bound Undo', () => {
  const h = harness(), first = h.correct('noise')
  h.correct('notNoise', 'b')
  const removed = h.forget('pitch')
  expect(removed.state.corrections.pitch).toBe('noise')
  expect(removed.state.noiseFeedback).toEqual([])
  expect(removed.state.topicEpoch).toBeGreaterThan(first.topicEpoch)
  expect(() => h.undo(first.correctionRevisions.pitch!)).toThrow('undone')
  expect(() => h.owner.restoreNoiseFeedback({ accountId: 'b', token: removed.token })).toThrow('undone')
  const restored = h.owner.restoreNoiseFeedback({ accountId: 'a', token: removed.token })
  expect(restored.noiseFeedback).toEqual(first.noiseFeedback)
  expect(restored.corrections.pitch).toBe('noise')
  expect(h.state('b').noiseFeedback).toHaveLength(1)
  expect(() => h.undo(first.correctionRevisions.pitch!)).toThrow('undone')
  expect(() => h.owner.restoreNoiseFeedback({ accountId: 'a', token: removed.token })).toThrow('undone')
})

it('Reset invalidates receipts that could resurrect removed examples, and later learning fences Forget Undo', () => {
  const h = harness()
  h.correct('noise')
  const reset = h.correct('default')
  h.forget()
  expect(() => h.undo(reset.correctionRevisions.pitch!)).toThrow('undone')
  h.correct('noise')
  const removed = h.forget()
  h.correct('notNoise')
  expect(() => h.owner.restoreNoiseFeedback({ accountId: 'a', token: removed.token })).toThrow('undone')
  expect(h.state().noiseFeedback[0]!.classification).toBe('notNoise')
})

it('bounds retained examples without deleting older manual overrides, and expires transient Undo', () => {
  vi.useFakeTimers(); vi.setSystemTime(100000)
  const h = harness()
  for (let index = 0; index <= NOISE_EXAMPLES; index++) {
    const id = `pitch-${index}`
    h.threads.get('a')!.set(id, thread(id)); h.correct('noise', 'a', id)
  }
  expect(h.state().noiseFeedback).toHaveLength(NOISE_EXAMPLES)
  expect(h.state().noiseFeedback.some((value) => value.source.threadId === 'pitch-0')).toBe(false)
  expect(h.state().corrections['pitch-0']).toBe('noise')
  const last = h.correct('noise'), removed = h.forget('pitch')
  vi.advanceTimersByTime(10001)
  expect(() => h.undo(last.correctionRevisions.pitch!)).toThrow('undone')
  expect(() => h.owner.restoreNoiseFeedback({ accountId: 'a', token: removed.token })).toThrow('undone')
})

it('bounds captured content and includes only the newest eligible incoming message', () => {
  const source = thread()
  source.messages[0] = { ...source.messages[0]!, from: 'x'.repeat(300), subject: 's'.repeat(300), text: 't'.repeat(2000) }
  source.messages.push({ ...source.messages[0]!, id: 'sent', date: 3, labels: ['SENT'] })
  const captured = noiseSource(source)!
  expect([captured.from.length, captured.subject.length, captured.text.length]).toEqual([200, 180, 800])
  expect(captured.messageId).toBe('pitch-1')
  expect(captured.replied).toBe(true)
})
