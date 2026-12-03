# Step 06 — Complete command registry and keyboard workflow

Follow [PROCESS](PROCESS.md); evidence kinds are defined there.

## Required end state

The mail journey is operable with keyboard, with one command registry and correct editing contexts.

## Research and sources

- [Command behavior](https://help.superhuman.com/hc/en-us/articles/46005701270541-Keyboard-Shortcuts-in-Superhuman-Mail)
- [Dated bindings](https://download.superhuman.com/Superhuman%20Keyboard%20Shortcuts.pdf)

## Implementation and ownership

- Extend command metadata rather than creating parallel handlers. Palette/help/menu/buttons share IDs, enabled state and execution.
- Implement researched navigation/message expansion/filter/link/date/attachment commands, contextual Cmd+K link editing, shortcuts help and focus restoration.
- Respect Turkish/US layouts, IME, composition inputs, native text undo, modal nesting, Escape.

## Product Design and UI guidance

R02 help panel, R03 selected menu hierarchy. No retrieved screen shows an actual command-search palette; capture a first-party/Mobbin palette at execution before matching it.

S06-C03 was removed by the 2026-10-15 owner amendment; it is not passed or deferred to final acceptance. The four remaining criteria and all three assigned features stay mandatory.

## Real acceptance matrix

| Criterion | Action and expected result | Required evidence kinds |
| --- | --- | --- |
| S06-C01 | Run inbox → open/expand messages → reply/edit → send → archive → undo without mouse; palette/help/menu agree with the registry. | desktop |
| S06-C02 | Typing, editor selection, Cmd+K link insertion and IME cannot trigger single-letter mail actions; Escape restores the right focus. | desktop, command |
| S06-C04 | Light/dark/system themes, increased text size and narrow/wide windows have no clipped controls and visible keyboard focus. | visual, desktop |
| S06-C05 | Focused interaction tests cover context precedence, command availability and stale selection without simply mirroring implementation. | command |

## Assigned personal feature closure

- **F005 — Command palette / shortcuts:** One command registry owns enabled state, context, bindings, labels, and execution; palette, menus, help, and buttons agree. Keyboard-only journeys pass with US and Turkish input, modal focus, IME, and rich-text editing.
- **F006 — Message focus / expansion / quick opening:** Prove these commands on real multi-message threads; preserve active message and text selection; filter semantics use actual provider/cache facts. Open only validated external schemes; an attachment command must not execute a downloaded file.
- **F013 — Theme / density / zoom:** Check original Volplane tokens in light/dark/system mode, increased text size, narrow/wide windows, visible keyboard focus, and density settings. No clipped recipients, timestamps, dialogs, or controls.

## Review

Reviewer focus: **Try real typing/IME, nested dialogs and sync reordering; distinguish focused, selected and opened IDs.**

External gate: No external blocker is known from research; actual account/runtime access must still be verified.
