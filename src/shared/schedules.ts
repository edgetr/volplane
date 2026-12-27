import { z } from 'zod'
import { Id } from './id'
import { AiMailAuthorization } from './ai'

export const TimeZone = z
  .string()
  .min(1)
  .max(100)
  .refine((value) => {
    try {
      if (value !== 'UTC' && !value.includes('/')) return false
      new Intl.DateTimeFormat('en', { timeZone: value })
      return true
    } catch {
      return false
    }
  }, 'Choose a valid IANA timezone.')
const Instant = z.number().int().min(0).max(8640000000000000)
export const ScheduleObservation = z
  .object({
    historyId: z.string().min(1),
    observedAt: Instant,
    messageIds: z.array(Id).max(1000),
    replyIds: z.array(Id).max(1000)
  })
  .strict()
export const Schedule = z
  .object({
    id: Id,
    accountId: Id,
    aiAuthorization: AiMailAuthorization.optional(),
    generation: z.number().int().nonnegative(),
    kind: z.enum(['reminder', 'send']),
    state: z.enum([
      'pending',
      'someday',
      'checking',
      'queued',
      'overdue',
      'changed',
      'returned',
      'cancelled',
      'sent',
      'uncertain',
      'failed'
    ]),
    dueAt: Instant.nullable(),
    zone: TimeZone,
    condition: z.enum(['always', 'no-reply']),
    snooze: z.boolean(),
    threadId: Id.nullable(),
    draftId: Id.nullable(),
    draftRevision: z.number().int().nonnegative().nullable(),
    draftVersion: z.number().int().nonnegative().nullable(),
    subject: z.string(),
    createdAt: Instant,
    updatedAt: Instant,
    baseline: ScheduleObservation.nullable(),
    finalCheck: ScheduleObservation.nullable(),
    sendId: Id.nullable(),
    handoffAt: Instant.nullable(),
    returnedAt: Instant.nullable(),
    error: z.string().nullable()
  })
  .strict()
export type Schedule = z.infer<typeof Schedule>
export type ScheduleObservation = z.infer<typeof ScheduleObservation>
const Key = z.object({ accountId: Id, id: Id, generation: z.number().int().nonnegative() }).strict()
export const scheduleRequests = {
  schedules: z.object({ accountId: Id }).strict(),
  saveSchedule: z
    .object({
      accountId: Id,
      id: Id.optional(),
      // The creating picker can identify its own row after a lost reply.
      creationId: z.string().uuid().optional(),
      generation: z.number().int().nonnegative().optional(),
      kind: z.enum(['reminder', 'send']),
      dueAt: Instant.nullable(),
      zone: TimeZone,
      condition: z.enum(['always', 'no-reply']),
      snooze: z.boolean(),
      threadId: Id.nullable(),
      draftId: Id.nullable(),
      draftRevision: z.number().int().nonnegative().nullable(),
      draftVersion: z.number().int().nonnegative().nullable()
    })
    .strict()
    .refine(
      (value) => !!value.id === (value.generation !== undefined),
      'Timer edits require their current generation.'
    )
    .refine(
      (value) => !value.creationId || (value.kind === 'reminder' && !value.id),
      'Only a new reminder can supply a creation ID.'
    ),
  cancelSchedule: Key,
  resumeSchedule: Key
}
export type SaveSchedule = z.infer<typeof scheduleRequests.saveSchedule>

// Interpret a wall time only in the explicitly selected zone. Gaps and folds
// require a different unambiguous input; never silently normalize DST times.
export function wallTimeToUtc(value: string, zone: string): number {
  TimeZone.parse(zone)
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value)
  if (!match) throw new Error('Enter a date and time.')
  const [, y, m, d, h, minute, second = '0'] = match
  const wall = Date.UTC(+y!, +m! - 1, +d!, +h!, +minute!, +second)
  const expected = `${y}-${m}-${d}T${h}:${minute}:${second.padStart(2, '0')}`
  if (new Date(wall).toISOString().slice(0, 19) !== expected)
    throw new Error('Enter a valid date and time.')
  const format = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  })
  const at = (instant: number) => {
    const parts = Object.fromEntries(
      format.formatToParts(instant).map((part) => [part.type, part.value])
    )
    return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`
  }
  const offsets = new Set<number>()
  for (const delta of [-172800000, -86400000, 0, 86400000, 172800000]) {
    const instant = wall + delta
    offsets.add(Date.parse(at(instant) + 'Z') - instant)
  }
  const matches = [...offsets]
    .map((offset) => wall - offset)
    .filter((instant) => at(instant) === expected)
  if (matches.length !== 1)
    throw new Error(
      matches.length
        ? 'This time occurs twice. Choose a time outside the clock change.'
        : 'This time does not exist in this timezone. Choose another time.'
    )
  return matches[0]!
}
export function wallTime(instant: number, zone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23'
    })
      .formatToParts(instant)
      .map((part) => [part.type, part.value])
  )
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`
}
