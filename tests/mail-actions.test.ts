import { expect, it } from 'vitest'
import { actionDelta, inverseDelta } from '../src/main/mail/operations'

it('records only actual per-message changes, including different labels within one thread', () => {
  expect(actionDelta(['INBOX', 'STARRED'], 'archive')).toEqual({ add: [], remove: ['INBOX'] })
  expect(actionDelta(['STARRED'], 'archive')).toEqual({ add: [], remove: [] })
  expect(actionDelta(['INBOX', 'custom_a'], 'move', 'custom_b')).toEqual({
    add: ['custom_b'],
    remove: ['INBOX']
  })
  expect(actionDelta(['custom_a'], 'removeLabel', 'custom_a')).toEqual({
    add: [],
    remove: ['custom_a']
  })
})
it('undo changes only applicable deltas and preserves concurrent unrelated edits', () => {
  expect(
    inverseDelta({ add: ['custom_a'], remove: ['INBOX'] }, ['custom_a', 'STARRED', 'custom_b'], [])
  ).toEqual({ add: ['INBOX'], remove: ['custom_a'], conflicts: [] })
})
it('does not overwrite same-label concurrent changes or history interference', () => {
  expect(
    inverseDelta({ add: ['custom_a'], remove: ['INBOX'] }, ['INBOX', 'custom_a'], ['custom_a'])
  ).toEqual({ add: [], remove: [], conflicts: ['custom_a', 'INBOX'] })
})
it('predicts a conversation with a reply draft as the conversation it is: Move to Inbox adds INBOX', () => {
  // The window passes every message's labels together; the draft rule is main's, per message.
  expect(actionDelta(['SENT', 'DRAFT'], 'inbox')).toEqual({ add: ['INBOX'], remove: [] })
})
