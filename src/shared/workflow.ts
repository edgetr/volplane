import { z } from 'zod'
import { Id } from './id'
import { ListWindow } from './lists'
import { DraftFile } from './drafts'
import { NOISE_EXAMPLES, NoiseExample, NoiseSource } from './noise'

// One extra built-in split, preserving all 30 splits an earlier version could store.
export const MAX_SPLITS = 31

export const Split = z
  .object({
    id: Id,
    name: z.string().trim().min(1).max(60),
    kind: z.enum(['important', 'other', 'noise', 'custom']),
    from: z.string().trim().max(254),
    senders: z.array(z.email().max(254)).max(20).optional(),
    subject: z.string().trim().max(200),
    labels: z.array(Id).max(10),
    attachment: z.boolean(),
    active: z.boolean(),
    hidden: z.boolean(),
    // A split sorting by topic holds only the conversations assigned to it (`topics`), never
    // matching by its empty sender rule.
    topic: z.boolean().optional()
  })
  .strict()
export type Split = z.infer<typeof Split>
// Where AI sorting put a conversation: a custom split, Noise, or none. A manual choice (Move to
// Split) is the user's, which sorting never changes and which every custom split follows.
// `retired`: its split was removed, so sorting leaves it where it is and never sends it again.
export const TopicAssignment = z
  .object({
    split: Id.nullable(),
    manual: z.boolean(),
    retired: z.boolean().optional(),
    // AI's classification, separate from the user's correction. The source message fences
    // new replies and lets older assignments be classified for Noise once.
    noise: z.boolean().optional(),
    messageId: Id.optional(),
    // Independent sources keep a pass in one mode from reviving the other's stale result.
    // messageId remains the fallback for assignments saved before the modes were separated.
    topicMessageId: Id.optional(),
    noiseMessageId: Id.optional()
  })
  .strict()
export type TopicAssignment = z.infer<typeof TopicAssignment>
export const TOPIC_ASSIGNMENTS = 3000
// Conversations a new topic split needs.
export const TOPIC_MIN = 3
export const WorkflowContent = z
  .object({
    id: Id,
    title: z.string().trim().min(1).max(100),
    html: z.string().max(100000),
    text: z.string().max(100000),
    files: z.array(DraftFile).max(10),
    updatedAt: z.number(),
    kind: z.enum(['snippet', 'signature']),
    from: z.string().max(254),
    newMessage: z.boolean(),
    reply: z.boolean(),
    forward: z.boolean()
  })
  .strict()
export type WorkflowContent = z.infer<typeof WorkflowContent>
export const WorkflowState = z
  .object({
    revision: z.number().int().nonnegative(),
    splits: z.array(Split).max(MAX_SPLITS),
    corrections: z.record(Id, z.enum(['important', 'other', 'noise', 'notNoise'])),
    // Last workflow revision that changed each correction, retained after reset to default.
    // A value can change away and back while another window still offers Undo.
    correctionRevisions: z.record(Id, z.number().int().nonnegative()).default({}),
    noiseSorting: z.boolean().default(false),
    // Missing on older accounts. Only an explicit choice covers archived mail.
    deliveryConsent: z.boolean().optional(),
    noiseFeedback: z.array(NoiseExample).max(NOISE_EXAMPLES).default([]),
    signatureId: Id.nullable(),
    contents: z.array(WorkflowContent).max(100),
    autoOrganize: z.boolean().default(false),
    // Sorting new mail by topic, which runs only while Auto organize is on too.
    topicOrganize: z.boolean().default(false),
    // Changes when a sorting mode or explicit Noise feedback changes, so an older
    // request cannot save after its settings or learned context changed.
    topicEpoch: z.number().int().nonnegative().default(0),
    // Conversations whose newest message is older than this are never sent for sorting.
    topicSince: z.number().int().nonnegative().nullable().default(null),
    topics: z
      .record(Id, TopicAssignment)
      .refine((value) => Object.keys(value).length <= TOPIC_ASSIGNMENTS)
      .default({}),
    autoCleanup: z.boolean().default(false),
    autoCleanupLastRunAt: z.number().int().nonnegative().nullable().default(null),
    autoCleanupResult: z.object({
      operationId: Id.nullable(),
      group: Id.nullable(),
      conversations: z.number().int().nonnegative(),
      applied: z.number().int().nonnegative(),
      failed: z.number().int().nonnegative(),
      unsubmitted: z.number().int().nonnegative(),
      queued: z.number().int().nonnegative(),
      missing: z.number().int().nonnegative(),
      error: z.string().max(1000).nullable(),
      finishedAt: z.number().int().nonnegative()
    }).strict().nullable().default(null)
  })
  .strict()
export type WorkflowState = z.infer<typeof WorkflowState>
export const workflowRequests = {
  bindReader: z.object({ accountId: Id, threadId: Id, messageId: Id }).strict(),
  releaseReader: z.object({ token: z.string().uuid() }).strict(),
  // Every split's first page, and for `split` the rows its window asks for (`ListWindow`).
  workflow: z.object({ accountId: Id, split: Id.optional(), ...ListWindow }).strict(),
  saveAutomation: z.object({
    accountId: Id,
    revision: z.number().int().nonnegative(),
    autoOrganize: z.boolean(),
    noiseSorting: z.boolean().optional(),
    includeDeliveries: z.literal(true).optional(),
    topicOrganize: z.boolean().optional(),
    autoCleanup: z.boolean()
  }).strict(),
  assignSplit: z
    .object({ accountId: Id, threadId: Id, splitId: Id.nullable() })
    .strict(),
  saveSplits: z
    .object({
      accountId: Id,
      revision: z.number().int().nonnegative(),
      splits: z.array(Split).max(MAX_SPLITS)
    })
    .strict(),
  correctSplit: z
    .object({
      accountId: Id,
      threadId: Id,
      classification: z.enum(['important', 'other', 'noise', 'notNoise', 'default']),
      expectedCorrectionRevision: z.number().int().nonnegative().optional(),
      source: NoiseSource.optional(),
      undo: z.literal(true).optional()
    })
    .strict(),
  forgetNoiseFeedback: z.object({ accountId: Id, revision: z.number().int().nonnegative(), threadId: Id.optional() }).strict(),
  restoreNoiseFeedback: z.object({ accountId: Id, token: z.string().uuid() }).strict(),
  saveContent: z
    .object({ accountId: Id, revision: z.number().int().nonnegative(), content: WorkflowContent })
    .strict(),
  deleteContent: z
    .object({ accountId: Id, revision: z.number().int().nonnegative(), id: Id })
    .strict(),
  contentFromDraft: z
    .object({
      accountId: Id,
      id: Id,
      revision: z.number().int().nonnegative(),
      title: z.string().trim().min(1).max(100),
      kind: z.enum(['snippet', 'signature'])
    })
    .strict(),
  selectSignature: z
    .object({ accountId: Id, revision: z.number().int().nonnegative(), id: Id.nullable() })
    .strict(),
  insertContent: z
    .object({
      accountId: Id,
      id: Id,
      revision: z.number().int().nonnegative(),
      contentId: Id,
      variables: z.record(z.string().regex(/^[\w. -]{1,60}$/), z.string().max(2000))
    })
    .strict(),
  contactContext: z.object({ accountId: Id, address: z.email().max(254) }).strict(),
  copyContact: z.object({ accountId: Id, address: z.email().max(254) }).strict()
}
export function defaultWorkflow(): WorkflowState {
  const base = { from: '', subject: '', labels: [], attachment: false, active: true, hidden: false }
  return {
    revision: 0,
    corrections: {},
    correctionRevisions: {},
    noiseSorting: false,
    noiseFeedback: [],
    signatureId: null,
    contents: [],
    autoOrganize: false,
    topicOrganize: false,
    topicEpoch: 0,
    topicSince: null,
    topics: {},
    autoCleanup: false,
    autoCleanupLastRunAt: null,
    autoCleanupResult: null,
    splits: [
      { ...base, id: 'important', name: 'Important', kind: 'important' },
      { ...base, id: 'other', name: 'Other', kind: 'other' },
      { ...base, id: 'noise', name: 'Noise', kind: 'noise' }
    ]
  }
}
// The "Starred inbox" split earlier builds created by default. The Starred view shows every
// starred conversation now, so a stored copy is dropped while it is still exactly as created
// (repository migration 15); one the user changed in any way is theirs and stays.
export function untouchedStarredSplit(split: Split) {
  const { id, name, kind, from, subject, labels, attachment, active, hidden } = split
  return (
    id === 'starred' &&
    name === 'Starred inbox' &&
    kind === 'custom' &&
    !from &&
    !subject &&
    labels.length === 1 &&
    labels[0] === 'STARRED' &&
    !attachment &&
    active &&
    !hidden
  )
}
export function variableNames(...values: string[]) {
  return [
    ...new Set(
      values.flatMap((value) =>
        [...value.matchAll(/\{\{\s*([\w. -]{1,60}?)\s*\}\}/g)].map((match) => match[1]!.trim())
      )
    )
  ]
}
export function escapeWorkflowText(value: string) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}
