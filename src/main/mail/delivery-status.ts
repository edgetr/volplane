import {
  DeliveryAction,
  DeliveryReport,
  DeliveryStatus,
  type DeliveryRecipient
} from '../../shared/contracts'

// RFC 3464 groups are separate header blocks. Never borrow a missing field
// from another recipient, and never turn a partial report into global success.
function withoutComments(value: string): string | undefined {
  let result = '',
    depth = 0,
    quoted = false,
    escaped = false
  for (const char of value) {
    if (escaped) {
      if (!depth) result += char
      escaped = false
    } else if (char === '\\') {
      escaped = true
      if (!depth) result += char
    } else if (!depth && char === '"') {
      quoted = !quoted
      result += char
    } else if (!quoted && char === '(') {
      if (!depth) result += ' '
      depth++
    } else if (!quoted && char === ')') {
      if (!depth) return undefined
      depth--
    } else if (!depth) result += char
  }
  return depth || quoted || escaped ? undefined : result.trim()
}
function fields(block: string): Map<string, string[]> | undefined {
  const lines = block.split('\n'),
    unfolded: string[] = []
  for (const line of lines) {
    if (/^[ \t]/.test(line)) {
      if (!unfolded.length) return undefined
      unfolded[unfolded.length - 1] += ' ' + line.trim()
    } else unfolded.push(line)
  }
  const result = new Map<string, string[]>()
  for (const line of unfolded) {
    const match = /^([!-9;-~]+):[ \t]*(.*)$/.exec(line)
    if (!match) return undefined
    const key = match[1]!.toLowerCase(),
      values = result.get(key) ?? []
    values.push(match[2]!)
    result.set(key, values)
  }
  return result
}
function single(block: Map<string, string[]>, name: string): string | undefined {
  const values = block.get(name)
  return values?.length === 1 ? withoutComments(values[0]!) : undefined
}
function typedAddress(value: string | undefined) {
  const match = value && /^([!#$%&'*+\-/0-9=?A-Z^_`a-z{|}~]+)[ \t]*;[ \t]*(.+)$/.exec(value)
  if (!match || /[\x00-\x1f\x7f]/.test(match[2]!)) return undefined
  return { addressType: match[1]!, address: match[2]!.trim() }
}
export function parseDeliveryStatus(text: string): DeliveryReport {
  const blocks = text
    .replace(/\r\n/g, '\n')
    .trim()
    .split(/\n[ \t]*\n/)
  const message = fields(blocks.shift() ?? '')
  const recipients: DeliveryRecipient[] = []
  let incomplete =
    !message || !typedAddress((message && single(message, 'reporting-mta')) || undefined)
  // Optional extension only; do not guess from the outer message or X- headers.
  const original = message && single(message, 'original-message-id')
  const originalMessageId =
    original && /^<[^\s<>]+@[^\s<>]+>$/.test(original) ? original : undefined
  for (const block of blocks) {
    const group = fields(block)
    const finalRecipient = group && typedAddress(single(group, 'final-recipient'))
    const action = DeliveryAction.safeParse(group && single(group, 'action')?.toLowerCase())
    const status = DeliveryStatus.safeParse(group && single(group, 'status'))
    if (!group || !finalRecipient || !action.success || !status.success) {
      incomplete = true
      continue
    }
    recipients.push({ finalRecipient, action: action.data, status: status.data })
  }
  return DeliveryReport.parse({
    ...(originalMessageId ? { originalMessageId } : {}),
    recipients,
    incomplete: incomplete || !recipients.length
  })
}
