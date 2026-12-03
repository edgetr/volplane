// The same bounded grammar is accepted for Gmail and cached search. Cached words
// use SQLite's Unicode tokenizer; Gmail may use different linguistic matching.
export type SearchTerm = {
  kind: 'text' | 'from' | 'to' | 'subject' | 'attachment' | 'label' | 'notLabel'
  value: string
}
export type SearchQuery = { groups: SearchTerm[][]; gmail: string }
export const SEARCH_SYNTAX =
  'Words, “quoted phrases”, AND, OR, from:, to:, subject:, has:attachment, is:unread, is:read, is:starred, is:important, in:inbox, in:sent. Gmail excludes Spam and Trash.'
const INVALID = 'Use words, quoted phrases, AND, OR and operators such as from: or is:unread.'
// is: and in:, each a Gmail system label a message carries, or for is:read lacks.
const STATES = new Map<string, { kind: 'label' | 'notLabel'; value: string }>([
  ['is:unread', { kind: 'label', value: 'UNREAD' }],
  ['is:read', { kind: 'notLabel', value: 'UNREAD' }],
  ['is:starred', { kind: 'label', value: 'STARRED' }],
  ['is:important', { kind: 'label', value: 'IMPORTANT' }],
  ['in:inbox', { kind: 'label', value: 'INBOX' }],
  ['in:sent', { kind: 'label', value: 'SENT' }]
])
// A term's words: letters or numbers, with nothing FTS5 or Gmail would read as syntax.
function words(value: string, quoted: boolean) {
  if (!value || /[:(){}*\\"]/.test(value) || (!quoted && /^(AND|OR)$/i.test(value)))
    throw new Error(INVALID)
  if (!/[\p{L}\p{N}]/u.test(value)) throw new Error('Search terms must contain letters or numbers.')
  return value
}
export function parseSearch(input: string): SearchQuery {
  const query = input.trim()
  if (!query || query.length > 500) throw new Error('Enter a search of up to 500 characters.')
  const tokens = query.match(/(?:(?:from|to|subject):)?"[^"]+"|[^\s]+/gi) ?? []
  if (tokens.length > 40 || tokens.join(' ').replace(/\s/g, '') !== query.replace(/\s/g, ''))
    throw new Error(INVALID)
  const groups: SearchTerm[][] = [[]]
  let needsTerm = true
  const output: string[] = []
  for (const token of tokens) {
    if (token === 'AND' || token === 'OR') {
      if (needsTerm) throw new Error('Put a search term before and after AND or OR.')
      if (token === 'OR') groups.push([])
      output.push(token)
      needsTerm = true
      continue
    }
    // Operators are written in lower case for Gmail, however they were typed.
    const lower = token.toLowerCase()
    const operator = /^(from|to|subject):/.exec(lower)?.[1] as 'from' | 'to' | 'subject' | undefined
    const state = STATES.get(lower)
    let term: SearchTerm
    let written = token
    if (lower === 'has:attachment') {
      term = { kind: 'attachment', value: '' }
      written = lower
    } else if (state) {
      term = { ...state }
      written = lower
    } else if (/^(is|in):/.test(lower)) {
      throw new Error('Use is:unread, is:read, is:starred, is:important, in:inbox or in:sent.')
    } else if (operator) {
      const rest = token.slice(operator.length + 1)
      const quoted = rest.length > 1 && rest.startsWith('"') && rest.endsWith('"')
      const value = quoted ? rest.slice(1, -1) : rest
      if (operator === 'subject') words(value, quoted)
      else if (!value || /[():{}*\\"]/.test(value))
        throw new Error(`Use ${operator}:address or ${operator}:"name".`)
      term = { kind: operator, value }
      written = `${operator}:${rest}`
    } else {
      const quoted = token.startsWith('"') && token.endsWith('"')
      term = { kind: 'text', value: words(quoted ? token.slice(1, -1) : token, quoted) }
    }
    groups.at(-1)!.push(term)
    output.push(written)
    needsTerm = false
  }
  if (needsTerm) throw new Error('Add a search term after AND or OR.')
  return { groups, gmail: output.join(' ') }
}
// Folded for matching as the cache's tokenizer folds: case and diacritics dropped.
export const foldWord = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
const wordsOf = (value: string) => (value.match(/[\p{L}\p{N}]+/gu) ?? []).map(foldWord)
// The words a search asked for, for marking them in its results: plain words and phrases (marked
// in the sender, subject and preview), subject: words (the subject) and from: values (the sender).
export type SearchWords = { any: ReadonlySet<string>; subject: ReadonlySet<string>; from: ReadonlySet<string> }
export function searchWords(query: string): SearchWords | null {
  let parsed: SearchQuery
  try {
    parsed = parseSearch(query)
  } catch {
    return null
  }
  const any = new Set<string>(),
    subject = new Set<string>(),
    from = new Set<string>()
  for (const term of parsed.groups.flat()) {
    const into = term.kind === 'text' ? any : term.kind === 'subject' ? subject : term.kind === 'from' ? from : null
    if (into) for (const word of wordsOf(term.value)) into.add(word)
  }
  return any.size || subject.size || from.size ? { any, subject, from } : null
}
// A text cut into runs, each marked or not: a word is marked when a search asked for it.
export function markedRuns(text: string, ...sets: (ReadonlySet<string> | undefined)[]): { text: string; marked: boolean }[] {
  const runs: { text: string; marked: boolean }[] = []
  let at = 0
  const push = (value: string, marked: boolean) => {
    if (!value) return
    const last = runs.at(-1)
    if (last && last.marked === marked) last.text += value
    else runs.push({ text: value, marked })
  }
  for (const match of text.matchAll(/[\p{L}\p{N}]+/gu)) {
    const word = foldWord(match[0])
    if (!sets.some((set) => set?.has(word))) continue
    push(text.slice(at, match.index), false)
    push(match[0], true)
    at = match.index + match[0].length
  }
  push(text.slice(at), false)
  return runs
}
// A whole address in from: or to:, which matches only that mailbox; any other value matches
// names and addresses that contain it.
export const wholeAddress = (value: string) => /^[^\s@<>]+@[^\s@<>]+$/.test(value)
// The mailbox addresses in a received From, To or Cc header, lower-cased. Quoted names and
// comments are dropped first, so an address or separator inside one counts for nothing; then each
// entry of the list, a group's members included, gives its address in angle brackets, else
// itself when it is a bare address. Text after an unclosed quote or comment gives none.
export function headerAddresses(header: string): string[] {
  let text = '',
    depth = 0,
    quoted = false
  for (let i = 0; i < header.length; i++) {
    const c = header[i]!
    if (c === '\\' && (quoted || depth)) i++
    else if (quoted) quoted = c !== '"'
    else if (depth) depth += c === '(' ? 1 : c === ')' ? -1 : 0
    else if (c === '"') quoted = true
    else if (c === '(') depth = 1
    else text += c
    // A comment or quote stands apart from what is around it.
    if ((quoted || depth) && !text.endsWith(' ')) text += ' '
  }
  return text.split(/[,;]/).flatMap((entry) => {
    // A group's name before its colon, as in "Team: a@example.com, b@example.com;".
    const member = entry.replace(/^[^<>@]*:/, '')
    const address = (/<([^<>]*)>/.exec(member)?.[1] ?? member).trim().toLowerCase()
    return wholeAddress(address) ? [address] : []
  })
}
