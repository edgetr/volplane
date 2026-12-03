// @vitest-environment node
import { expect, it } from 'vitest'
import { AiAccountPolicy, aiAuthorizationValid, explicitSender, captureLegacyAiAccount } from '../src/main/ai/accounts'
import type { MailRepository } from '../src/data/repository'
import { aiStore } from './ai-store-stub'

const work = { id: 'work', label: 'Work', email: 'owner@work.invalid', name: 'Owner' }
const personal = { id: 'personal', label: 'Personal', email: 'owner@personal.invalid', name: 'Owner' }
function repository(initial = [work]) {
  const accounts = [...initial]
  const repo = {
    ...aiStore(),
    accounts: () => accounts,
    account: (id?: string) => accounts.find((account) => account.id === (id ?? accounts[0]?.id)) ?? null
  } as unknown as MailRepository
  return { repo, accounts }
}

it('an approved send stays valid until the keys its accounts use change, or an account goes', () => {
  const { repo, accounts } = repository([work, personal])
  const policy = new AiAccountPolicy(repo)
  const authorization = policy.authorization('openrouter', [work.id, personal.id])
  // A key entered is all AI needs: nothing is allowed per account first.
  expect(aiAuthorizationValid(repo, authorization)).toBe(true)
  const workOnly = policy.authorization('openrouter', [work.id])
  // A change to another account's keys leaves this authorization; a change to Personal's ends it.
  policy.configurationChanged([personal.id])
  expect(aiAuthorizationValid(repo, authorization)).toBe(false)
  expect(aiAuthorizationValid(repo, workOnly)).toBe(true)
  policy.configurationChanged([work.id])
  expect(aiAuthorizationValid(repo, workOnly)).toBe(false)
  // An authorization made before epochs were per account follows the global epoch.
  const legacy = { ...policy.authorization('openrouter', [work.id]), configurations: undefined }
  expect(aiAuthorizationValid(repo, legacy)).toBe(true)
  policy.configurationChanged([personal.id])
  expect(aiAuthorizationValid(repo, legacy)).toBe(false)
  // An account removed meanwhile ends what named it.
  const fresh = policy.authorization('openrouter', [personal.id])
  accounts.splice(accounts.indexOf(personal), 1)
  expect(aiAuthorizationValid(repo, fresh)).toBe(false)
})

it('selects a sender only from an explicit sending clause, and a bare account answer only for a pending clarification', () => {
  const accounts = [work, personal]
  expect(explicitSender('Send this to Alex', [work])).toBeNull()
  expect(explicitSender('Send from an unknown account', accounts)).toBeNull()
  expect(explicitSender('Send using my Personal mail', accounts)?.id).toBe(personal.id)
  expect(explicitSender('Send from OWNER@WORK.INVALID', accounts)?.id).toBe(work.id)
  expect(explicitSender('Reply using my Personal account to Ali.', accounts)?.id).toBe(personal.id)
  expect(explicitSender('Send this mail to this person using my Personal mail.', accounts)?.id).toBe(personal.id)
  // Ambiguous labels never pick one.
  expect(explicitSender('Send from Personal', [personal, { ...work, label: '  PERSONAL  ' }])).toBeNull()
  for (const answer of ['Personal', 'My email is owner@personal.invalid', 'I am using my Personal account']) {
    expect(explicitSender(answer, accounts), answer).toBeNull()
    expect(explicitSender(answer, accounts, true)?.id, answer).toBe(personal.id)
  }
  for (const answer of ['My email is owner@personal.invalid or owner@work.invalid', 'I am not using my Personal account'])
    expect(explicitSender(answer, accounts, true), answer).toBeNull()
})

it('never selects a sender from negated, hypothetical, ambiguous, source-mailbox or requested-content mentions', () => {
  for (const question of [
    "Don't send it from Personal.",
    'Never use my Personal account to send this.',
    'If I sent from Personal, would Alex see the address?',
    'Could I send from Personal?',
    'Use my Personal account unless Work is available.',
    'Send from Personal or Work.',
    'Send from Work using Personal.',
    'Email Personal about the meeting',
    'Use Personal as the recipient',
    'Reply to Ali with Personal thoughts about the budget.',
    'Reply to the email from my Personal account.',
    'Forward the message with my Personal account to Alice.',
    'Write a reply telling Alice to contact me using my Personal mail.',
    'Use my Personal account as an example in a reply.',
    'Reply with exactly this body: "I am using my Personal account for family messages."',
    'Reply saying I am using my Personal account.',
    'I sent it from Personal.'
  ]) expect(explicitSender(question, [work, personal]), question).toBeNull()
})

it('freezes the original account or null before a locked AI vault can delay legacy migration', () => {
  const cached = repository([work])
  expect(captureLegacyAiAccount(cached.repo)).toBe(work.id)
  cached.accounts.push(personal)
  cached.accounts.reverse()
  expect(captureLegacyAiAccount(cached.repo)).toBe(work.id)
  const empty = repository([])
  expect(captureLegacyAiAccount(empty.repo)).toBeNull()
  empty.accounts.push(personal)
  expect(captureLegacyAiAccount(empty.repo)).toBeNull()
})
