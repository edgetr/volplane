import { z } from 'zod'
import { Id } from './id'
import type { Thread } from './contracts'

export const NOISE_EXAMPLES = 200
export const NoiseSource = z.object({
  messageId: Id,
  threadId: Id,
  from: z.string().max(200),
  subject: z.string().max(180),
  text: z.string().max(800),
  date: z.number(),
  replied: z.boolean()
}).strict()
export type NoiseSource = z.infer<typeof NoiseSource>
export const NoiseExample = z.object({
  source: NoiseSource,
  classification: z.enum(['noise', 'notNoise']),
  correctionRevision: z.number().int().nonnegative(),
  correctedAt: z.number()
}).strict()
export type NoiseExample = z.infer<typeof NoiseExample>

// A bounded snapshot of the incoming message the correction was made against. Main validates
// this exact snapshot before learning; a reply arriving meanwhile cannot retarget the lesson.
export function noiseSource(thread: Thread): NoiseSource | null {
  const message = thread.messages.filter((value) => value.labels.includes('INBOX') &&
    !value.labels.some((label) => ['SENT', 'DRAFT', 'TRASH', 'SPAM'].includes(label)))
    .sort((a, b) => b.date - a.date || a.id.localeCompare(b.id))[0]
  return message ? {
    messageId: message.id,
    threadId: thread.id,
    from: message.from.slice(0, 200),
    subject: message.subject.slice(0, 180),
    text: (message.text || message.preview || '').slice(0, 800),
    date: message.date,
    replied: thread.messages.some((value) => value.labels.includes('SENT'))
  } : null
}
