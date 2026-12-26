// The text tokenizer is local. Provider templates, attachment rendering and other
// tokenizers vary, so leave room for them and replace estimates with reported usage.
import { createRequire } from 'node:module'
import { GptEncoding } from 'gpt-tokenizer/GptEncoding'
import type { AiModel, AiProvider } from '../../shared/ai'
import type { AiFile, AiTurn, ToolSpec } from './sse'

// The tokenizer's 200,000 ranks are read, and its lookup tables built, only when a request needs
// token counts: a start without AI never pays for them. The app's build keeps them in a file of
// their own beside main (electron.vite.config.ts); tests read the package's.
declare const __VOLPLANE_TOKEN_RANKS__: string | undefined
const RANKS = typeof __VOLPLANE_TOKEN_RANKS__ === 'string' ? __VOLPLANE_TOKEN_RANKS__ : 'gpt-tokenizer/bpeRanks/o200k_base'
type Ranks = ReturnType<Parameters<typeof GptEncoding.getEncodingApi>[1]>
let encoding: GptEncoding | undefined
const tokenizer = () =>
  (encoding ??= GptEncoding.getEncodingApi('o200k_base', () => (createRequire(import.meta.url)(RANKS) as { default: Ranks }).default))
const literal = { disallowedSpecial: new Set<string>() }
export const tokens = (text: string) => tokenizer().countTokens(text, literal)
export function clipped(text: string, limit: number) {
  if (limit <= 0) return ''
  const { encode, decode } = tokenizer()
  const ids = encode(text, literal)
  return ids.length <= limit ? text : decode(ids.slice(0, limit)).replace(/\uFFFD$/, '') + '…'
}

export function budget(provider: AiProvider, model?: AiModel) {
  const window = model?.context ?? (provider === 'anthropic' ? 200000 : 128000)
  // Normally reserve 15% for output, provider overhead and reasoning. Start
  // compaction earlier so tool calls have space even in a small window.
  // A very large advertised window shouldn't turn each follow-up into a
  // million-token request. Keep the actual window for the meter and input check.
  const working = Math.min(window, 256000)
  return {
    window, input: Math.floor(window * .85), compact: Math.floor(working * .75),
    // A provider count or a large assistant turn can use part of the reserve.
    // A final answer with tools disabled still needs room for output.
    finalInput: window - Math.min(8192, Math.ceil(window * .1)),
    batch: Math.floor(working * .6), mail: Math.floor(working * .18), tool: Math.floor(working * .15)
  }
}

export const fileTokens = (files: AiFile[] = []) =>
  files.reduce((size, file) => size + (file.mimeType === 'application/pdf'
    ? Math.max(2048, Math.ceil(file.data.length / 64)) : 2048), 0)

export function promptTokens(system: string, turns: AiTurn[], tools?: ToolSpec[]) {
  const size = tokens(system) + (tools ? tokens(JSON.stringify(tools)) : 0) + 16
  return size + turnTokens(turns)
}

export function turnTokens(turns: AiTurn[]) {
  let size = 0
  for (const turn of turns) {
    size += 8
    if (turn.role === 'assistant') {
      size += tokens(turn.content) + (turn.calls ? tokens(JSON.stringify(turn.calls)) : 0)
      // Native blocks replay text and tool calls already counted above.
      // Signatures and encrypted reasoning are transport data, not model text.
      if (Array.isArray(turn.native)) {
        for (const block of turn.native) {
          if (block?.type === 'thinking' && typeof block.thinking === 'string') size += tokens(block.thinking)
          if (block?.type === 'reasoning.text' && typeof block.text === 'string') size += tokens(block.text)
        }
      }
      continue
    }
    for (const part of turn.role === 'user' ? [turn] : turn.results) {
      size += tokens(part.content) + 8 + fileTokens(part.files)
    }
  }
  return size
}
