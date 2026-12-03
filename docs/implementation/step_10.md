# Step 10 — ChatGPT authorization, model discovery and one completed request

> Superseded on 2026-10-17: Sign in with ChatGPT is being replaced by user-supplied OpenAI and Anthropic keys in [Step 16](step_16.md). This step stays as the record of the current build; its open inference rows are closed by Step 16, not here.

Follow [PROCESS](PROCESS.md); evidence kinds are defined there.

## Required end state

Official account-specific ChatGPT plan use is protected, observable and independent of Google authorization.

## Research and sources

- [Supported local flow](https://developers.openai.com/siwc/quickstart)
- [Registration](https://developers.openai.com/siwc/token-sharing-open-source/sign-in)
- [Discovery/completion](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference)
- [Plan-use UI](https://developers.openai.com/siwc/ui-ux-guidelines)

## Implementation and ownership

- Verify the official SDK/protocol package/license and storage hooks. Use dynamic registration/issued client ID, state/nonce/PKCE and protected credential persistence.
- Validate identity and explicit plan-use scope; discover the selected account models and their documented visibility/slug fields.
- Use supported Responses input with store:false/stream:true; preserve drafts during cancellation/limits and serialize refresh separately from Google.
- Use only the owner's existing eligible ChatGPT plan allowance. Confirm account eligibility, grant and available models; limits stop or defer requests. No API key billing, purchased credits, new subscription, hosted AI service or silent provider fallback.

## Product Design and UI guidance

R08 settings structure and R12 writing preferences are visual references only. Use official SIWC sign-in/usage UI guidance, not a copied generic API key screen.

## Real acceptance matrix

| Criterion | Action and expected result | Required evidence kinds |
| --- | --- | --- |
| S10-C01 | Actual Volplane sign-in returns validated identity and plan-use scope; restart restores the correct registration and disconnect revokes/clears honestly. | security, ai_completed |
| S10-C02 | Account-specific model discovery drives the selector; one real request on selected model reaches response.completed, not just deltas. | ai_completed, desktop |
| S10-C03 | Cancel/change model/profile mid-stream and exercise network/limit error handling without stale output application or silent paid API fallback. | ai_completed, command |
| S10-C04 | Provider tokens never reach renderer/logs/Git; credentials and registrations remain separate from mailbox identities. | security, command |
| S10-C05 | Connection/model/plan-use/cancel/Manage usage and errors are reviewed in actual native screenshots. | visual, desktop |

## Assigned personal feature closure

This cross-cutting gate has no separate feature assignment; every criterion is still mandatory.

## Review

Reviewer focus: **Reject copied Codex credentials, identity-only consent, hardcoded model catalog or a nonterminal stream labeled complete.**

External gate: An eligible existing ChatGPT account and the official local-app plan-usage grant are required. If unavailable, record the exact blocker; do not purchase a plan/credits or fall back to billed APIs.
