// The text tokenizer is local. Provider templates, attachment rendering and other
// tokenizers vary, so leave room for them and replace estimates with reported usage.
import { countTokens, decode, encode } from 'gpt-tokenizer/encoding/o200k_base'
import type { AiModel, AiProvider } from '../../shared/ai'
import type { AiTurn, ToolSpec } from './sse'

const literal = { disallowedSpecial: new Set<string>() }
export const tokens = (text: string) => countTokens(text, literal)
export function clipped(text: string, limit: number) {
  if (limit <= 0) return ''
  const ids = encode(text, literal)
  return ids.length <= limit ? text : decode(ids.slice(0, limit)).replace(/\uFFFD$/, '') + '…'
}

export function budget(provider: AiProvider, model?: AiModel) {
  const window = model?.context ?? (provider === 'anthropic' ? 200000 : 128000)
  // Leave at least 15% for output, provider overhead and reasoning. Start
  // compaction earlier so tool calls have space even in a small window.
  return { window, input: Math.floor(window * .85), compact: Math.floor(window * .75),
    mail: Math.floor(window * .18), tool: Math.floor(window * .15) }
}

export function promptTokens(system: string, turns: AiTurn[], tools?: ToolSpec[]) {
  let size = tokens(system) + (tools ? tokens(JSON.stringify(tools)) : 0) + 16
  for (const turn of turns) {
    size += 8
    if (turn.role === 'assistant') {
      size += tokens(turn.content) + (turn.calls ? tokens(JSON.stringify(turn.calls)) : 0)
      if (turn.native) size += tokens(JSON.stringify(turn.native))
      continue
    }
    for (const part of turn.role === 'user' ? [turn] : turn.results) {
      size += tokens(part.content) + 8
      for (const file of part.files ?? [])
        size += file.mimeType === 'application/pdf' ? Math.max(2048, Math.ceil(file.data.length / 64)) : 2048
    }
  }
  return size
}
