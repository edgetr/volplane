import { z } from 'zod'

export const ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/
export const Id = z.string().regex(ID_PATTERN)
// A Gmail draft's own ID: Gmail also writes older drafts' as `s:` and digits, so a colon is allowed.
export const DraftId = z.string().regex(/^[a-zA-Z0-9_:-]{1,128}$/)
