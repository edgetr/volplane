// @vitest-environment node
// Supplemental: synthetic, adversarial and seeded random MIME for the attached-message reader,
// which parses untrusted bytes synchronously in main. No real mail.
import { describe, expect, it } from 'vitest'
import { embeddedParts, parameter, uncomment, type MimePart } from '../src/main/mail/mime'
import { parseInvite } from '../src/main/mail/calendar'

const TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/
// Generous for a slow machine: the inputs below took a few milliseconds to a few tens here, and
// the quadratic reader they guard against took seconds on the smallest of them.
const BOUND = 400
// The seeded random input below is judged as a whole, not parse by parse: the 400 messages took
// about 30 ms in all here, and one garbage collection or a descheduled worker on a loaded machine
// can stretch a single parse past any per-parse bound. A reader that goes quadratic on any of
// them would take seconds over the lot.
const FUZZ_BUDGET = 1000

// Milliseconds `work` takes. A stall (a collection, a descheduled worker) hits one run and not its
// repeat, while a reader that really is too slow on this input is slow on both: so a run over the
// bound is measured once more and the faster of the two counts.
function timed(work: () => void) {
  let best = Infinity
  for (let attempt = 0; attempt < 2 && best >= BOUND; attempt++) {
    const started = performance.now()
    work()
    best = Math.min(best, performance.now() - started)
  }
  return best
}

// mulberry32: the same sequence on every run.
function random(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

const all = (part: MimePart): MimePart[] => [part, ...(part.parts ?? []).flatMap(all)]
// Reads `source` and checks every limit the reader promises, and its time against BOUND unless the
// caller judges the time of many parses together (`perParse` false).
function parse(source: string | Buffer, id = '1', perParse = true) {
  const bytes = Buffer.isBuffer(source) ? source : Buffer.from(source, 'latin1')
  let tree = null as ReturnType<typeof embeddedParts>
  const took = timed(() => {
    tree = embeddedParts(bytes, id)
  })
  if (perParse) expect(took).toBeLessThan(BOUND)
  if (!tree) return { tree, took }
  const parts = all(tree)
  expect(parts.length).toBeLessThanOrEqual(1000)
  let leafBytes = 0
  const walk = (part: MimePart, depth: number) => {
    expect(depth).toBeLessThanOrEqual(16)
    expect(part.partId.length).toBeLessThanOrEqual(128)
    expect(part.headers.length).toBeLessThanOrEqual(200)
    expect(part.filename.length).toBeLessThanOrEqual(1024)
    expect(part.mimeType).toMatch(TYPE)
    if (part.mimeType.startsWith('multipart/')) {
      expect(part.body).toEqual({ size: 0 })
      for (const child of part.parts!) walk(child, depth + 1)
    } else {
      expect(part.parts).toBeUndefined()
      expect(Buffer.from(part.body.data!, 'base64url').length).toBe(part.body.size)
      leafBytes += part.body.size
    }
  }
  walk(tree, 0)
  // Decoding never makes bytes: every leaf is a disjoint stretch of the input, at most its size.
  expect(leafBytes).toBeLessThanOrEqual(bytes.length)
  return { tree, took }
}

describe('boundaries', () => {
  it('reads a multipart whose boundary is past RFC 2046’s 70 characters as plain text, in linear time', () => {
    for (const length of [71, 10000, 100000]) {
      const boundary = '-'.repeat(length)
      const body = `--${boundary}\r\nContent-Type: text/plain\r\n\r\nx\r\n${'-'.repeat(1000000)}`
      const { tree } = parse(`Content-Type: multipart/mixed; boundary="${boundary}"\r\n\r\n${body}`)
      expect(tree!.mimeType).toBe('text/plain')
      expect(tree!.parts).toBeUndefined()
      expect(Buffer.from(tree!.body.data!, 'base64url').toString('latin1')).toBe(body)
    }
  })

  it('finds delimiters only at line starts, in linear time, with the longest boundary allowed', () => {
    const boundary = '-'.repeat(70)
    // A megabyte of dashes on one line, then lines that are all a prefix of the delimiter.
    const noise = `${'-'.repeat(1000000)}\r\n${`${'-'.repeat(71)}\r\n`.repeat(20000)}`
    const { tree } = parse(
      `Content-Type: multipart/mixed; boundary="${boundary}"\r\n\r\n--${boundary}\r\n\r\n${noise}--${boundary}\r\n\r\nlast\r\n--${boundary}--\r\n`
    )
    expect(tree!.parts!.map((part) => Buffer.from(part.body.data!, 'base64url').toString('latin1'))).toEqual([
      noise.slice(0, -2),
      'last'
    ])
  })

  it('reads delimiter-like text in a body as text, and a delimiter with transport padding as one', () => {
    const { tree } = parse(
      [
        'Content-Type: multipart/mixed; boundary=b',
        '',
        '--b',
        '',
        ' --b',
        '--bx',
        '--b-- trailing',
        'x--b',
        '--b \t',
        '',
        'second',
        '--b-- ',
        'epilogue'
      ].join('\n')
    )
    expect(tree!.parts!.map((part) => Buffer.from(part.body.data!, 'base64url').toString())).toEqual([
      ' --b\n--bx\n--b-- trailing\nx--b',
      'second'
    ])
  })

  it('reads a multipart with no boundary, an empty one or a control character in it as plain text', () => {
    for (const type of ['multipart/mixed', 'multipart/mixed; boundary=""', 'multipart/mixed; boundary="a\tb"', 'multipart/mixed; boundary'])
      expect(parse(`Content-Type: ${type}\r\n\r\n--x\r\nbody`).tree!.mimeType).toBe('text/plain')
  })
})

describe('comments', () => {
  it('reads types and dispositions with RFC 5322 comments, nested and quoted', () => {
    const { tree } = parse(
      [
        'Content-Type: multipart/mixed (a (nested) comment); (before) boundary="x (not a comment)" (after)',
        '',
        '--x (not a comment)',
        'Content-Type: application/pdf (Portable \\) Document)',
        'Content-Disposition: attachment (file); filename="q (1).pdf"',
        'Content-Transfer-Encoding: base64 (encoded)',
        '',
        Buffer.from('%PDF').toString('base64'),
        '--x (not a comment)',
        'Content-Type: text/plain; name=report(1).txt',
        '',
        'text',
        '--x (not a comment)--'
      ].join('\r\n')
    )
    expect(tree!.mimeType).toBe('multipart/mixed')
    expect(tree!.parts!.map((part) => [part.mimeType, part.filename, Buffer.from(part.body.data!, 'base64url').toString()])).toEqual([
      ['application/pdf', 'q (1).pdf', '%PDF'],
      ['text/plain', 'report(1).txt', 'text']
    ])
  })

  it('removes comments right beside a type or parameter value; only a file name keeps its parentheses', () => {
    for (const [value, expected] of [
      // Beside an unquoted value, after it or before it, and beside the type.
      ['multipart/mixed; boundary=b(comment)', 'multipart/mixed; boundary=b '],
      ['multipart/mixed; boundary=(comment)b', 'multipart/mixed; boundary= b'],
      ['multipart/mixed(comment); boundary=b (after)', 'multipart/mixed ; boundary=b  '],
      ['base64(encoded)', 'base64 '],
      // Inside a quoted string a parenthesis is the value's; after it, a comment.
      ['multipart/mixed; boundary="b(not a comment)"', 'multipart/mixed; boundary="b(not a comment)"'],
      ['multipart/mixed; boundary="b"(comment)', 'multipart/mixed; boundary="b" '],
      // Nested, and with quoted pairs that neither close nor open one.
      ['text/plain; charset=utf-8(a (nested) comment); format=flowed', 'text/plain; charset=utf-8 ; format=flowed'],
      ['text/plain; charset=utf-8(an \\) escaped \\( pair); format=flowed', 'text/plain; charset=utf-8 ; format=flowed'],
      // A file name's unquoted value keeps parentheses that follow its characters, in any letter
      // case and RFC 2231 section; a comment before it or after a space is still one.
      ['attachment; filename=report(1).pdf', 'attachment; filename=report(1).pdf'],
      ["attachment; FILENAME*=utf-8''report(1).pdf", "attachment; FILENAME*=utf-8''report(1).pdf"],
      ['text/plain; name*0=report(1); name*1*=.txt', 'text/plain; name*0=report(1); name*1*=.txt'],
      ['attachment; filename=report.pdf (comment)', 'attachment; filename=report.pdf  '],
      ['attachment; filename=(comment)report.pdf', 'attachment; filename= report.pdf'],
      // Only a file name: another parameter after it, or one whose name merely contains "name".
      ['attachment; filename=a(1).pdf; size=10(bytes)', 'attachment; filename=a(1).pdf; size=10 '],
      ['text/plain; xname=a(b); boundary=c(d)', 'text/plain; xname=a ; boundary=c ']
    ] as const)
      expect(uncomment(value)).toBe(expected)
    expect(parameter('text/plain; charset=iso-8859-9(Turkish)', 'charset')).toBe('iso-8859-9')
    expect(parameter('multipart/mixed; boundary=b(comment)', 'boundary')).toBe('b')
    expect(parameter('text/plain; name=report(1).txt', 'name')).toBe('report(1).txt')
    expect(parameter('text/plain', 'charset')).toBeUndefined()
  })

  it('splits a multipart whose boundary has a comment beside it at the boundary itself', () => {
    const { tree } = parse(
      [
        'Content-Type: multipart/mixed; boundary=b(comment)',
        '',
        '--b',
        'Content-Type: text/plain',
        '',
        'Shown',
        '--b--'
      ].join('\r\n')
    )
    expect(tree!.parts!.map((part) => [part.mimeType, Buffer.from(part.body.data!, 'base64url').toString()])).toEqual([
      ['text/plain', 'Shown']
    ])
  })

  it('reads unbalanced comments and quotes without throwing', () => {
    for (const type of [
      'multipart/mixed (unclosed; boundary=x',
      'multipart/mixed; boundary="unclosed',
      `multipart/mixed ${'('.repeat(10000)}`,
      `multipart/mixed ${')'.repeat(10000)}; boundary=x`,
      `multipart/mixed; boundary=x ${'(\\'.repeat(5000)}`,
      `text/plain; name="${'\\'.repeat(9999)}"`,
      `multipart/mixed; ${'a=b; '.repeat(3000)}boundary=x`,
      `text/plain; ${Array.from({ length: 2000 }, (_, at) => `filename*${at}*=x`).join('; ')}`,
      `text/plain; filename*0*=utf-8''a; filename*4000000000=b`
    ])
      parse(`Content-Type: ${type}\r\nContent-Disposition: ${type}\r\n\r\n--x\r\nbody\r\n--x--`)
  })
})

describe('adversarial input', () => {
  const header = 'Content-Type: text/plain\r\n'
  const cases: [string, () => string][] = [
    ['200 nested multiparts', () => {
      let nested = 'Content-Type: text/plain\r\n\r\nDeepest'
      for (let level = 199; level >= 0; level--)
        nested = `Content-Type: multipart/mixed; boundary="b${level}"\r\n\r\n--b${level}\r\n${nested}\r\n--b${level}--`
      return nested
    }],
    ['16 nested multiparts around 5 MB of empty lines', () => {
      let nested = `Content-Type: text/plain\r\n\r\n${'\n'.repeat(5000000)}`
      for (let level = 15; level >= 0; level--)
        nested = `Content-Type: multipart/mixed; boundary="b${level}"\r\n\r\n--b${level}\r\n${nested}\r\n--b${level}--`
      return nested
    }],
    ['16 nested multiparts around 5 MB of lines that start like their delimiters', () => {
      let nested = `Content-Type: text/plain\r\n\r\n${'--b1\r\n'.repeat(800000)}`
      for (let level = 15; level >= 0; level--)
        nested = `Content-Type: multipart/mixed; boundary="b${level}"\r\n\r\n--b${level}\r\n${nested}\r\n--b${level}--`
      return nested
    }],
    ['16 nested multiparts around 5 MB of bare "--" lines', () => {
      let nested = `Content-Type: text/plain\r\n\r\n${'--\n'.repeat(1600000)}`
      for (let level = 15; level >= 0; level--)
        nested = `Content-Type: multipart/mixed; boundary="b${level}"\r\n\r\n--b${level}\r\n${nested}\r\n--b${level}--`
      return nested
    }],
    ['16 nested 70-character boundaries and 5 MB of lines that share all but their end', () => {
      const shared = 'q'.repeat(68)
      let nested = `Content-Type: text/plain\r\n\r\n${`--${shared}zz\r\n`.repeat(65000)}`
      for (let level = 15; level >= 0; level--) {
        const boundary = `${shared}${String(level).padStart(2, '0')}`
        nested = `Content-Type: multipart/mixed; boundary="${boundary}"\r\n\r\n--${boundary}\r\n${nested}\r\n--${boundary}--`
      }
      return nested
    }],
    ['40,000 tiny parts', () => `Content-Type: multipart/mixed; boundary="w"\r\n\r\n${'--w\r\n\r\nx\r\n'.repeat(40000)}--w--`],
    ['40,000 empty parts', () => `Content-Type: multipart/mixed; boundary="w"\r\n\r\n${'--w\r\n'.repeat(40000)}--w--`],
    ['a 5 MB header block without an end', () => `Subject: ${'x'.repeat(5000000)}`],
    ['a header folded over 1,000,000 lines', () => `Content-Type: multipart/mixed;\r\n${' boundary=x;\r\n'.repeat(1000000)}\r\nbody`],
    ['100,000 header fields', () => `${'X-A: b\r\n'.repeat(100000)}Content-Type: text/html\r\n\r\nbody`],
    ['a 5 MB structured field', () => `Content-Type: multipart/mixed; boundary=${'b'.repeat(5000000)}\r\n\r\nbody`],
    ['a 5 MB file name', () => `${header}Content-Disposition: attachment; filename="=?utf-8?B?${'QUJD'.repeat(1250000)}?="\r\n\r\nx`],
    ['a 5 MB body on one line', () => `${header}\r\n${'y'.repeat(5000000)}`],
    ['5 MB of lone carriage returns', () => `${header}\r\n${'\r'.repeat(5000000)}`],
    ['mixed line breaks', () => 'Content-Type: multipart/mixed; boundary=m\n\r\n--m\r\nA: b\n\r\nx\r--m\n\n--m\r\n\nlast\n--m--'],
    ['truncated and invalid base64', () => `${header}Content-Transfer-Encoding: base64\r\n\r\nQUJD=RE*&^%$\r\nQU`],
    ['5 MB of padding and junk base64', () => `${header}Content-Transfer-Encoding: base64\r\n\r\n${'=*'.repeat(2500000)}`],
    ['dangling quoted-printable', () => `${header}Content-Transfer-Encoding: quoted-printable\r\n\r\n=\r\n=4=G=  =${' '.repeat(100000)}x=\r=`],
    ['5 MB of quoted-printable equals signs and spaces', () => `${header}Content-Transfer-Encoding: quoted-printable\r\n\r\n${'= '.repeat(2500000)}`],
    ['a digest of 5,000 messages', () => `Content-Type: multipart/digest; boundary=d\r\n\r\n${'--d\r\n\r\nSubject: s\r\n\r\nbody\r\n'.repeat(5000)}--d--`],
    ['no header at all', () => '\r\n\r\n\r\nbody'],
    ['only line breaks', () => '\r\n'.repeat(1000000)],
    ['nothing', () => '']
  ]
  for (const [name, source] of cases) it(`reads ${name} in bounded time and size`, () => void parse(source()))

  it('keeps ids within an attachment id however deep the caller’s id already is', () => {
    let nested = 'Content-Type: text/plain\r\n\r\nDeepest'
    for (let level = 30; level >= 0; level--)
      nested = `Content-Type: multipart/mixed; boundary="b${level}"\r\n\r\n--b${level}\r\n${nested}\r\n--b${level}--`
    for (let depth = 0; depth < 70; depth += 7) parse(nested, `1${'.12'.repeat(depth)}`)
  })
})

describe('seeded random input', () => {
  // Pieces of real-looking MIME, assembled at random and then damaged at random.
  const pieces = [
    'Content-Type: multipart/mixed; boundary="b"\r\n',
    'Content-Type: multipart/alternative; boundary=a\n',
    'Content-Type: multipart/related (c); boundary="r" (d)\r\n',
    'Content-Type: multipart/digest; boundary=d\r\n',
    'Content-Type: text/html; charset=utf-8\r\n',
    'Content-Type: application/pdf; name="a.pdf"\r\n',
    'Content-Type: image/png\r\n',
    'Content-Type: message/rfc822\r\n',
    'Content-Disposition: attachment; filename*=utf-8\'\'%C3%A2.pdf\r\n',
    'Content-Disposition: inline (x\r\n',
    'Content-Transfer-Encoding: base64\r\n',
    'Content-Transfer-Encoding: quoted-printable\r\n',
    'Content-ID: <i@x>\r\n',
    ' folded; boundary=z\r\n',
    '\r\n',
    '\n',
    '\r',
    '--b\r\n',
    '--b--\r\n',
    '--a\n',
    '--a--\n',
    '--r\r\n',
    '--d\r\n',
    '--z\r\n',
    '--b',
    'QUJDREVG\r\n',
    '=C3=A2=\r\n',
    '=\r\n',
    'text with -- dashes\r\n',
    '(((',
    ')))',
    '"',
    '\\',
    ';',
    'ÿþ\u0000'
  ]
  it('reads 400 random messages without throwing, within the time budget and every limit', () => {
    const next = random(20261025)
    const pick = <T,>(values: T[]) => values[Math.floor(next() * values.length)]!
    let total = 0
    for (let run = 0; run < 400; run++) {
      let source = ''
      const count = 1 + Math.floor(next() * 400)
      for (let at = 0; at < count; at++) source += pick(pieces)
      // Damage: repeat a stretch, cut it short or flip bytes.
      const bytes = Buffer.from(source, 'latin1')
      const kind = next()
      let damaged = bytes
      if (kind < 0.2) {
        const from = Math.floor(next() * bytes.length)
        const stretch = bytes.subarray(from, from + 1 + Math.floor(next() * 200))
        damaged = Buffer.concat([bytes, ...Array.from({ length: 1 + Math.floor(next() * 2000) }, () => stretch)])
      } else if (kind < 0.4) damaged = bytes.subarray(0, Math.floor(next() * bytes.length))
      else if (kind < 0.6) {
        damaged = Buffer.from(bytes)
        for (let flip = 0; flip < 1 + damaged.length / 50; flip++)
          damaged[Math.floor(next() * damaged.length)] = Math.floor(next() * 256)
      }
      total += parse(damaged, `${1 + Math.floor(next() * 9)}`, false).took
    }
    expect(total).toBeLessThan(FUZZ_BUDGET)
  })
})

describe('calendar invites', () => {
  const event = (inside: string) => `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\n${inside}\r\nEND:VEVENT\r\nEND:VCALENDAR`
  const cases: [string, string][] = [
    ['a megabyte line', event(`SUMMARY:${'x'.repeat(1000000)}`)],
    ['a line of parameter separators', event(`DTSTART;${'A=b;'.repeat(200000)}:20261030T100000`)],
    ['a parameter value of commas', event(`DTSTART;TZID=${','.repeat(900000)}:20261030T100000`)],
    ['a parameter value with an unclosed quote', event(`DTSTART;TZID="${'x'.repeat(900000)}:20261030T100000`)],
    ['a megabyte of folded lines', event(`SUMMARY:a\r\n${' b\r\n'.repeat(250000)}`)],
    ['20,000 nested BEGIN lines', `BEGIN:VCALENDAR\r\n${'BEGIN:VEVENT\r\n'.repeat(20000)}`],
    ['a long duration', event(`DTSTART:20261030T100000Z\r\nDURATION:P${'9'.repeat(900000)}W`)],
    ['a long date', event(`DTSTART:${'2'.repeat(900000)}`)],
    ['a long offset', `BEGIN:VCALENDAR\r\nBEGIN:VTIMEZONE\r\nTZID:z\r\nBEGIN:STANDARD\r\nDTSTART:19700101T000000\r\nTZOFFSETTO:+${'1'.repeat(900000)}\r\nEND:STANDARD\r\nEND:VTIMEZONE\r\n${event('DTSTART;TZID=z:20261030T100000')}`],
    ['a long rule and date list', `BEGIN:VCALENDAR\r\nBEGIN:VTIMEZONE\r\nTZID:z\r\nBEGIN:DAYLIGHT\r\nDTSTART:19700101T000000\r\nTZOFFSETTO:+0100\r\nRRULE:${'FREQ=YEARLY;'.repeat(40000)}\r\nRDATE:${'19700101T000000,'.repeat(40000)}\r\nEND:DAYLIGHT\r\nEND:VTIMEZONE\r\n${event('DTSTART;TZID=z:20261030T100000')}`],
    ['100 zones of 200 observances', `BEGIN:VCALENDAR\r\n${Array.from({ length: 100 }, (_, zone) => `BEGIN:VTIMEZONE\r\nTZID:z${zone}\r\n${'BEGIN:DAYLIGHT\r\nDTSTART:19700308T020000\r\nTZOFFSETTO:+0100\r\nRRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU\r\nEND:DAYLIGHT\r\n'.repeat(200)}END:VTIMEZONE\r\n`).join('')}${event('DTSTART;TZID=z99:20261030T100000\r\nDTEND;TZID=z0:20261030T110000')}`],
    ['a long zone name', event(`DTSTART;TZID=${'/a'.repeat(400000)}:20261030T100000`)]
  ]
  for (const [name, ics] of cases)
    it(`reads ${name} in bounded time without throwing`, () => {
      expect(timed(() => void parseInvite(ics, 'Europe/Istanbul'))).toBeLessThan(BOUND)
    })
})
