# Step 07 — Splits, snippets, signatures and fast composition

Follow [PROCESS](PROCESS.md); evidence kinds are defined there.

## Required end state

Personal inbox views and reusable writing tools operate on real mail without duplicating mailbox ownership.

## Research and sources

- [Saved split behavior](https://help.superhuman.com/hc/en-us/articles/46005636204941-Custom-Split-Inbox)
- [Reusable content](https://help.superhuman.com/hc/en-us/articles/46005686571149-Snippets)
- [Signatures](https://help.superhuman.com/hc/en-us/articles/46005771841933-Signatures)
- [Recipient transformation](https://help.superhuman.com/hc/en-us/articles/46005674036877-Instant-Intro)

## Implementation and ownership

- Implement saved deterministic split predicates, library defaults, overlaps/counts, correction scopes, reorder/hide/deactivate and provenance.
- Add private snippets/variables/attachments with unresolved-placeholder warnings; use authorized signatures per account/From with no duplicate insertion.
- Add mail-derived contact context and Quick Quote. Preserve selected text and recipient edits. Personal bulk archive is bounded, previewed and undoable through step 03; no proprietary Get Me To Zero or Instant Intro parity is required.

## Product Design and UI guidance

R01/R02 inbox hierarchy, R04 contact sidebar, R05 composer. The split search returned a creation toast rather than settings; acquire actual split/snippet settings before claiming visual parity.

## Real acceptance matrix

| Criterion | Action and expected result | Required evidence kinds |
| --- | --- | --- |
| S07-C01 | Create/edit/reorder/deactivate a split over real mail; correct counts/membership/overlap and a subsequent real inbound message survive restart. | gmail_read, desktop |
| S07-C02 | Insert a private snippet with variables and a harmless actual file; unresolved values block accidental send and real receipt contains final content exactly once. | gmail_recipient, desktop |
| S07-C03 | Signature selection follows actual account/From and reply/forward policy; real receipt has no duplicate footer. | gmail_recipient |
| S07-C04 | Quick Quote from a real owned conversation preserves selected Unicode/multiline text, restores editor focus and produces the correct quote boundaries in the real received reply. | gmail_recipient, desktop |
| S07-C05 | Contact context points to actual threads; split/settings/snippet controls and bounded bulk preview pass native visual/keyboard review. | visual, desktop |

## Assigned personal feature closure

- **F008 — Personal default splits:** Provide a small useful documented set of deterministic personal split presets over actual Gmail metadata, with accurate overlaps/counts and cache coverage. Preserve keyboard selection across refresh. Do not reproduce an entire proprietary split library.
- **F009 — Custom splits:** Create/edit/reorder/deactivate a real-mail split; verify membership, overlap policy, counts, stable selection, empty visibility, and restart persistence. A saved view cannot mutate provider mail by itself.
- **F010 — Local split corrections:** For a personal Important/Other-style split, manual correction has explicit local scope and precedence, persists across refresh/restart and remains account-partitioned. No invisible AI training or unintended Gmail label mutation.
- **F024 — Snippets / variables:** Private snippet create/edit/delete/insert and explicit variable handling survive restart. A real received message contains selected rendered text/harmless attachments once. No team distribution or open analytics.
- **F025 — Signatures:** Preserve authorized signature content and account/From selection, prevent duplicate insertion, and inspect real receipt including links/images. No promotional Volplane footer is required.
- **F026 — Quick Quote:** Test real message selections, multiline/Unicode text, no selection, collapsed messages, focus restoration, and received quote boundaries.
- **F049 — Contact context:** Show mail-derived real correspondent address and recent threads; correct copy/search/compose behavior and provenance. No paid enrichment, scraping or invented social/profile facts.

## Review

Reviewer focus: **Check scope explanations, variable handling, account signatures and undo; views must not become competing message stores.**

External gate: No external blocker is known from research; actual account/runtime access must still be verified.
