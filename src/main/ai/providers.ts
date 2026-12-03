import { anthropicOutput, effortOf, type AiModel, type AiProvider, type AiReasoning } from '../../shared/ai'
import type { AiFetch } from './errors'
import type { StreamOutput, ToolRequest } from './sse'
import { PROVIDER_NAMES } from './errors'
import { chatGptModels, openAiModels, streamResponse, type AiTurn, type StreamOutcome } from './responses'
import { anthropicModels, streamAnthropic } from './anthropic'
import { isFreeModel, openRouterCost, openRouterModels, streamOpenRouter } from './openrouter'

export type Adapter = {
  id: AiProvider
  name: string
  usageUrl: string
  // What a pasted key looks like; ChatGPT takes no key (Sign in with ChatGPT), so nothing matches.
  keyShape: RegExp
  // Lists models with the key (ChatGPT: the signed-in account's access token, which `service.ts`
  // reads from `auth/chatgpt.ts` for each request); a rejected key throws a setup error, so this is
  // also verification.
  models: (key: string, request: AiFetch, signal: AbortSignal) => Promise<AiModel[]>
  stream: (
    key: string,
    model: string,
    models: AiModel[],
    reasoning: AiReasoning,
    instructions: string,
    input: AiTurn[],
    signal: AbortSignal,
    output: StreamOutput,
    request: AiFetch,
    // Function tools offered with this round; none for summaries, replies and writing.
    tools?: ToolRequest
  ) => Promise<StreamOutcome>
  // Reads the finished generation's cost; it may take a while, so the service runs it detached.
  cost?: (key: string, responseId: string, request: AiFetch, signal?: AbortSignal) => Promise<number | null>
}
// An effort level is sent only when the model's own list offers it, so a request for a model
// without reasoning, or one that dropped the level, is the plain request.
const levelFor = (models: AiModel[], model: string, reasoning: AiReasoning) =>
  effortOf(reasoning, models.find((candidate) => candidate.slug === model))
export const adapters: Record<AiProvider, Adapter> = {
  openai: {
    id: 'openai',
    name: PROVIDER_NAMES.openai,
    usageUrl: 'https://platform.openai.com/usage',
    keyShape: /^sk-[A-Za-z0-9_-]{20,}$/,
    models: openAiModels,
    stream: (key, model, models, reasoning, instructions, input, signal, output, request, tools) =>
      streamResponse(key, model, levelFor(models, model, reasoning), instructions, input, signal, output, request, tools)
  },
  anthropic: {
    id: 'anthropic',
    name: PROVIDER_NAMES.anthropic,
    usageUrl: 'https://console.anthropic.com/settings/usage',
    keyShape: /^sk-ant-[A-Za-z0-9_-]{20,}$/,
    models: anthropicModels,
    stream: (key, model, models, reasoning, instructions, input, signal, output, request, tools) =>
      streamAnthropic(
        key,
        model,
        levelFor(models, model, reasoning),
        instructions,
        input,
        signal,
        output,
        request,
        tools,
        anthropicOutput(model, models.find((candidate) => candidate.slug === model)?.output)
      )
  },
  openrouter: {
    id: 'openrouter',
    name: PROVIDER_NAMES.openrouter,
    usageUrl: 'https://openrouter.ai/activity',
    keyShape: /^sk-or-[A-Za-z0-9_-]{20,}$/,
    models: openRouterModels,
    stream: (key, model, models, reasoning, instructions, input, signal, output, request, tools) =>
      streamOpenRouter(
        key,
        model,
        isFreeModel(model, models),
        levelFor(models, model, reasoning),
        instructions,
        input,
        signal,
        output,
        request,
        tools,
        !!models.find((candidate) => candidate.slug === model)?.files?.includes('pdf')
      ),
    cost: openRouterCost
  },
  chatgpt: {
    id: 'chatgpt',
    name: PROVIDER_NAMES.chatgpt,
    usageUrl: 'https://chatgpt.com/settings/usage',
    keyShape: /(?!)/,
    models: chatGptModels,
    stream: (token, model, models, reasoning, instructions, input, signal, output, request, tools) =>
      streamResponse(token, model, levelFor(models, model, reasoning), instructions, input, signal, output, request, tools, 'chatgpt')
  }
}
