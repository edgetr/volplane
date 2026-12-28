import { randomUUID } from 'node:crypto'
import type { MailRepository } from '../../data/repository'
import { expired, localDay, openParcel, type Delivery, type Parcel } from '../../shared/deliveries'
import { AppError } from '../errors'
import {
  applyDeliveryAnswer,
  applyDeliveryCheck,
  checkEvidence,
  deliveryCheck,
  deliveryRequest,
  receiptFor
} from './deliveries'

function currentVerdict(target: Parcel, parcels: Parcel[]) {
  if (!target.check) return
  const { refs } = checkEvidence(target, parcels)
  return refs.length === target.check.refs.length &&
    refs.every((ref, i) => ref.id === target.check!.refs[i])
    ? target.check.verdict
    : undefined
}

export function deliveryList(repo: MailRepository, accountId: string, now: number): Delivery[] {
  if (!repo.deliverySettings(accountId).enabled) return []
  const active = repo.parcels(accountId).filter((p) => !expired(p, now))
  const parcels = active.filter(openParcel)
  const subjects = repo.deliverySubjects(
    accountId,
    parcels.flatMap((p) => p.sources.map((s) => s.id))
  )
  return parcels.flatMap((p) => {
    const sources = p.sources
      .filter((s) => subjects.has(s.id))
      .map((s) => ({ ...s, subject: subjects.get(s.id)!.slice(0, 300) }))
      .reverse()
    return sources.length
      ? [
          {
            accountId,
            id: p.id,
            name: p.name,
            status: p.status,
            due: p.due,
            verdict: currentVerdict(p, active) ?? 'show',
            sources
          }
        ]
      : []
  })
}

export function markReceived(repo: MailRepository, accountId: string, id: string, undo?: string) {
  const parcels = repo.parcels(accountId)
  const parcel = parcels.find((p) => p.id === id)
  if (
    !repo.deliverySettings(accountId).enabled ||
    !parcel ||
    expired(parcel, Date.now()) ||
    (undo ? parcel.received !== undo : !openParcel(parcel))
  )
    throw new AppError('busy', 'This parcel changed. Open On the way again.')
  parcel.received = undo ? undefined : randomUUID()
  repo.saveReceipt(
    accountId,
    parcels,
    parcel,
    parcel.received && (parcel.trackingNumber || parcel.orderNumber) ? receiptFor(parcel) : null
  )
  return parcel.received ?? null
}

// The first pass may see a delivery as a separate parcel. A second opinion may change
// only the line and its wording. No check has authority to close a parcel.
function nextCheck(repo: MailRepository, accountId: string, parcels: Parcel[], now: number) {
  for (const target of parcels) {
    if (!openParcel(target) || target.due !== localDay(now)) continue
    const { refs } = checkEvidence(target, parcels)
    if (!refs.length) continue
    const ids = [...target.sources.slice(-3), ...refs].map((s) => s.id)
    const check = deliveryCheck(target, parcels, repo.messagesById(accountId, ids), now)
    if (check) return check
  }
  return null
}

export function deliveryWork(
  repo: MailRepository,
  accountId: string,
  now: number,
  // How many new messages to send. None leaves only second checks.
  limit: number
) {
  const settings = repo.deliverySettings(accountId)
  if (!settings.enabled) return null
  const original = repo.parcels(accountId)
  const parcels = original.filter((p) => !expired(p, now))
  const cutoff = new Date(now)
  cutoff.setDate(cutoff.getDate() - 14)
  const since = Math.max(settings.since, cutoff.getTime())
  const messages = limit ? repo.deliveryMail(accountId, since, limit) : []
  const update = messages.length
    ? deliveryRequest(messages, parcels, now, repo.deliveryReceipts(accountId))
    : null
  const check = update ? null : nextCheck(repo, accountId, parcels, now)
  const input = update ?? check
  if (!input) {
    if (original.length !== parcels.length) repo.saveParcels(accountId, parcels)
    return null
  }
  const revision = repo.revision()
  return {
    input,
    checking: !!check,
    // While a batch or an earlier check is running, don't show a new estimate
    // that has contradictory mail queued for a second opinion.
    pending: parcels
      .filter(
        (p) =>
          p.id === check?.target.id ||
          (openParcel(p) &&
            p.due === localDay(now) &&
            !currentVerdict(p, parcels) &&
            checkEvidence(p, parcels).refs.length)
      )
      .map((p) => p.id),
    current: () => {
      // A source could have gone to Trash during a stream (including a partial
      // message's full read). Unrelated syncs and archiving are harmless.
      if (
        revision !== repo.revision() &&
        (JSON.stringify(repo.parcels(accountId)) !== JSON.stringify(original) ||
          repo.deliverySubjects(
            accountId,
            messages.map((m) => m.id)
          ).size !== messages.length)
      )
        throw new AppError('cancelled', 'The mail used for delivery tracking changed.')
    },
    // One message the model can't answer for is passed over, so the mail after it still counts.
    skip: () => {
      if (messages.length !== 1) return false
      repo.saveDeliveryBatch(accountId, parcels, messages, since)
      return true
    },
    apply: (text: string | null) => {
      if (update && text !== null) {
        const result = applyDeliveryAnswer(update, text)
        repo.saveDeliveryBatch(accountId, result, messages, since)
      } else if (check) {
        const checked = applyDeliveryCheck(check, text)
        repo.saveParcels(
          accountId,
          original.map((p) => (p.id === checked.id ? checked : p))
        )
      }
    }
  }
}
