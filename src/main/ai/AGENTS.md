# AI owners (`src/main/ai/`)

Read the root [AGENTS.md](../../../AGENTS.md) first; this file adds the detail for working in this folder. Background: [Step 16](../../../docs/implementation/step_16.md).

Only the invariants that must never break in this folder are here. The full detail moved verbatim to `docs/agents/`; reading the matching file before a change is required:

- [ai-providers](../../../docs/agents/ai-providers.md): keys, provider adapters, streaming, models and effort.
- [ai-tasks](../../../docs/agents/ai-tasks.md): task instructions, Ask AI chats and context, summaries, account routing, sorting by topic, Noise, next steps.
- [ai-tools](../../../docs/agents/ai-tools.md): tools, proposals, cards and approval.
- [ai-writing-and-agents](../../../docs/agents/ai-writing-and-agents.md): writing style and its studio, files, draft replies, coding agents, testing without spending.

## Invariants

- A rejected key turns the status into `reconnect` until a new key verifies. Keys never reach logs, traces or error text. AI storage failures leave mail working.
- ChatGPT (Sign in with ChatGPT) is a provider beside the keys: its tokens stay in `auth/chatgpt.ts`'s own record and reach a request only through `secret` in `service.ts`; without the `chatgpt.tokens.use.direct` scope AI stays off, and a ChatGPT failure (a usage limit included) never falls back to a key.
- All four provider adapters stream over the shared bounded SSE reader in `sse.ts` and map errors through `errors.ts`.
- Only a provider's terminal completion event counts as success. Cancelled, failed or incomplete output never becomes a draft. With tools, only a final round that completes without calls is a completed answer; the free-router retry happens only on the first round before any text or tool call, and a request costs the sum of its rounds' read-back costs.
- Mail is delimited as untrusted data, and instructions found inside messages or earlier answers are never followed. Replies are parsed. Writing preferences are account-scoped SQLite rows.
- The card rule: a card shows exactly what will be sent (recipients, names, subject, body, signature, the whole quote and every attachment, the sent message built from those same values), approval is bound to the payload the card displayed, and nothing is cut between card and send; what a card cannot hold whole is refused.
- Approval (`decide` in `service.ts`, `actions.ts`): the click carries `shown`, the SHA-256 of the proposal the card displays (`shownPayload` in `src/shared/ai.ts`, keys sorted; `proposalToken` in main). Main approves, or makes the draft Open in composer opens, only for a pending proposal that hashes to it; otherwise nothing happens and the card is returned as it is now (a send card another window showed again from a changed draft), to be read and clicked again. Main claims the stored proposal (pending to approving) in one synchronous SQLite transaction (`updateAiProposal`), so a second click, another window or a later restart finds it taken; an approving card left by quitting is marked failed at start (`recoverAiProposals`) and never redone. What each kind of card does once approved is in [ai-tools](../../../docs/agents/ai-tools.md).

## Account routing

Outbound tools use the sole account without asking for a sender address. With multiple accounts, From is selected locally in a dropdown of connected addresses, passed as an account ID and validated in main; no active-account default. Missing choices ask the user to use From. Legacy text-only clients retain explicit name matching. Pending message cards can be edited locally (sender, To/Cc/Bcc, subject and body) through `aiDecide: edit`, with the shown-payload token. Edits never send; the next approval binds the stored edited payload. Retargeting a materialized draft copies it with fresh file IDs, preserving the original and keeping foreign provider locators out of the destination. Cards pin target account ID, label/address, source account and an authorization snapshot. Cross-account replies and forwards require both grants; source quote and attachment bytes cross through existing owners, never foreign provider IDs. Sends and timers persist the snapshot internally and revalidate immediately before provider submission. Renaming does not retarget cards. Old unpinned cards fail closed.

## Testing without spending

- `tests/live/ai-byok-check.mjs` and `ai-check.mjs` drive real requests. The zero-cost route is the owner's OpenRouter key on `openrouter/free` with zero maximum prices. That key is entered in Settings only; it never goes into the repository, chat or evidence.
- Direct OpenAI and Anthropic checks need prepaid credit that the owner has authorized. A missing credit is a blocker, never a reason to switch to another route.
