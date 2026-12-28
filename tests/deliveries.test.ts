// @vitest-environment node
// Supplemental, entirely synthetic mail and scripted provider answers. No live inference.
import { describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MailRepository } from '../src/data/repository'
import type { Message } from '../src/shared/contracts'
import { expired, localDay, noDeliveries, openParcel, type Parcel } from '../src/shared/deliveries'
import {
  applyDeliveryAnswer,
  applyDeliveryCheck,
  deliveryCheck,
  deliveryRequest
} from '../src/main/ai/deliveries'
import { deliveryList, deliveryWork, markReceived } from '../src/main/ai/delivery-tracking'

const now = new Date().setHours(12, 0, 0, 0)
const mail = (id: string, text: string, date = now, labels: string[] = []): Message => ({
  id,
  threadId: 'synthetic',
  from: 'dispatch@example.invalid',
  to: 'inbox@example.invalid',
  subject: 'Parcel update',
  text,
  html: '',
  attachments: [],
  date,
  labels
})
const add = {
  parcel: null,
  name: 'Blue bowl',
  sources: ['m1'],
  shop: 'Test shop',
  contents: 'Blue bowl',
  trackingNumber: 'T-123',
  status: 'ordered'
}
const update = (parcels: Parcel[], input: Message[], ...changes: unknown[]) =>
  applyDeliveryAnswer(deliveryRequest(input, parcels, now), JSON.stringify({ changes }))
const first = mail('first', 'Blue bowl, tracking T-123', now - 3000)
const ordered = update([], [first], add)
const out = mail('out', 'T-123 arriving in two hours', now - 2000)
const arriving = update(ordered, [out], {
  parcel: 'p1',
  name: add.name,
  trackingNumber: 'T-123',
  sources: ['m1'],
  status: 'out_for_delivery'
})
const delivered = mail('complete', 'Your parcel was delivered.', now - 1000)
const separate = update(arriving, [delivered], {
  parcel: null,
  sources: ['m1'],
  name: 'Parcel',
  status: 'delivered'
})

describe('delivery updates', () => {
  it('links a carrier by tracking number alone and takes the local day of that mail', () => {
    const request = deliveryRequest([out], ordered, now)
    expect(JSON.parse(request.prompt).parcels[0]).toMatchObject({
      key: 'p1',
      trackingNumber: 'T-123'
    })
    expect(request.instructions).not.toContain(first.text)
    expect(arriving).toHaveLength(1)
    expect(arriving[0]).toMatchObject({
      due: localDay(out.date),
      shop: add.shop,
      contents: add.contents,
      status: 'out_for_delivery'
    })
    expect(arriving[0]!.sources.map((s) => s.id)).toEqual(['first', 'out'])
    const earlier = new Date(now)
    earlier.setDate(earlier.getDate() - 1)
    earlier.setHours(23, 59)
    expect(
      update([], [{ ...out, date: earlier.getTime() }], { ...add, status: 'out_for_delivery' })[0]!
        .due
    ).toBe(localDay(now, -1))
  })
  it('a failed attempt clears today, then redelivery supplies a new day', () => {
    const retry = { ...add, parcel: 'p1', status: 'shipped', attempted: true }
    const failed = update(arriving, [mail('missed', 'Delivery failed')], retry)
    expect(failed[0]!.due).toBeNull()
    const due = localDay(now, 2)
    expect(
      update(failed, [mail('retry', 'New delivery estimate')], { ...retry, due })[0]
    ).toMatchObject({ due, status: 'shipped' })
    expect(
      update(arriving, [mail('missed', 'Delivery failed')], { ...retry, due: localDay(now) })[0]!
        .due
    ).toBeNull()
  })
  it('keeps separate orders and never uses a shared shop alone as delivery evidence', () => {
    const pair = update(
      [],
      [first, delivered],
      { ...add, orderNumber: 'one', due: localDay(now) },
      {
        ...add,
        orderNumber: 'two',
        trackingNumber: 'T-456',
        contents: 'Spoon',
        status: 'delivered',
        sources: ['m2']
      }
    )
    expect(pair.filter(openParcel)).toHaveLength(1)
    expect(deliveryCheck(pair[0]!, pair, [first, delivered], now)).toBeNull()
    expect(
      update(pair, [delivered], { ...add, parcel: 'p1', status: 'delivered' }).filter(openParcel)
    ).toEqual([])
  })
  it('expires on the later of the last mail and the estimate plus 14 local days', () => {
    const later = { ...ordered[0]!, due: localDay(now, 6) }
    const at = (offset: number) => new Date(localDay(now, offset) + 'T12:00').getTime()
    expect(expired(ordered[0]!, at(13))).toBe(false)
    expect(expired(ordered[0]!, at(14))).toBe(true)
    expect(expired(later, at(19))).toBe(false)
    expect(expired(later, at(20))).toBe(true)
  })
  it.each([
    { parcel: 'p9' },
    { sources: ['m2'] },
    { name: null },
    { due: '2026-02-30' },
    { status: 'missing' },
    { url: 'invalid' },
    { received: true }
  ])('rejects the entire answer for %j', (bad) => {
    const before = structuredClone(ordered)
    expect(() =>
      update(ordered, [out], { ...add, parcel: 'p1', status: 'delivered' }, { ...add, ...bad })
    ).toThrow('invalid')
    expect(ordered).toEqual(before)
  })
  // What real models do: null for unknown, a shop's endless product title, a far-off year.
  it('tidies an answer that is only untidy', () => {
    const [parcel] = update([], [first], {
      ...add,
      name: 'Blue bowl\u200b ' + 'x'.repeat(200),
      shop: null,
      carrier: '',
      due: localDay(now, 370)
    })
    expect(parcel!.name).toHaveLength(120)
    expect(parcel!.name).toMatch(/^Blue bowl x/)
    expect(parcel).toMatchObject({ trackingNumber: 'T-123', status: 'ordered' })
    expect([parcel!.shop, parcel!.carrier, parcel!.due]).toEqual([undefined, undefined, undefined])
  })
  it('preserves existing parcel facts when an update returns null or empty fields', () => {
    const initial = update([], [first], {
      ...add,
      carrier: 'DHL',
      orderNumber: 'ORD-1'
    })
    const [updated] = update(initial, [out], {
      parcel: 'p1',
      sources: ['m1'],
      name: 'Blue bowl',
      shop: null,
      carrier: '',
      orderNumber: null,
      trackingNumber: null,
      contents: '',
      status: 'out_for_delivery'
    })
    expect(updated).toMatchObject({
      name: 'Blue bowl',
      shop: 'Test shop',
      carrier: 'DHL',
      orderNumber: 'ORD-1',
      trackingNumber: 'T-123',
      contents: 'Blue bowl',
      status: 'out_for_delivery',
      due: localDay(out.date)
    })
  })
  it('never closes a parcel through a box with another tracking number', () => {
    const list = update(ordered, [out], {
      ...add,
      parcel: 'p1',
      trackingNumber: 'T-999',
      status: 'delivered'
    })
    expect(list).toHaveLength(2)
    expect(list[0]).toEqual(ordered[0])
    expect(list[1]).toMatchObject({ trackingNumber: 'T-999', status: 'delivered' })
  })
  it('never closes a parcel through another order number unless a matching tracking number links them', () => {
    const { trackingNumber: _, ...withoutTracking } = add
    const orderA = update([], [first], { ...withoutTracking, orderNumber: 'ORD-A', status: 'shipped', due: localDay(now) })
    const split = update(orderA, [delivered], {
      ...withoutTracking,
      parcel: 'p1',
      orderNumber: 'ORD-B',
      status: 'delivered'
    })
    expect(split).toHaveLength(2)
    expect(split[0]).toEqual(orderA[0])
    expect(openParcel(split[0]!)).toBe(true)
    expect(split[1]).toMatchObject({ orderNumber: 'ORD-B', status: 'delivered' })
    const trackedA = update([], [first], { ...add, orderNumber: 'ORD-A', status: 'shipped', due: localDay(now) })
    const merged = update(trackedA, [delivered], {
      ...add,
      parcel: 'p1',
      orderNumber: 'ORD-B',
      status: 'delivered'
    })
    expect(merged).toHaveLength(1)
    expect(merged[0]!.status).toBe('delivered')
  })
  it('keeps second-check excerpts inside the 14-day window while retaining older parcel facts locally', () => {
    const preorderDate = now - 35 * 86400000
    const preorder = mail('preorder', 'Secret 35-day-old preorder body text', preorderDate)
    const oldEvidence = mail('old-ev', 'Old delivery notice from 20 days ago', now - 20 * 86400000)
    const parcel: Parcel = {
      ...ordered[0]!,
      due: localDay(now),
      sources: [{ id: preorder.id, threadId: preorder.threadId, date: preorderDate }],
      possible: [{ id: oldEvidence.id, threadId: oldEvidence.threadId, date: oldEvidence.date }]
    }
    // Evidence older than 14 days produces no second check.
    expect(deliveryCheck(parcel, [parcel], [preorder, oldEvidence], now)).toBeNull()
    // Recent evidence runs the check, but excludes the 35-day-old preorder body excerpt.
    const recent = {
      ...parcel,
      possible: [{ id: delivered.id, threadId: delivered.threadId, date: delivered.date }]
    }
    const check = deliveryCheck(recent, [recent], [preorder, delivered], now)!
    expect(check).not.toBeNull()
    const payload = JSON.parse(check.prompt)
    expect(payload.target.name).toBe('Blue bowl')
    expect(payload.mail).toEqual([])
    expect(payload.evidence).toHaveLength(1)
    expect(check.prompt).not.toContain('Secret 35-day-old preorder body text')
  })
  it.each(['show', 'unsure', null] as const)(
    'a second opinion of %s is remembered only for identical evidence',
    (verdict) => {
      const work = deliveryCheck(separate[0]!, separate, [first, out, delivered], now)!
      const answer = JSON.stringify({ arrived: verdict === 'unsure' ? [{}] : [] })
      const checked = applyDeliveryCheck(work, verdict ? answer : null)
      expect(checked.check?.verdict).toBe(verdict ?? 'show')
      expect(openParcel(checked)).toBe(true)
      expect(deliveryCheck(checked, separate, [first, out, delivered], now)).toBeNull()
      expect(
        deliveryCheck(checked, separate, [first, out, { ...delivered, text: 'More details' }], now)
      ).not.toBeNull()
      expect(() => applyDeliveryCheck(work, '{"verdict":"arrived"}')).toThrow('invalid')
    }
  )
  // The model compares, the code decides: only a fact both sides state sets two parcels apart.
  it.each([
    [{ name: 'Lamp', shop: 'Studio' }, { items: 'Lamp', shop: 'Studio', sameItems: 'yes' }, 'unsure'],
    [{ name: 'Lamp', shop: 'Studio' }, { items: 'Rug', shop: 'Studio', sameItems: 'no' }, 'show'],
    [{ name: 'Lamp', orderNumber: '1' }, { items: 'Lamp', orderNumber: '2' }, 'show'],
    [{ name: 'Lamp' }, { items: '', sameItems: 'no', shop: 'Studio', sameShop: 'no' }, 'unsure'],
    // A carrier's stand-in name is no product, so any shop's delivery could be this one.
    [{ name: 'Post parcel', carrier: 'Post' }, { items: 'Lamp', sameItems: 'no', shop: 'Studio' }, 'unsure'],
    [{ name: 'Post parcel', carrier: 'Post' }, { items: 'Lamp', carrier: 'Van', sameCarrier: 'no' }, 'show']
  ] as const)('compares %j with an arrival of %j', (facts, arrived, verdict) => {
    const { shop, carrier, orderNumber, trackingNumber, contents, ...rest } = separate[0]!
    const target = { ...rest, ...facts }
    const work = deliveryCheck(target, separate, [first, out, delivered], now)!
    const text = 'Here it is:\n```json\n' + JSON.stringify({ arrived: [arrived] }) + '\n```\nDone.'
    expect(applyDeliveryCheck(work, text).check?.verdict).toBe(verdict)
  })
  it('checks an ambiguous message without linking or closing it', () => {
    const request = deliveryRequest([delivered], arriving, now)
    const list = applyDeliveryAnswer(
      request,
      '{"changes":[],"possible":[{"parcel":"p1","messages":["m1"]}]}'
    )
    expect(deliveryCheck(list[0]!, list, [out, delivered], now)?.prompt).toContain(delivered.text)
    expect(list[0]!.sources).toEqual(arriving[0]!.sources)
    const together = update([], [out, delivered], {
      ...add,
      status: 'out_for_delivery',
      possible: ['m2']
    })
    expect(deliveryCheck(together[0]!, together, [out, delivered], now)?.prompt).toContain(
      delivered.text
    )
  })
})

it('migrates a populated cache, batches messages rather than threads, respects receipts and removes lost sources', () => {
  const dir = mkdtempSync(join(tmpdir(), 'volplane-deliveries-'))
  const path = join(dir, 'mail.sqlite3')
  const account = 'one'
  let repo = new MailRepository(path)
  const save = (messages: Message[]) =>
    repo.commit(account, [{ id: 'synthetic', messages }], [], repo.state(account))
  try {
    repo.setAccount({ id: account, email: 'inbox@example.invalid', name: 'Synthetic' })
    repo.setAccount({ id: 'two', email: 'other@example.invalid', name: 'Other' })
    const updates = { ...out, labels: ['CATEGORY_UPDATES'] }
    const excluded = ['SENT', 'DRAFT', 'SPAM', 'TRASH'].map((label) =>
      mail(label, 'excluded', now, [label])
    )
    save([updates, ...excluded, first])
    repo.close()
    const raw = new Database(path)
    raw.exec('DROP TABLE delivery_seen; DROP TABLE delivery_receipts')
    raw.close()
    repo = new MailRepository(path)
    expect(repo.deliverySettings(account)).toEqual(noDeliveries)
    expect(repo.deliveryMail(account, 0, 30).map((m) => m.id)).toEqual(['first', 'out'])
    expect(deliveryWork(repo, account, now, 30)).toBeNull()
    repo.editWorkflow(account, 0, (state) => {
      state.noiseSorting = true
    })
    expect(deliveryWork(repo, account, now, 30)).toBeNull()
    repo.editWorkflow(account, 1, (state) => { state.deliveryConsent = false })
    repo.close()
    repo = new MailRepository(path)
    expect(repo.workflow(account)).toMatchObject({ noiseSorting: true, deliveryConsent: false })
    expect(deliveryWork(repo, account, now, 30)).toBeNull()
    repo.editWorkflow(account, 2, (state) => {
      state.deliveryConsent = true
    })
    const work = deliveryWork(repo, account, now, 30)!
    work.apply(
      JSON.stringify({ changes: [{ ...add, sources: ['m1', 'm2'], status: 'out_for_delivery' }] })
    )
    expect(repo.deliveryMail(account, 0, 30)).toHaveLength(0)
    const id = repo.parcels(account)[0]!.id
    expect(deliveryList(repo, account, now)).toHaveLength(1)
    expect(deliveryList(repo, account, now + 86400000)).toEqual([])
    const token = markReceived(repo, account, id)!
    expect(deliveryList(repo, account, now)).toHaveLength(0)
    expect(repo.deliveryReceipts(account)).toHaveLength(1)
    expect(JSON.stringify(repo.deliveryReceipts(account))).not.toContain('T-123')
    expect(deliveryList(repo, 'two', now)).toHaveLength(0)
    repo.close()
    repo = new MailRepository(path)
    const late = mail('late', 'Tracking T-123')
    save([first, out, late])
    const next = deliveryWork(repo, account, now, 30)!
    next.apply(JSON.stringify({ changes: [{ ...add, parcel: 'p1', status: 'shipped' }] }))
    expect(deliveryList(repo, account, now)).toHaveLength(0)
    expect(update(repo.parcels(account), [late], add).filter(openParcel)).toHaveLength(0)
    markReceived(repo, account, id, token)
    expect(repo.deliveryReceipts(account)).toEqual([])
    expect(deliveryList(repo, account, now)[0]!.source.id).toBe('late')
    expect(repo.parcels(account)[0]!.sources).toHaveLength(3)
    expect(() => markReceived(repo, account, id, token)).toThrow('changed')
    save([first, { ...out, labels: ['TRASH'] }, { ...late, labels: ['SPAM'] }])
    expect(deliveryList(repo, account, now)[0]!.source.id).toBe('first')
    const receipt = markReceived(repo, account, id)!
    markReceived(repo, account, id, receipt)
    const laterMail = mail('redelivery', 'Arriving today', now + 1000)
    save([first, laterMail])
    deliveryWork(repo, account, now, 30)!.apply(
      JSON.stringify({ changes: [{ ...add, parcel: 'p1', status: 'out_for_delivery' }] })
    )
    expect(deliveryList(repo, account, now)[0]?.source.id).toBe('redelivery')
    markReceived(repo, account, id)
    const later = now + 16 * 86400000
    expect(deliveryWork(repo, account, later, 30)).toBeNull()
    expect(repo.parcels(account)).toEqual([])
    save([first, mail('again', 'T-123 late duplicate', later)])
    deliveryWork(repo, account, later, 30)!.apply(JSON.stringify({ changes: [add] }))
    expect(deliveryList(repo, account, later)).toEqual([])
    repo.commit(account, [], ['synthetic'], repo.state(account))
    expect(repo.deliveryReceipts(account)).toEqual([])
    expect(repo.parcels(account)).toEqual([])
    repo.saveParcels(account, arriving)
    repo.removeAccount(account)
    expect(repo.parcels(account)).toEqual([])
    expect(repo.deliverySettings(account)).toEqual(noDeliveries)
  } finally {
    if (repo.open) repo.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('starts with the last 14 local days and advances the cutoff even for late downloads', () => {
  const dir = mkdtempSync(join(tmpdir(), 'volplane-delivery-lookback-'))
  const repo = new MailRepository(join(dir, 'mail.sqlite3'))
  const id = 'synthetic'
  const cutoff = new Date(now)
  cutoff.setDate(cutoff.getDate() - 14)
  try {
    repo.setAccount({ id, email: 'inbox@example.invalid', name: 'Synthetic' })
    repo.editWorkflow(id, 0, (state) => {
      state.noiseSorting = true
      state.deliveryConsent = true
    })
    const messages = [
      mail('old', 'Older than the cutoff', cutoff.getTime() - 1),
      mail('edge', 'At the cutoff', cutoff.getTime())
    ]
    const save = () => repo.commit(id, [{ id: 'synthetic', messages }], [], repo.state(id))
    save()
    const work = deliveryWork(repo, id, now, 30)!
    expect(JSON.parse(work.input.prompt).mail.map((m: { text: string }) => m.text)).toEqual([
      'At the cutoff'
    ])
    work.apply('{"changes":[]}')
    messages.push(mail('late', 'Earlier mail downloaded later', cutoff.getTime() + 1))
    save()
    expect(deliveryWork(repo, id, now + 2000, 30)).toBeNull()
  } finally {
    repo.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('reads a preview once, revisits the body, and discards a response if its mail became Spam', () => {
  const dir = mkdtempSync(join(tmpdir(), 'volplane-delivery-preview-'))
  const repo = new MailRepository(join(dir, 'mail.sqlite3'))
  const id = 'synthetic'
  const save = (message: Message) =>
    repo.commit(id, [{ id, messages: [message] }], [], repo.state(id))
  try {
    repo.setAccount({ id, email: 'inbox@example.invalid', name: 'Synthetic' })
    repo.editWorkflow(id, 0, (state) => {
      state.noiseSorting = true
      state.deliveryConsent = true
    })
    const preview = {
      ...first,
      labels: ['INBOX'],
      text: '',
      preview: 'Synthetic preview',
      partial: { attachments: false }
    }
    save(preview)
    const listed = deliveryWork(repo, id, now, 30)!
    expect(JSON.parse(listed.input.prompt).mail[0]).toMatchObject({
      previewOnly: true,
      text: preview.preview
    })
    listed.apply(JSON.stringify({ changes: [{ ...add, due: localDay(now) }] }))
    expect(deliveryWork(repo, id, now, 30)).toBeNull()
    save({ ...first, labels: ['INBOX'] })
    const body = deliveryWork(repo, id, now, 30)!
    expect(JSON.parse(body.input.prompt).mail[0]).toMatchObject({
      previewOnly: false,
      text: first.text,
      previouslySeen: ['p1']
    })
    save(first)
    expect(() => body.current()).not.toThrow()
    expect(deliveryList(repo, id, now)).toHaveLength(1)
    save({ ...first, labels: ['SPAM'] })
    expect(() => body.current()).toThrow('changed')
    expect(repo.parcels(id)).toEqual([])
    expect(deliveryWork(repo, id, now, 30)).toBeNull()
    save(first)
    expect(repo.deliveryMail(id, 0, 30)).toHaveLength(1)
  } finally {
    repo.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
