@AGENTS.md

# Claude-specific notes

`AGENTS.md` above is shared with Codex, Gemini and opencode and stays provider-neutral. This part holds only what is specific to Claude Code: the Claude app and T3 Code both run it on this repo.

## Instruction files

- Claude Code loads `AGENTS.md` only through the import above, because this project has a `CLAUDE.md`. Keep every rule that all agents need in `AGENTS.md`.
- Per-folder detail lives in `src/main/ai/AGENTS.md`, `src/main/auth/AGENTS.md` and `src/main/mail/AGENTS.md`, each paired with a one-line `CLAUDE.md` that imports it. Add the same pair when another folder needs its own guide.
- The rest of the rules are in `docs/agents/`, which no import loads: follow the "Read before you change" map in `AGENTS.md` and read the mapped file before changing that area.
- Claude's auto-memory is only for facts about this machine and session history. A rule every agent should follow goes in `AGENTS.md`, or Codex and Gemini threads in T3 will never see it.
- **No Codex from 2026-11-14:** the owner's Codex subscription has ended. Don't hand anything to Codex or GPT models (`delegate_task` with the `codex` provider, or the `codex` CLI): reviews, implementation, research, device walks and computer use go to Claude subagents, Claude delegates or your own tools. Older memories and docs that send work to Codex or Sol are history.

## Skills and commands

- `/volplane-run`: launch, drive and screenshot the app with the right user data. The built-in `/run` should defer to it.
- `/ship-update`: commit, push and open or update the PR the owner's way. Runs only when invoked. (Renamed from `/ship` on 2026-12-02: Claude Code's built-in `ship-local` skill also answers to `/ship` and took the name.)
- `/code-review` and `/security-review`: for PROCESS step 3, the independent review must come from a fresh reviewer that didn't write the code. Use a fresh Claude subagent (or a Claude `delegate_task` in T3).
- **Step reviews:** each step or larger change gets one review from a fresh Claude reviewer, with the brief in the prompt. Triage its findings as AGENTS.md → Reviews says: fix by likelihood and harm, dismiss contrived edge cases with a one-line reason, and don't loop on them; run another round only when the fixes were substantial. Reuse the main checkout (`isolation: shared`) when nothing else edits it; review worktrees each install their own node_modules.
- **Subagents:** use Haiku for simple jobs (lookups, sweeps, mechanical edits, running checks, small fixes with a clear brief), Sonnet for small fixes inside very large files such as `src/renderer/App.tsx` (Haiku's context runs out reading them), and Opus only for design-heavy work.
- `/simplify`: cleanup pass after a feature lands.
- `frontend-design` and other generic design skills are subordinate to `docs/design/DESIGN.md`. When they disagree (bold aesthetics, decorative copy, side-bar selection), follow DESIGN.md.
- Marketing pages (`site/`, volplane.me) follow the volplane.me section of DESIGN.md, not the app's keycap. A landing-page skill does not put a fake Gmail client, keycaps, a flight path, a grain stage, or install theater back on that site.

## Tools on this machine

Which accounts the built-in browser and connectors are signed in as, and the Windows test machine and its rules, are in `CLAUDE.local.md` beside this file. It is untracked; never commit it.

## macOS and Windows

- Every change is made for both platforms (`docs/agents/platforms.md`). Run the Mac checks here and the Windows checks on the Windows machine, and say which ran where. A Mac release doesn't wait for Windows: `release:mac` ships once the Mac checks pass, and `release:win` adds the Windows build of the same version once the Windows checks pass.
- A task that changes something one platform shows (a string, a key, a window, a setting) checks the other platform's counterpart in the same change: the platform owners listed in `docs/agents/platforms.md` are where it goes.
- Running the app here inside T3 needs `env -u ELECTRON_RUN_AS_NODE` (T3 sets it), also for `npm run test:desktop`.


## T3 Code

- T3 tools (`delegate_task`, `link_pull_request`, `t3_thread_launch`, previews) exist only when this runs inside T3, not in the Claude app. Don't assume them.
- T3 creates its own worktrees under `~/.t3/worktrees/`, separate from Claude Code's `.claude/worktrees/` (git-excluded locally). Remove a worktree once its branch has merged.
