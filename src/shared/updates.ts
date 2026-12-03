import { z } from 'zod'

// What the window learns about Volplane's own updates (src/main/updates.ts owns them). Release
// notes reach it only as plain lines that main made from the release body, never as HTML.
export const UPDATE_NOTE_LINES = 8
export const UPDATE_NOTE_LENGTH = 160
export const UpdateVersion = z
  .string()
  .max(64)
  .regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/)
export const UpdateNotes = z.array(z.string().min(1).max(UPDATE_NOTE_LENGTH)).max(UPDATE_NOTE_LINES)
export const UpdateState = z.discriminatedUnion('state', [
  z.object({ state: z.literal('idle') }).strict(),
  z.object({ state: z.literal('available'), version: UpdateVersion, notes: UpdateNotes }).strict(),
  z
    .object({
      state: z.literal('downloading'),
      version: UpdateVersion,
      notes: UpdateNotes,
      percent: z.number().int().min(0).max(100)
    })
    .strict(),
  // Restart to update was clicked: it waits for sends in their Undo delay ('sending'), then for
  // the windows to save what they hold ('closing'). Null until then, and again once a window kept
  // the app open.
  z
    .object({
      state: z.literal('ready'),
      version: UpdateVersion,
      notes: UpdateNotes,
      waiting: z.enum(['sending', 'closing']).nullable()
    })
    .strict(),
  // A check the user asked for, or a download, failed. `retry` is what clicking does again; a
  // failed download keeps the version it was for.
  z
    .object({
      state: z.literal('error'),
      message: z.string().min(1).max(200),
      retry: z.enum(['check', 'download']),
      version: UpdateVersion.nullable(),
      notes: UpdateNotes
    })
    .strict()
])
export type UpdateState = z.infer<typeof UpdateState>
export const UpdateStatus = z
  .object({
    // The running app's version.
    current: z.string().min(1).max(64),
    // A packaged build with an update feed; development builds never update themselves.
    enabled: z.boolean(),
    checking: z.boolean(),
    // When a check last finished, whatever it found.
    checkedAt: z.number().int().nonnegative().nullable(),
    update: UpdateState
  })
  .strict()
export type UpdateStatus = z.infer<typeof UpdateStatus>
const Empty = z.object({}).strict()
export const updateRequests = {
  updateStatus: Empty,
  updateCheck: Empty,
  updateDownload: Empty,
  updateInstall: Empty
}
export const updateResults = {
  updateStatus: UpdateStatus,
  updateCheck: UpdateStatus,
  updateDownload: UpdateStatus,
  updateInstall: UpdateStatus
}
export const UPDATE_METHODS = Object.keys(updateRequests) as (keyof typeof updateRequests)[]
