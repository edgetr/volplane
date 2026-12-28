import { randomUUID } from 'node:crypto'
import type { MailRepository } from '../../data/repository'
import { deliverySince, expired, localDay, openParcel, type Delivery, type Parcel } from '../../shared/deliveries'
import type { WorkflowState } from '../../shared/workflow'
import { sortsNewMail } from './topics'
import { AppError } from '../errors'
import {
  applyDeliveryAnswer,
  applyDeliveryCheck,
  checkEvidence,
  deliveryCheck,
  deliveryRequest,
  receiptFor
} from './deliveries'

export function tracksDeliveries(state: WorkflowState) {
  return state.deliveryConsent === true && sortsNewMail(state)
}

function currentVerdict(target: Parcel, parcels: Parcel[], now: number) {
  if (!target.check) return
  const { refs } = checkEvidence(target, parcels, now)
  return refs.length === target.check.refs.length &&
    refs.every((ref, i) => ref.id === target.check!.refs[i])
    ? target.check.verdict
    : undefined
}

// Cache commits remove ineligible sources. Only the latest surviving message
// and the facts needed to display today's line cross the bridge.
export function deliveryList(repo: MailRepository, accountId: string, now: number): Delivery[] {
  const active = repo.parcels(accountId).filter((p) => !expired(p, now))
  if (!active.length || !tracksDeliveries(repo.workflow(accountId))) return []
  const today = localDay(now)
  return active
    .filter((p) => openParcel(p) && p.due === today)
    .map((parcel) => {
      const { id, threadId } = parcel.sources.at(-1)!
      return {
        accountId,
        id: parcel.id,
        name: parcel.name,
        source: { id, threadId },
        outForDelivery: parcel.status === 'out_for_delivery',
        verdict: currentVerdict(parcel, active, now) ?? 'show'
      }
    })
}

export function markReceived(repo: MailRepository, accountId: string, id: string, undo?: string) {
  const parcels = repo.parcels(accountId)
  const parcel = parcels.find((p) => p.id === id)
  if (
    !tracksDeliveries(repo.workflow(accountId)) ||
    !parcel ||
    expired(parcel, Date.now()) ||
    (undo ? parcel.received !== undo : !openParcel(parcel))
  )
    throw new AppError('busy', 'This delivery changed. Check your Inbox again.')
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
// only the wording. No check has authority to close a parcel.
function nextCheck(repo: MailRepository, accountId: string, parcels: Parcel[], now: number) {
  const since = deliverySince(now)
  for (const target of parcels) {
    if (!openParcel(target) || target.due !== localDay(now)) continue
    const { refs } = checkEvidence(target, parcels, now)
    if (!refs.length) continue
    const ids = [...target.sources.slice(-3), ...refs]
      .filter((s) => s.date >= since)
      .map((s) => s.id)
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
  if (!tracksDeliveries(repo.workflow(accountId))) return null
  const original = repo.parcels(accountId)
  const parcels = original.filter((p) => !expired(p, now))
  const since = deliverySince(now)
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
    firstId: messages[0]?.id,
    // While a batch or an earlier check is running, don't show a new estimate
    // that has contradictory mail queued for a second opinion.
    pending: parcels
      .filter(
        (p) =>
          p.id === check?.target.id ||
          (openParcel(p) &&
            p.due === localDay(now) &&
            !currentVerdict(p, parcels, now) &&
            checkEvidence(p, parcels, now).refs.length)
      )
      .map((p) => p.id),
    current: () => {
      // A source could have gone to Trash during a stream (including a partial
      // message's full read). Unrelated syncs and archiving are harmless.
      if (
        revision !== repo.revision() &&
        (JSON.stringify(repo.parcels(accountId)) !== JSON.stringify(original) ||
          repo.deliverySources(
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
