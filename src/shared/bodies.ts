import type { Message } from './contracts'

// The HTML bodies of downloaded messages, each named for good (a message's own by its ID, a
// forwarded one's by its place in it), oldest first: what the probe window prepares ahead.
export const messageBodies = (messages: Message[]) =>
  messages.flatMap((message) =>
    message.partial
      ? []
      : [{ id: message.id, html: message.html }, ...(message.forwarded ?? []).map((forwarded, at) => ({ id: `${message.id}/${at}`, html: forwarded.html }))]
  )
