# Volplane 1.0.0

Owner decisions: [SCOPE_CHANGE 2026-10-25 and 2026-10-30](SCOPE_CHANGE.md). Work happens on one branch and PR (`app/1.0.0`). Steps run in order. At the end of each step, GPT-6.1-Sol reviews it, and the next step starts only after a green round; findings are triaged by likelihood and harm (AGENTS.md, Reviews). Each step changes macOS and Windows together. 1.0.0 is released for macOS after Step 5 passes on the Mac, and for Windows once the Windows checks pass on the test laptop.

## Steps

| Step | Scope | Status |
| --- | --- | --- |
| 1 | Every email shows: body parts with a Content-ID, mail cached by old builds, height measured at the shown width, oversized and duplicate-ID mail, commented Outlook styles, wide newsletters fitted, calendar invites, forwarded messages, encrypted mail, video, inline-image types, linkified plain text, platform reader fonts | done: Sol green after 5 rounds |
| 2 | Dark reader with no per-message switch: plain mail in the app's colours, mail that declares dark styles shown dark, designed mail colour-adapted. Remote images load through main with trackers blocked | done: Sol green after 16 rounds |
| 3 | Gmail only (Outlook, iCloud and Proton removed). Sync downloads the list details first in the background (Inbox and the last 12 months), loads bodies on open and prefetches nearby ones, scrolls without Load More and lifts the 400-conversation caps within Gmail's per-user quota | done: Sol green after 8 rounds (three findings dismissed by triage); owner live testing accepted for macOS release on 2026-10-31 |
| 4 | Layout: list and reader side by side in wide windows, a left navigation that a click expands, an account dropdown with ⌘1–9 and All inboxes, a sender popover instead of the contact panel, brand logos, a waiting-on-you line, one-click unsubscribe | done: 4a Sol green after 7 rounds, 4b after 2 (minor findings dismissed by triage) |
| 5 | Setup: teaching the basics (E, R, Undo on the first send), Clean start (archive everything before a date) on an unbounded bulk engine, settings reduced to one Sort my inbox switch plus an Advanced section | done: Sol green after 3 rounds |
| 6 | Volplane account and Volplane AI: Clerk sign-in, Convex state (Free, Trial, Pro), Haiku 5.5 through the backend on the owner's key, weekly (Pro, Trial) and monthly (Free) budgets with a usage page, a 14-day trial without payment details, the one-time onboarding with its first AI run free, sorting and Noise on for Pro and Trial, AI search for Pro and Trial, and payment | deferred (2026-10-30) |
| 7 | macOS release of 1.0.0: release notes, the split release commands (`release:mac` carries the last verified Windows files forward), privacy policy wording | approved by the owner after live testing on 2026-10-31; release preparation complete |
| 8 | Windows: the checks on the test laptop, then `release:win` for 1.0.0; the Google submission update | in progress on the Windows test laptop; Windows publication requires separate owner approval after dev-build screenshots and recording |

## Live checks

The owner tested the current development build with the real mailbox and approved it for the macOS 1.0.0 release on 2026-10-31. Remaining minor tweaks are deferred to later patch and minor releases. This records owner acceptance; it does not claim a new independent review or Windows verification.

## Checks per step

- `npm run typecheck`, `npm test`, `npm run test:native`, `npm run test:desktop` and `npm run package:mac`, as the step touches them.
- The real app on a private copy of the owner's cache, driven from the keyboard, light and dark. For steps that change sync or sending, use the owner's connected mailbox under the real-mail rules in AGENTS.md.
- On Windows (once reachable): the same commands and a run of the app through `scripts/windows-remote.sh`.
- Sol's review round, with the brief, the earlier findings and the responses in each prompt.

## Windows release source

The published Mac source tag `v1.0.0` stays at `dd260c247f8123d78c50b670ccf3e6031ac0c0c2`. Windows development, GUI checks, packaging and publication run on the Windows test laptop. If Windows needs a reviewed fix after that tag, `npm run release:win -- --windows-source=<full approved commit SHA>` builds that exact clean descendant and records its source in `latest.yml` and the release notes. It replaces only the Windows installer, blockmap and feed in the existing public release, checking that the Mac asset identities remain unchanged. `--dry-run` builds and verifies without publishing.

The Windows release gate is the owner's confirmation after seeing the final development build's screenshots and recording. After publication, the already-installed app must update through the public feed and retain its account, protected credentials, encrypted cache, settings and drafts. Local candidate checks do not establish that public-update result.
