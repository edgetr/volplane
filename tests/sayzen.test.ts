import { expect, it } from 'vitest'
import { followUpLabels } from '../src/renderer/sayzen'
import { copiedTasks, labels } from './sayzen-fixture'

const read = (text: string, html: string) => followUpLabels(html, () => text)
const html = copiedTasks(...labels)['text/html']
const text = copiedTasks(...labels)['text/plain']
const single = copiedTasks('A')['text/html']

it('accepts a marked first task element with optional platform wrapping and preserves exact labels', () => {
  const label = ' İpek  👋  e\u0301 '
  const duplicate = copiedTasks(label, label)
  for (const ending of ['\n', '\r\n']) {
    const payload = duplicate['text/plain'].replaceAll('\n', ending)
    expect(read(payload, duplicate['text/html'])).toEqual([label, label])
    expect(read(payload + ending, duplicate['text/html'])).toBeNull()
  }
  expect(read('A', single)).toEqual(['A'])
  expect(read('A', single.replace(':false', ':true'))).toBeNull()
  expect(read(text, '<meta charset="utf-8">' + html)).toEqual(labels)
  expect(
    read(text, '<html><body>\r\n<!--StartFragment-->' + html + '<!--EndFragment--></body></html>')
  ).toEqual(labels)
})

it('accepts platform styles and reordered attributes only on a marked task root', () => {
  const wrapped =
    '<html><body><!--StartFragment--><meta charset="utf-8">' +
    '<ul style="color: black" class="sz-open-tasks-v1-3" data-pm-slice="3 3 []" data-type="taskList">' +
    html.slice(html.indexOf('<li')).replaceAll('<li ', '<li style="color:black" ') +
    '<!--EndFragment--></body></html>'
  expect(read(text, wrapped)).toEqual(labels)
  expect(read('A', single.replace('<p ', '<p style="color: black" '))).toEqual(['A'])
  expect(
    read(
      text,
      wrapped.replace('class="sz-open-tasks-v1-3"', 'class="sz-open-tasks-v1-3" class="other"')
    )
  ).toBeNull()
  expect(
    read(text, html.replace('class="sz-open-tasks-v1-3"', 'style=\'class="sz-open-tasks-v1-3"\''))
  ).toBeNull()
})

it('rejects absent, nested, quoted, malformed, ambiguous or misplaced markers', () => {
  for (const other of [
    '',
    single,
    html + '<p>after</p>',
    html + html,
    html.slice(0, -5),
    html.replace(' class="sz-open-tasks-v1-3"', ''),
    ...['0', '1', '2', '03', '3 ', '3x', '101', '3 sz-open-tasks-v1-3'].map((n) =>
      html.replace('v1-3', 'v1-' + n)
    ),
    '<p>before</p>' + html,
    '<blockquote>' + html + '</blockquote>',
    '<!--' + html + '-->',
    "<div title='" + html + "'></div>",
    html.replace(' class=', ' data-class='),
    html.replace('taskList', 'other'),
    html.replace('data-checked="false"', 'data-checked="true"'),
    html.replace('<p>', '<p><img src="cid:test">'),
    html + 'x'.repeat(262_144)
  ])
    expect(read(text, other)).toBeNull()
})

it('requires four LF separators, one nonblank line per label and no controls', () => {
  for (const line of ['', '\n', '\n\n', '\n\n\n', '\n\n\n\n\n', '\r\r\r\r'])
    expect(read(labels.join(line), html)).toBeNull()
  for (const label of ['', ' ', '\u00a0', '\nA', 'A\n', 'A\r\n', 'A\nB', 'A\n\n\n\nB'])
    expect(read(label, single)).toBeNull()
  for (const control of ['\0', '\t', '\r', '\x1f', '\x7f', '\x80', '\x9f', '\u2028', '\u2029'])
    expect(read('A' + control + 'B', single)).toBeNull()
})

it('bounds the entire normalized text by task count and UTF-8 bytes', () => {
  for (const n of [100, 101]) {
    const many = copiedTasks(...Array<string>(n).fill('A'))
    expect(read(many['text/plain'], many['text/html'])?.length).toBe(n === 100 ? 100 : undefined)
  }
  const label = '👋' + 'a'.repeat(32_768 - 4 - 4 - 1)
  const pair = copiedTasks(label, 'b')
  const windows = pair['text/plain'].replaceAll('\n', '\r\n')
  expect(read(windows, pair['text/html'])).toEqual([label, 'b'])
  expect(read(windows + 'a', pair['text/html'])).toBeNull()
})

it('does not request text for ordinary HTML or an oversized fragment', () => {
  for (const html of ['<p>Ordinary</p>', single + ' '.repeat(262_144)]) {
    expect(
      followUpLabels(html, () => {
        throw new Error('Unexpected text read')
      })
    ).toBeNull()
  }
})
