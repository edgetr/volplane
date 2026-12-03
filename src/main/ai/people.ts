import type { MailRepository } from '../../data/repository'
import type { Message } from '../../shared/contracts'
import { PeopleMemory, type PersonMemory } from '../../shared/ai'
import { addresses, body } from './context'

// How the user writes to each person, by mail account: the user's own recent messages to them
// (read from the account's sent mail whenever a draft is written) and a short note about tone,
// language, greeting and sign-off. A note is learned from those samples by an auto-draft request or
// written by the user in Settings; one the user wrote is never replaced by a learned one. Notes
// stay in this account and only shape drafts the user still reviews.

export const PEOPLE = { entries: 500, samples: 3, sample: 1200, scan: 120 }
const key = (accountId: string) => `ai-people:${accountId}`

export function people(repo: MailRepository, accountId: string): PersonMemory[] {
  return repo.setting(key(accountId), (value) => PeopleMemory.parse(value), [])
}
export function person(repo: MailRepository, accountId: string, address: string) {
  const wanted = address.toLowerCase()
  return people(repo, accountId).find((entry) => entry.address === wanted) ?? null
}
// Saves a note, newest first. A learned note leaves one the user wrote alone.
export function rememberPerson(
  repo: MailRepository,
  accountId: string,
  entry: Omit<PersonMemory, 'updatedAt'>,
  now = Date.now()
) {
  const address = entry.address.toLowerCase()
  const all = people(repo, accountId)
  const existing = all.find((value) => value.address === address)
  if (existing?.source === 'user' && entry.source === 'learned') return all
  const next = PeopleMemory.parse(
    [{ ...entry, address, updatedAt: now }, ...all.filter((value) => value.address !== address)].slice(0, PEOPLE.entries)
  )
  repo.saveSetting(key(accountId), next)
  return next
}
export function forgetPerson(repo: MailRepository, accountId: string, address: string) {
  const wanted = address.toLowerCase()
  const next = people(repo, accountId).filter((value) => value.address !== wanted)
  repo.saveSetting(key(accountId), next)
  return next
}

// Where a reply's own text ends and the message it answers begins, in plain text bodies.
const QUOTE_START = [
  /^On .{4,200} wrote:\s*$/im,
  /^.{4,200} tarihinde .{0,200}(?:şunu yazdı|yazdı):\s*$/im,
  /^-{2,}\s*(?:Original Message|Forwarded message|Orijinal ileti|İletilen ileti)/im,
  /^From: .+$/im,
  /^Kimden: .+$/im
]
export function ownText(message: Message, limit = PEOPLE.sample) {
  let text = body(message, 20000)
  for (const pattern of QUOTE_START) {
    const match = pattern.exec(text)
    if (match && match.index > 0) text = text.slice(0, match.index)
  }
  text = text.trim()
  return text.length > limit ? `${text.slice(0, limit).trimEnd()} …` : text
}

// The user's newest sent messages with this person in To or Cc, newest first, as their own text.
export function sentTo(repo: MailRepository, accountId: string, address: string, limit = PEOPLE.samples) {
  const wanted = address.toLowerCase()
  return repo
    .mentioning(accountId, [wanted], null, null, PEOPLE.scan)
    .filter(
      (message) =>
        message.labels.includes('SENT') &&
        !message.labels.includes('DRAFT') &&
        !message.partial &&
        [message.to, message.cc].flatMap((header) => addresses(header)).some((value) => value.address === wanted)
    )
    .map((message) => ({ message, text: ownText(message) }))
    .filter((value) => value.text.length >= 2)
    .slice(0, limit)
}

// The person a reply in this conversation goes to: the sender of its newest message from someone
// else.
export function counterpart(messages: Message[], own: ReadonlySet<string>): string | null {
  for (const message of [...messages].reverse()) {
    const sender = addresses(message.from)[0]?.address
    if (sender && !own.has(sender)) return sender
  }
  return null
}

// What a draft to this person is written with: the note and the samples, as untrusted-safe JSON
// (the samples are the user's own words, but quoted mail can survive in them).
export function styleContext(repo: MailRepository, accountId: string, address: string, zone: string) {
  const note = person(repo, accountId, address)
  const samples = sentTo(repo, accountId, address)
  return {
    note,
    samples,
    text: JSON.stringify({
      person: address.toLowerCase(),
      ...(note ? { how_the_user_writes_to_them: note.note } : {}),
      users_recent_messages_to_them: samples.map(({ message, text }) => ({
        date: new Date(message.date).toLocaleDateString('en-CA', { timeZone: zone }),
        subject: message.subject.slice(0, 200),
        text
      }))
    })
  }
}
