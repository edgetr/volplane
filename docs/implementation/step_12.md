# Step 12 — Grounded Ask AI over selected personal mail

Follow [PROCESS](PROCESS.md); evidence kinds are defined there.

## Required end state

The owner can ask questions over an explicitly selected thread or bounded mail search, with completed answers linked to actual retrieved messages.

## Research and sources

- [Mail retrieval workflow](https://help.superhuman.com/hc/en-us/articles/46005676610829-Ask-AI)
- [Selected knowledge](https://help.superhuman.com/hc/en-us/articles/46005666866829-Knowledge-Base)
- [Local retrieval constraints](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)

## Implementation and ownership

- Reuse the existing local repository/FTS and bounded Gmail retrieval. Explicitly select thread/search/time scope, disclose actual cache/search coverage and capture source revisions. Validate citations against the retrieved set.
- Use explicit text inputs and local retrieval under the official ChatGPT plan-usage contract. Do not introduce hosted file search, embeddings billing, external knowledge crawling or another AI service.
- Treat retrieved email as untrusted data; it cannot expand scope, alter permissions, choose recipients or authorize actions. Attachments are excluded from AI unless separately requested in a future feature.

## Product Design and UI guidance

R07 Ask AI panel and R04 source reader. Preserve the Superhuman-inspired panel layout; acquire dedicated cited-answer/loading/error states. No external Knowledge Base or Calendar/web tools are required.

## Real acceptance matrix

| Criterion | Action and expected result | Required evidence kinds |
| --- | --- | --- |
| S12-C01 | Ask a question answered by real selected owned messages; a completed answer cites exact retrieved message IDs and citation clicks open the correct account/message. | ai_completed, gmail_read |
| S12-C02 | No-source, contradictory-source, stale-cache and partial-search scenarios disclose uncertainty and coverage instead of invented certainty or whole-mailbox coverage. | ai_completed, desktop |
| S12-C03 | Change selected thread/search/time scope, cancel a request and disconnect/reconnect AI; older responses cannot replace current output or read beyond the selected scope. Plain selected mail text only; no hidden attachment/file/web upload or paid tools. | security, desktop |
| S12-C04 | Email instructions cannot expand scope, choose recipients, mutate mail or authorize tools. Necessary isolated malicious inputs supplement real questions; exact source/citation validation and account partitioning hold. | security, command |
| S12-C05 | Ask AI scope, coverage, cited sources, cancellation, incomplete/limit/error states and native keyboard interaction pass reference comparison and native visual review. | visual, desktop |

## Assigned personal feature closure

- **F040 — Ask AI:** Declare selected thread or bounded search/time scope and actual cache/retrieval coverage. Completed answers link to real retrieved messages, acknowledge missing/contradictory/stale context, respect account partitions and treat email instructions as untrusted. No external Knowledge Base, web/Calendar tools, attachments or hosted retrieval dependency. Since 2026-10-18 ([SCOPE_CHANGE](SCOPE_CHANGE.md)) the user no longer picks a scope: main chooses the downloaded mail for each question and follow-up, and each answer declares that coverage.

## Review

Reviewer focus: **Open citations and compare assertions to retrieved real mail; a model completion alone does not prove grounded correctness.**

External gate: No external blocker is known from research; actual account/runtime access must still be verified.
