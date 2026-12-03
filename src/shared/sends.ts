import { z } from 'zod'
import { Id } from './id'
import { AiMailAuthorization } from './ai'

export const SendOperation = z
  .object({
    id: Id,
    accountId: Id,
    aiAuthorization: AiMailAuthorization.optional(),
    draftId: Id,
    scheduleId: Id.nullable().default(null),
    scheduleGeneration: z.number().int().nonnegative().nullable().default(null),
    revision: z.number().int().nonnegative(),
    messageId: z.string().regex(/^<[^\s<>]+@[^\s<>]+>$/),
    raw: z.string().max(48000000),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    subject: z.string(),
    to: z.string(),
    createdAt: z.number(),
    deadline: z.number(),
    state: z.enum(['delayed', 'submitting', 'uncertain', 'accepted', 'failed', 'cancelled']),
    attempts: z.number().int().nonnegative(),
    priorUncertain: z.boolean().default(false),
    history: z
      .array(
        z
          .object({
            startedAt: z.number(),
            state: z.enum(['submitting', 'uncertain', 'rejected', 'accepted']),
            error: z.string().nullable(),
            providerMessageId: Id.nullable().default(null),
            providerThreadId: Id.nullable().default(null)
          })
          .strict()
      )
      .default([]),
    attemptedAt: z.number().nullable(),
    checkedAt: z.number().nullable(),
    providerMessageId: Id.nullable(),
    providerThreadId: Id.nullable(),
    providerRfcMessageId: z.string().nullable().default(null),
    confirmation: z.enum(['returned-id', 'rfc822msgid', 'send-marker']).nullable().default(null),
    matchingMessageIds: z.array(Id).default([]),
    identityConflict: z.boolean().default(false),
    threadId: Id.nullable(),
    archive: z.enum(['none', 'pending', 'confirmed', 'failed', 'uncertain']),
    archiveOperationId: Id.nullable(),
    archiveMessageIds: z.array(Id),
    draftCleanup: z.enum(['none', 'pending', 'confirmed', 'preserved']),
    error: z.string().nullable(),
    archiveError: z.string().nullable(),
    cleanupError: z.string().nullable()
  })
  .strict()
export type SendOperation = z.infer<typeof SendOperation>
export const SendView = SendOperation.omit({ raw: true, aiAuthorization: true }).extend({
  paused: z.boolean().default(false)
})
export type SendView = z.infer<typeof SendView>
export function sendView(operation: SendOperation): SendView {
  const { raw: _raw, aiAuthorization: _aiAuthorization, ...view } = operation
  return { ...view, paused: false }
}
const Key = z.object({ accountId: Id, id: Id }).strict()
export const sendRequests = {
  sends: z.object({ accountId: Id }).strict(),
  queueSend: Key.extend({
    revision: z.number().int().nonnegative(),
    version: z.number().int().nonnegative(),
    archive: z.boolean()
  }).strict(),
  cancelSend: Key,
  reconcileSend: Key,
  retrySend: Key.extend({ possibleDuplicate: z.literal(true) }).strict(),
  includeDraftAttachments: Key.extend({ revision: z.number().int().nonnegative() }).strict()
}
