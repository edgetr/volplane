import { describe, it, expect } from 'vitest'
import { decodeThread } from '../src/main/mail/gmail'
import { DeliveryReport } from '../src/shared/contracts'
import { parseDeliveryStatus } from '../src/main/mail/delivery-status'

const group = (address = 'First@example.invalid', action = 'delivered', status = '2.0.0') =>
  `Final-Recipient: rfc822; ${address}\r\nAction: ${action}\r\nStatus: ${status}`
const machine = (...groups: string[]) =>
  `Reporting-MTA: dns; example.invalid\r\n\r\n${groups.join('\r\n\r\n')}\r\n`
const part = (text: string) => ({
  mimeType: 'message/delivery-status',
  body: { data: Buffer.from(text).toString('base64url') }
})
const message = (
  parts: unknown[],
  mimeType = 'multipart/report',
  contentType = 'multipart/report; report-type="delivery-status"'
) => ({
  id: 'message',
  threadId: 'thread',
  internalDate: '1',
  payload: {
    mimeType,
    headers: [
      { name: 'Content-Type', value: contentType },
      { name: 'Subject', value: 'Delivery Status Notification (Failure)' }
    ],
    parts
  }
})
const decode = (value: unknown) => decodeThread({ id: 'thread', messages: [value] }).messages[0]!
describe('recipient-local delivery reports', () => {
  it('attributes each action and status to its own recipient', () => {
    const report = decode(
      message([part(machine(group(), group('second@example.invalid', 'failed', '5.1.1')))])
    ).deliveryReport!
    expect(report.incomplete).toBe(false)
    expect(report.recipients.map((v) => [v.finalRecipient.address, v.action, v.status])).toEqual([
      ['First@example.invalid', 'delivered', '2.0.0'],
      ['second@example.invalid', 'failed', '5.1.1']
    ])
  })
  it('never crosses groups or accepts duplicate/empty required fields', () => {
    for (const broken of [
      group().replace('Status: 2.0.0', ''),
      group().replace('Action: delivered', ''),
      group() + '\r\nAction: failed',
      group().replace('Final-Recipient: rfc822; First@example.invalid', 'Final-Recipient:')
    ]) {
      const report = parseDeliveryStatus(
        machine(broken, group().replace('Action: delivered', 'Action:'))
      )
      expect(report.recipients).toEqual([])
      expect(report.incomplete).toBe(true)
    }
  })
  it('rejoins Gmail FULL per-message headers with only their own child recipient body', () => {
    const normalized = {
      mimeType: 'message/delivery-status',
      body: { size: 0 },
      parts: [
        {
          mimeType: 'text/plain',
          headers: [
            { name: 'Reporting-MTA', value: 'dns; example.invalid' },
            { name: 'X-Original-Message-ID', value: '<not-a-standard-correlation@example.invalid>' }
          ],
          body: {
            data: Buffer.from(group('First@example.invalid', 'failed', '5.1.3')).toString(
              'base64url'
            )
          }
        }
      ]
    }
    const decoded = decode(message([normalized]))
    expect(decoded.deliveryReport).toEqual({
      recipients: [
        {
          finalRecipient: { addressType: 'rfc822', address: 'First@example.invalid' },
          action: 'failed',
          status: '5.1.3'
        }
      ],
      incomplete: false
    })
    expect(decoded.text).toBe('')
    normalized.parts[0]!.headers[0]!.value =
      'dns; example.invalid\r\n\r\nFinal-Recipient: rfc822; injected@example.invalid'
    expect(decode(message([normalized])).deliveryReport).toEqual({
      recipients: [],
      incomplete: true
    })
  })
  it('excludes ordinary subjects, wrong report-type, attached/forwarded reports', () => {
    expect(
      decode(message([part(machine(group()))], 'multipart/mixed')).deliveryReport
    ).toBeUndefined()
    expect(
      decode(
        message(
          [part(machine(group()))],
          'multipart/report',
          'multipart/report; report-type=delivery-status-spoof'
        )
      ).deliveryReport
    ).toBeUndefined()
    expect(
      decode(
        message([
          {
            mimeType: 'message/rfc822',
            parts: [{ mimeType: 'multipart/report', parts: [part(machine(group()))] }]
          }
        ])
      ).deliveryReport
    ).toEqual({ recipients: [], incomplete: true })
    expect(
      decode(message([{ ...part(machine(group())), filename: 'attached.dsn' }])).deliveryReport
    ).toEqual({ recipients: [], incomplete: true })
  })
  it('normalizes strict legacy cache records to incomplete without a global claim', () => {
    expect(DeliveryReport.parse({ action: 'delivered', status: '2.0.0' })).toEqual({
      recipients: [],
      incomplete: true
    })
    expect(
      DeliveryReport.parse({
        originalMessageId: '<valid@example.invalid>',
        action: 'failed',
        status: '5.1.1'
      })
    ).toEqual({ originalMessageId: '<valid@example.invalid>', recipients: [], incomplete: true })
    expect(DeliveryReport.safeParse({ recipients: [], incomplete: false }).success).toBe(false)
  })
})
