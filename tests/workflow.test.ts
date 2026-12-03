import { expect, it } from 'vitest'
import { splitMatches, unresolvedContent } from '../src/main/mail/workflow'
import { draftSendBody } from '../src/main/mail/drafts'
import { defaultWorkflow, untouchedStarredSplit, WorkflowState, type Split } from '../src/shared/workflow'
import type { Thread } from '../src/shared/contracts'

const thread: Thread = {
  id: 'thread',
  messages: [
    {
      id: 'a',
      threadId: 'thread',
      from: 'a@example.invalid',
      to: 'owner@example.invalid',
      subject: 'Alpha',
      date: 1,
      labels: ['INBOX', 'STARRED'],
      text: '',
      html: '',
      attachments: []
    },
    {
      id: 'b',
      threadId: 'thread',
      from: 'b@example.invalid',
      to: 'owner@example.invalid',
      subject: 'Beta',
      date: 2,
      labels: ['INBOX', 'IMPORTANT'],
      text: '',
      html: '',
      attachments: []
    }
  ]
}
const custom: Split = {
  id: 'starred-alpha',
  name: 'Starred mail',
  kind: 'custom',
  from: '',
  subject: '',
  labels: ['STARRED'],
  attachment: false,
  active: true,
  hidden: false
}
it('split conjunction cannot combine sender, subject and labels from different messages', () => {
  const split = { ...custom, from: 'b@example.invalid' }
  expect(splitMatches(split, thread)).toBe(false)
  expect(splitMatches({ ...split, from: 'a@example.invalid', subject: 'Alpha' }, thread)).toBe(true)
  expect(splitMatches({ ...split, from: 'a@example.invalid', subject: 'Beta' }, thread)).toBe(false)
})
it('generated grouped sender splits match any exact sender while preserving the other predicates', () => {
  const grouped = { ...custom, senders: ['a@example.invalid', 'b@example.invalid'] }
  expect(splitMatches(grouped, thread)).toBe(true)
  expect(splitMatches({ ...grouped, senders: ['outside@example.invalid'] }, thread)).toBe(false)
  expect(splitMatches({ ...grouped, subject: 'missing' }, thread)).toBe(false)
})
it('older saved workflow records default automation to off', () => {
  const { autoOrganize: _autoOrganize, autoCleanup: _autoCleanup, ...old } = defaultWorkflow()
  expect(WorkflowState.parse(old)).toMatchObject({ autoOrganize: false, autoCleanup: false })
})
it('the defaults are Important, Other and Noise; only an untouched "Starred inbox" split counts as the old default', () => {
  expect(defaultWorkflow().splits.map((split) => split.id)).toEqual(['important', 'other', 'noise'])
  const old: Split = { ...custom, id: 'starred', name: 'Starred inbox' }
  expect(untouchedStarredSplit(old)).toBe(true)
  for (const edited of [{ ...old, name: 'Starred' }, { ...old, labels: ['STARRED', 'IMPORTANT'] }, { ...old, active: false }])
    expect(untouchedStarredSplit(edited)).toBe(false)
})
it('draft, spam, trash and sent-only labels cannot create inbox split membership', () => {
  for (const labels of [['INBOX', 'DRAFT'], ['INBOX', 'TRASH'], ['INBOX', 'SPAM'], ['SENT']])
    expect(
      splitMatches(defaultWorkflow().splits[1]!, {
        ...thread,
        messages: [{ ...thread.messages[0]!, labels }]
      })
    ).toBe(false)
})
it('authoritative variable detection sees rich text marks, entities, plain text and unsupported placeholders', () => {
  for (const html of [
    '<p>{{recip<strong>ient.email</strong>}}</p>',
    '<p>&#123;&#123;recipient.email&#125;&#125;</p>',
    '<p>&#x7b;&#x7b;recipient.email&#x7d;&#x7d;</p>'
  ])
    expect(unresolvedContent({ html, text: '', subject: '' })).toContain('recipient.email')
  expect(
    unresolvedContent({
      html: '<p>Resolved</p>',
      text: '{{missing}}',
      subject: ''
    })
  ).toEqual(['missing'])
  expect(
    unresolvedContent({ html: '<p>{{unsupported!}}</p>', text: '', subject: '' })
  ).toHaveLength(1)
  for (const html of [
    '<a href="https://example.invalid/{{ticket}}">Open ticket</a>',
    '<a href="https://example.invalid/&#123;&#123;ticket&#125;&#125;" title="{{title}}">Open</a>',
    '<img src="cid:image@volplane.local" alt="{{description}}">'
  ])
    expect(unresolvedContent({ html, text: 'Open', subject: '' }).length).toBeGreaterThan(0)
  expect(
    unresolvedContent({
      html: '<p>Resolved</p>',
      text: 'Resolved',
      subject: 'Resolved'
    })
  ).toEqual([])
})
it('variable detection leaves quoted and forwarded mail alone, and still checks the user’s own text', async () => {
  const quoted =
    '<blockquote><p>Use {{name}} in the template</p><a href="https://example.invalid/{{ticket}}">Open</a>' +
    '<blockquote><p>{{deeper}}</p></blockquote><p>and {{again}} after it</p></blockquote>'
  // What a send checks: the body as it is sent, its text made from the HTML.
  const sent = async (html: string) =>
    unresolvedContent({
      subject: 'Re: templates',
      ...(await draftSendBody({ format: 'rich', html, text: '', attachments: [] } as never))
    })
  expect(await sent(`<p>Thanks, that works.</p>${quoted}`)).toEqual([])
  expect(await sent(`<p>Hi {{first_name}}</p>${quoted}<p>{{signoff}}</p>`)).toEqual(['first_name', 'signoff'])
  expect(
    unresolvedContent({ subject: '', html: '', text: 'Sure.\n\nA wrote:\n> Hello {{name}}\n>> {{older}}' })
  ).toEqual([])
  expect(
    unresolvedContent({ subject: '{{topic}}', html: '', text: 'Hi {{mine}}\n> Hello {{name}}' })
  ).toEqual(['topic', 'mine'])
})
