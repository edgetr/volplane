// Synthetic (supplemental): HTML built to cost a browser's parser far more than its size. Each
// hostile body here kept Chromium's DOMParser busy from seconds to more than a minute.
import { expect, it } from 'vitest'
import { heavyForBrowser, parseable } from '../src/shared/html-cost'

const timed = (html: string) => {
  const start = performance.now()
  const heavy = heavyForBrowser(html)
  expect(performance.now() - start).toBeLessThan(3000)
  return heavy
}
const distinct = (count: number) => Array.from({ length: count }, (_value, at) => `<b a=${at}>`).join('')

it('mail nested thousands deep is heavy, however it is written', () => {
  expect(timed('<div>'.repeat(200_000))).toBe(true)
  expect(timed('<b>'.repeat(100_000))).toBe(true)
  expect(timed('<table><tr><td>'.repeat(30_000))).toBe(true)
  // Close tags the parser ignores (a <marquee> hides the <div> from them) don't end the nesting.
  expect(timed('<div><marquee></div>'.repeat(20_000))).toBe(true)
  expect(timed('<div><!--</div>-->'.repeat(20_000))).toBe(true)
})

it('unclosed formatting elements the parser would open again in every block are heavy', () => {
  // 80 KB that Chromium turns into nine million elements.
  expect(timed(`<div>${distinct(3000)}</div>${'<div>x</div>'.repeat(3000)}`)).toBe(true)
  // Fewer of both, in a few kilobytes: 2 s a parse in Chromium, and under any count of tags or
  // elements alone.
  expect(timed(`<p>${distinct(300)}${'<p>x'.repeat(298)}`)).toBe(true)
  expect(timed(`<p>${distinct(255)}${'<p>x'.repeat(780)}`)).toBe(true)
  // End tags that match nothing each walk what is open, formatting elements too.
  expect(timed(`${distinct(250)}${'</i>'.repeat(200_000)}`)).toBe(true)
  expect(timed(`${'<span>'.repeat(990)}${'</h1>'.repeat(1_000_000)}`)).toBe(true)
  // And each one opened again is written out again with its attributes: 4 MB three thousand times.
  expect(timed(`<p><b title="${'a'.repeat(4_000_000)}">${'<p>x'.repeat(3000)}`)).toBe(true)
  expect(timed(`<p>${`<b title="${'a'.repeat(50_000)}">`.repeat(20)}${'<p>x'.repeat(2000)}`)).toBe(true)
  expect(timed(`<p><b title="${'a'.repeat(2_000_000)}">${'<p>x'.repeat(150)}`)).toBe(true)
})

it('the count itself costs no more than the mail’s length', () => {
  // Each of these kept parse5 busy for seconds where Chromium reads on: its own check of an
  // attribute against every earlier one, and its tree's search for where to put a node.
  const attributes = Array.from({ length: 80_000 }, (_value, at) => `a${at}`).join(' ')
  expect(timed(`${'<p>'.repeat(600)}<a ${attributes}>`)).toBe(true)
  expect(timed(`${'<span>'.repeat(20)}<table>${'<b></b>x'.repeat(100_000)}`)).toBe(false)
  expect(timed(`<b><div>${'<i></i>'.repeat(150_000)}</b>`)).toBe(false)
  expect(timed(`<b><div>${'<br>'.repeat(190_000)}</b>`)).toBe(false)
})

it('what costs Chromium the number of things already there is counted too', () => {
  const each = (count: number, make: (at: number) => string) => Array.from({ length: count }, (_value, at) => make(at)).join('')
  // Text that goes on being added to one text node after tags that make nothing.
  expect(timed('ş</a>'.repeat(1_000_000))).toBe(true)
  expect(timed(`<table>${'x</a>'.repeat(1_000_000)}`)).toBe(true)
  // Elements the document keeps track of: its sheets, its base address and title, a form's
  // controls, a group of radio buttons.
  for (const tag of ['<style></style>', '<link rel=stylesheet href=x>', '<base>', '<details name=a open>', '<input type=radio name=a checked>', '<form><input name=a></form>', '<video controls>'])
    expect(timed(tag.repeat(30_000)), tag).toBe(true)
  expect(timed(`${'<p>'.repeat(189_000)}${'<title></title>'.repeat(1000)}`)).toBe(true)
  // Each <input list> looks through its <datalist> again.
  expect(parseable(`${'<input list=a>'.repeat(400)}<datalist id=a>${'<option>'.repeat(2000)}`)).toContain('<vp-datalist id=a>')
  // Children of a dir=auto element are read again for each one added.
  expect(timed(`<div dir=auto>${'<p dir=auto>1'.repeat(30_000)}`)).toBe(true)
  // Every new attribute of a repeated <body> goes on the first; formatting elements are compared
  // attribute by attribute; and each attribute is one more thing to write and sanitize.
  expect(timed(each(100_000, (at) => `<body b${at}>`))).toBe(true)
  const many = each(126, (at) => `a${at}=1 `)
  expect(timed(each(1700, (at) => `<b ${many}z=${at}>`))).toBe(true)
  expect(timed(`<p><b ${each(127, (at) => `a${at} `)}>${'<p>x'.repeat(99_000)}`)).toBe(true)
  expect(timed('x<!>'.repeat(1_250_000))).toBe(true)
  // Ordinary mail has each of these a few times, or once a line.
  expect(timed(`<html><head><title>News</title><style>p{margin:0}</style><style>a{color:red}</style></head><body class="a" bgcolor="#fff">${'<div dir="auto">A line of the message</div>'.repeat(2000)}<!-- end --></body></html>`)).toBe(false)
  // Tables in tables: a cell ends the formatting elements a walk passes, as it does in Chromium.
  expect(timed(`${'<table><tr><td>'.repeat(12)}${'<table><tr><td><b><font color="#333">a</font></b></td></tr></table><table><tr><td>b</td></tr></table>'.repeat(10_000)}`)).toBe(false)
})

it('what Chromium reads by rules of its own is renamed, so both read the mail alike', () => {
  const pad = '<p>x</p>'.repeat(200)
  expect(parseable('<svg><select></select></svg>')).toBe('<svg><select></select></svg>')
  expect(parseable(`${pad}<SVG a="1"><Math></math></svg><select><template></template><frameset><selectedcontent/>`)).toBe(
    `${pad}<vp-SVG a="1"><vp-Math></vp-math></vp-svg><vp-select><vp-template></vp-template><vp-frameset><vp-selectedcontent/>`
  )
  // Each hid a deep body from the count while Chromium built it.
  const deep = '<div>'.repeat(50_000)
  for (const hidden of [
    `<frameset>${'('.repeat(1000)}${deep}`,
    `<bgsound><col><frameset>${deep}`,
    `<template><bgsound><col>${deep}`,
    `<select>${deep}`,
    `<foreignObject><svg><g></foreignObject>${deep}`
  ])
    expect(timed(hidden), hidden.slice(0, 50)).toBe(true)
  // Renamed, a CDATA section inside them is the comment it is everywhere else in HTML, to
  // Chromium as to the count: what follows is in an attribute, and neither builds it.
  for (const same of [`<svg><desc><![CDATA[><x t="]]>${deep}`, `<math><mi><![CDATA[><x t="]]>${deep}`]) expect(timed(pad + same)).toBe(false)
})

it('mail of any size that a parser reads in step with its length is not', () => {
  expect(heavyForBrowser('')).toBe(false)
  expect(heavyForBrowser('<p>Hello</p>')).toBe(false)
  const row = '<tr><td style="padding:4px"><b>Item</b> <i>note</i><br><a href="https://example.com/x">link</a><td>2<td>₺10</tr>'
  expect(timed(`<html><body><table>${row.repeat(15_000)}</table></body></html>`)).toBe(false)
  // A long reply chain, each level a quote in a wrapper, and sloppy markup left open.
  expect(timed('<div class="gmail_quote"><blockquote><div dir="ltr">'.repeat(80) + '<p>text<p>more<li>one<li>two<b><i>x</b></i>'.repeat(500))).toBe(false)
  expect(timed('<p>x</p>'.repeat(150_000))).toBe(false)
  // What old tools write and never close.
  expect(timed('<font face="Arial" size="2">line<br>'.repeat(3000))).toBe(false)
  expect(timed('<p><font color="#333333"><b>Heading</b></font><p>text'.repeat(3000))).toBe(false)
})
