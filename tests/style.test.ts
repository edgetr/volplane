import { expect, it } from 'vitest'
import type { Message } from '../src/shared/contracts'
import { chooseSamples, parseStyle, sentMessages, STYLE, styleGuide, summaryText } from '../src/main/ai/style'

const OWN = 'me@example.invalid'
const now = Date.UTC(2026, 9, 23)
const sent = (id: string, to: string, text: string, days = 1, labels = ['SENT']): Message =>
  ({
    id,
    threadId: `t-${id}`,
    from: `Me <${OWN}>`,
    to,
    cc: '',
    replyTo: '',
    rfcMessageId: '',
    references: '',
    inReplyTo: '',
    subject: `Subject ${id}`,
    date: now - days * 86400000,
    labels,
    text,
    preview: '',
    html: '',
    attachments: []
  }) as unknown as Message
const long = (word: string) => `${word} `.repeat(20).trim()

it('reads only the user\'s own sent mail of the last year, newest first', () => {
  const messages = [
    sent('old', 'a@x.invalid', long('old'), 400),
    sent('draft', 'a@x.invalid', long('draft'), 1, ['SENT', 'DRAFT']),
    sent('received', 'a@x.invalid', long('in'), 1, ['INBOX']),
    sent('b', 'a@x.invalid', long('b'), 3),
    sent('a', 'a@x.invalid', long('a'), 2)
  ]
  expect(sentMessages(messages, now).map((message) => message.id)).toEqual(['a', 'b'])
})

it('chooses a varied set: at most two messages to one person and six to one domain, never short ones', () => {
  const messages = [
    ...['1', '2', '3'].map((id) => sent(`ali${id}`, 'Ali <ali@one.invalid>', long('ali'))),
    ...['1', '2', '3', '4', '5', '6', '7'].map((id) => sent(`team${id}`, `p${id}@team.invalid`, long('team'))),
    sent('short', 'cem@three.invalid', 'Thanks!'),
    sent('self', OWN, long('note'))
  ]
  const { samples, people } = chooseSamples(sentMessages(messages, now), new Set([OWN]))
  const ids = samples.map((sample) => sample.message.id)
  expect(ids.filter((id) => id.startsWith('ali'))).toHaveLength(2)
  expect(ids.filter((id) => id.startsWith('team'))).toHaveLength(6)
  expect(ids).not.toContain('short')
  expect(ids).not.toContain('self')
  expect(people).toBe(7)
  expect(samples[0]!.to).toBe('Ali <ali@one.invalid>')
  expect(samples.length).toBeLessThanOrEqual(STYLE.samples)
})

it('parses a completed answer: the summary, a style, and a scheduling link only when the user wrote it', () => {
  const samples = chooseSamples([sent('a', 'a@x.invalid', `${long('a')} Book a time: https://cal.example/ege`)], new Set([OWN])).samples
  const answer = (link: string) =>
    `<summary>\n## Overall vibe\n- **Direct** Short.\n</summary>\n<style>{"about":{"describe":"Founder at Edgetr","signOff":"Thanks,\\nEge","schedulingLink":"${link}"},"prompt":"Write briefly.","audiences":[{"name":"Clients","who":"People hiring him","rules":"Lead with the ask."},{"name":"","rules":"dropped"}]}</style>`
  const parsed = parseStyle(answer('https://cal.example/ege'), samples)
  expect(parsed).toMatchObject({
    about: { describe: 'Founder at Edgetr', signOff: 'Thanks,\nEge', schedulingLink: 'https://cal.example/ege' },
    prompt: 'Write briefly.',
    audiences: [{ name: 'Clients', who: 'People hiring him', rules: 'Lead with the ask.' }],
    advanced: null
  })
  expect(parsed?.summary).toBe('## Overall vibe\n- **Direct** Short.')
  // A link the model made up, or one that is not https, is left out.
  expect(parseStyle(answer('https://evil.example/x'), samples)?.about.schedulingLink).toBe('')
  expect(parseStyle('<summary>x</summary>', samples)).toBeNull()
  expect(parseStyle('<style>{"prompt":""}</style>', samples)).toBeNull()
})

it('the summary streams without its tags or the style block', () => {
  expect(summaryText('<summary>\n## Overall vibe\n- One')).toBe('## Overall vibe\n- One')
  expect(summaryText('<summary>A</summary>\n<style>{"prompt"')).toBe('A')
})

it('the guide gives the user\'s settings, and an advanced guide fills in its variables', () => {
  const style = {
    about: { describe: 'Founder', signOff: 'Thanks, Ege', schedulingLink: '' },
    prompt: 'Write briefly.',
    audiences: [{ id: crypto.randomUUID(), name: 'Clients', who: 'People hiring him', rules: 'Lead with the ask.' }],
    advanced: null
  }
  const guide = styleGuide(style)
  expect(guide).toContain('How they describe themselves: Founder')
  expect(guide).toContain('Write briefly.')
  expect(guide).toContain('- Clients (People hiring him): Lead with the ask.')
  const advanced = styleGuide({ ...style, advanced: 'Be {style} Sign as {sign_off}. {unknown}' })
  expect(advanced).toContain('Be Write briefly. Sign as Thanks, Ege. {unknown}')
  expect(styleGuide(null)).toBe('')
})
