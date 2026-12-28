import { z } from 'zod'
import { hasHidden } from './text'

const Id = z.string().min(1).max(200)
const line = (limit: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(limit)
    .refine((value) => !hasHidden(value))
export const ParcelFields = z
  .object({
    name: line(120),
    shop: line(100).optional(),
    carrier: line(100).optional(),
    orderNumber: line(100).optional(),
    trackingNumber: line(100).optional(),
    contents: line(400).optional(),
    status: z.enum(['ordered', 'shipped', 'out_for_delivery', 'delivered', 'cancelled']),
    due: z.iso.date().nullable().optional()
  })
  .strict()
const Source = z.object({ id: Id, threadId: Id, date: z.number().int().nonnegative() }).strict()
export type ParcelSource = z.infer<typeof Source>
export const Verdict = z.enum(['show', 'unsure'])
export type Verdict = z.infer<typeof Verdict>
export const Parcel = ParcelFields.extend({
  id: z.string().uuid(),
  sources: z.array(Source).min(1),
  possible: z.array(Source),
  check: z
    .object({ evidence: z.string(), verdict: Verdict, refs: z.array(Id) })
    .strict()
    .optional(),
  // Only the user's click can put a receipt here. No AI answer can clear one.
  received: z.string().uuid().optional()
})
export type Parcel = z.infer<typeof Parcel>

// Local-only fingerprints of identifiers on a parcel the user marked received.
// The names, contents and mail excerpts do not need to outlive the parcel.
export const Receipt = z
  .object({
    trackingNumber: z.string().optional(),
    orderNumber: z.string().optional(),
    shop: z.string().optional(),
    contents: z.string().optional()
  })
  .strict()
export type Receipt = z.infer<typeof Receipt>

// The renderer needs just these fields. A source always comes from the cache, never a model ID.
export const Delivery = Parcel.pick({ id: true, name: true }).extend({
  accountId: Id,
  source: Source.pick({ id: true, threadId: true }),
  outForDelivery: z.boolean(),
  verdict: Verdict
})
export type Delivery = z.infer<typeof Delivery>

export function localDay(instant: number, offset = 0) {
  const date = new Date(instant)
  date.setDate(date.getDate() + offset)
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0')
  ].join('-')
}

export function deliverySince(now: number) {
  const cutoff = new Date(now)
  cutoff.setDate(cutoff.getDate() - 14)
  return cutoff.getTime()
}

export function expired(parcel: Parcel, now: number) {
  const cutoff = localDay(now, -14)
  return (!parcel.due || parcel.due <= cutoff) && localDay(parcel.sources.at(-1)!.date) <= cutoff
}

export const openParcel = (parcel: Parcel) =>
  !parcel.received && parcel.status !== 'delivered' && parcel.status !== 'cancelled'

export const DeliverySettings = z
  .object({
    nextAt: z.number(),
    failures: z.number().int().nonnegative(),
    cost: z.number().nonnegative().nullable(),
    badMessage: Id.optional(),
    badAttempts: z.number().int().nonnegative().optional()
  })
  .strict()
export type DeliverySettings = z.infer<typeof DeliverySettings>
export const noDeliveries: DeliverySettings = {
  nextAt: 0,
  failures: 0,
  cost: null
}
