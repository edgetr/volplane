# Step 16 — Bring your own key: OpenAI, Anthropic and OpenRouter replace Sign in with ChatGPT

Follow [PROCESS](PROCESS.md); evidence kinds are defined there. Owner decision: [SCOPE_CHANGE 2026-10-17 — bring your own key, closed source](SCOPE_CHANGE.md).

## Required end state

AI in Volplane runs on the user's own API key for OpenAI, Anthropic or OpenRouter. Keys are stored only in a Keychain-encrypted record in the main process, every request goes straight from the Mac to the chosen provider, Sign in with ChatGPT and its plan-usage UI are gone, and every AI journey from Steps 11 and 12 (summaries, writing actions, suggested replies, cited Ask AI) completes with the same consent, cancellation and no-stale-output guarantees. OpenRouter's free router, pinned to zero prices, is the zero-cost path that proves the harness; direct OpenAI and Anthropic are proved when the owner funds them.

## Research and sources

- [OpenAI Responses API](https://platform.openai.com/docs/api-reference/responses) and [streaming events](https://platform.openai.com/docs/api-reference/responses-streaming) — the current adapter already speaks this API; `store: false` and `stream: true` stay.
- [OpenAI models endpoint](https://platform.openai.com/docs/api-reference/models/list) — model discovery per key.
- [Anthropic Messages API](https://docs.anthropic.com/en/api/messages) and [streaming](https://docs.anthropic.com/en/api/messages-streaming) — `system` carries the task instructions; completion is `message_stop` after a `message_delta` with `stop_reason: "end_turn"`; `max_tokens` is required.
- [Anthropic models endpoint](https://docs.anthropic.com/en/api/models-list) — model discovery per key.
- [OpenRouter chat completions](https://openrouter.ai/docs/api-reference/chat-completion) and [streaming](https://openrouter.ai/docs/api-reference/streaming) — OpenAI-compatible; completion is the chunk whose `finish_reason` is `stop`; `[DONE]` and EOF are not success.
- [OpenRouter provider routing](https://openrouter.ai/docs/features/provider-routing) — `provider.max_price`, `provider.data_collection`, `provider.require_parameters`; the free router is `openrouter/free`.
- [OpenRouter models](https://openrouter.ai/docs/api-reference/list-available-models) and [generation metadata](https://openrouter.ai/docs/api-reference/get-a-generation) — model discovery and the per-request cost used as zero-cost evidence.
- [Sign in with ChatGPT eligibility](https://developers.openai.com/cookbook/articles/sign-in-with-chatgpt) — plan usage is for open-source and local personal projects; paid apps need partner access, which is why it is removed.

Refresh these against the live docs when implementation starts; request shapes and model names change.

## Implementation and ownership

- **Key store.** Replace `ChatGptStore`/`ChatGptAuth` in `src/main/auth/chatgpt.ts` with a provider key record (`src/main/ai/keys.ts`) behind the existing `ProtectedRecord` pattern: one encrypted record (`ai-keys.encrypted`) holding the active provider and a key per provider, written atomically with `0600`, loaded in main only. The renderer receives `{ provider, configured: boolean, lastFour, verifiedAt }` and never a key. Validate a pasted key by calling the provider's models endpoint (OpenRouter: its key endpoint, then models) before saving; a rejected key is not stored.
- **Provider adapters.** Keep `src/main/ai/responses.ts` as the OpenAI adapter (Bearer key instead of an OAuth token; drop the plan-scope checks). Add `src/main/ai/anthropic.ts` and `src/main/ai/openrouter.ts` with the same `streamResponse` contract (instructions → `system`/system message, input → one user message, bounded SSE reader, terminal completion only, `length`/`max_tokens` → incomplete, `content_filter`/refusal → failed). `src/main/ai/service.ts` selects the adapter from the active provider; `src/main/ai/tasks.ts` and the request/scope/citation rules are unchanged.
- **Zero-cost pin for OpenRouter.** Every OpenRouter request carries `provider: { max_price: { prompt: 0, completion: 0, request: 0 }, require_parameters: true, data_collection: "deny" }`, the same pin FitLink uses in `convex/src/aiProvider.ts`, so a free-router request can never bill the key. `data_collection: "deny"` keeps mail off providers that retain or train on prompts; if that leaves no eligible free model, the request fails with a plain message rather than relaxing the pin. After a completed request, read `GET /api/v1/generation?id=` and record the cost in the trace; zero is the acceptance evidence.
- **Models.** Discover models per provider from its list endpoint on every verify and Reload, never from a bundled list, so a model is usable the day it appears (OpenAI ordered by version number, Anthropic and OpenRouter by creation time; always offer `openrouter/free`). The picker is a searchable dialog: a Featured group (the provider's newest releases; on OpenRouter the free router plus the newest model of each major lab) above the whole catalog, with the fetch time and a Reload action. The last choice persists per provider across restart.
- **Reasoning effort.** One Default/Low/Medium/High setting per provider, stored with its key and shown only when the selected model accepts it: OpenAI `reasoning.effort` (gpt-5 and later, o-series), Anthropic `output_config.effort`, OpenRouter `reasoning.effort` with `exclude: true` for models that list `reasoning` support. The free router never receives it, since it may land on a model without reasoning. Default sends nothing and leaves the provider's own behaviour.
- **Settings.** The ChatGPT connection section becomes “AI provider”: provider choice (OpenAI, Anthropic, OpenRouter), a password field to paste a key, verify, remove, and the existing separate mail-sharing consent. When OpenRouter's free router is selected, say in one sentence that free models are shared capacity and may be slower or unavailable, and that requests are pinned to providers that do not keep prompts. Remove the Continue with ChatGPT button, the plan welcome dialog, the “Using your ChatGPT plan” label and Manage usage. Show each provider's usage or billing page as a plain link.
- **Stream pacing and the free router.** No fixed cap on a whole answer: a 90 s deadline to the first token (OpenRouter's keepalive comments do not count as progress), a 60 s silence watchdog after it and a 10 min overall cap, each failing with a retry-class fault that names the provider (`no_response`, `stalled`). The free router picks a random free model per request, so when a free-router request fails before any text arrived with a retry-class fault, the service re-sends it, at most three attempts in total, showing a notice with the attempt number and tracing each retry; a named model, a 429/402, a refusal or the user's cancel is never retried, and nothing is retried once text is on screen.
- **Errors.** Map provider errors to the existing `AiError` recovery kinds: invalid key → `setup`, rate limit/quota/free-tier daily limit → `usage` (never a silent fallback to another provider or a paid model), overloaded → `retry`. Keys never appear in error messages, traces or logs; the provider trace keeps only provider, status, request id, model, cost and durations.
- **Remove.** The loopback callback stays for Google only. Delete the ChatGPT registration, refresh-intent and revocation code and their tests; keep the shared bounded-JSON and SSE helpers.
- **Copy.** Site and privacy policy change from “your own ChatGPT plan” to “your own OpenAI, Anthropic or OpenRouter API key” in the same change that ships the app behaviour, not before.

## Product Design and UI guidance

Settings follow R08 and [DESIGN.md](../design/DESIGN.md): one section, a provider segmented control, a masked key field with a verify action, the stored key shown as its last four characters, the free-router note only when it applies, and the consent toggle below. Keep the composer and reader AI affordances from Steps 11 and 12 as they are; only the connection state copy changes (“Add an API key in Settings to use AI”).

## Real acceptance matrix

| Criterion | Action and expected result | Required evidence kinds |
| --- | --- | --- |
| S16-C01 | Paste a real key for each provider; each is verified against the provider, stored Keychain-encrypted (`0600`), survives restart, and is removable. An invalid key is rejected and nothing is stored. The renderer bridge never exposes a key. | security, desktop |
| S16-C02 | Models load per provider from the real list endpoints with the newest release first and a Featured group; the picker's search narrows the live catalog and Reload refetches it; the chosen provider, model and reasoning effort persist per provider across restart; the effort parameter reaches each provider in its own shape and never the free router; a revoked key surfaces a `setup` error with recovery. | desktop, command |
| S16-C03 | On OpenRouter's free router with the owner's key: a real thread summary, a writing action with cancel and selective apply, suggested replies, and a cited Ask AI request reach terminal completion with the Steps 11–12 guarantees (no lost edits, no stale output, citations only from the retrieved set), and every generation's recorded cost is zero. | ai_completed, command |
| S16-C04 | Rate-limit, quota, free-tier daily limit, overloaded and network failures on each provider show honest recovery and never switch provider, relax the price pin or retry silently; a free-router request that never started is re-sent at most three times with a visible attempt notice and trace rows, never after text arrived and never for a rate limit; a slow stream that keeps sending finishes; cancelled and superseded requests apply nothing. Keys are absent from traces, logs and error text. | security, command |
| S16-C05 | Sign in with ChatGPT, the plan welcome, Manage usage and the loopback registration code are gone; Google connection and the shared loopback still work; packaged build loads. | command, packaged |
| S16-C06 | Native captures of the provider settings, key verify/remove, consent, model picker, free-router note and the AI-off state match DESIGN.md and the saved references. | visual |
| S16-C07 | The S16-C03 journeys also complete directly on OpenAI and on Anthropic with the owner's funded keys. Open until the owner authorizes credit; nothing substitutes for it. | ai_completed |

## Assigned personal feature closure

- **F062 — Bring your own key (OpenAI, Anthropic, OpenRouter):** All three providers complete real requests from the owner's own keys with the Steps 11–12 journeys; keys are main-process-only and Keychain-encrypted; OpenRouter requests are pinned to zero prices and no-retention providers; no Volplane server is involved.

## Blockers and cost

The harness is proved at zero cost on OpenRouter's free router with the owner's key (about 1000 free requests a day on the owner's account), entered in Settings once the build exists. Direct OpenAI and Anthropic checks (S16-C07) need prepaid credit; the owner authorizes the amount before they run. Test keys live only in the owner's Keychain record, never in the repository, fixtures, chat or evidence folders.
