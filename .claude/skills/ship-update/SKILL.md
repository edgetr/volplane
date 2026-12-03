---
name: ship-update
description: Commit and publish Volplane changes the owner's way — onto the open PR by default, or straight to main when told "push to main". Use when the owner asks to commit, push, open or update a PR, or ship the current work.
disable-model-invocation: true
---

# Shipping Volplane changes

The rules are in the root `AGENTS.md` ("Git, PRs and authority"). This skill is the sequence.

## 1. Pick the target

- **The owner said "push to main":** commit on `main` and `git push origin main`. No branch, no PR. Skip to step 3.
- **Otherwise, look for an open PR:** `gh pr list --repo edgetr/volplane --author @me --state open`.
  - If one is open, check out its branch, pull, and add commits there. Stack onto it rather than opening another PR, even when the new change is on a different topic; update the PR title and body to cover everything in it.
  - If none is open, `git switch main && git pull`, then create a descriptive branch such as `docs/…`, `app/…` or `fix/…`.
  - Before branching, delete local branches whose remote is gone. GitHub deletes the head branch on merge, and `fetch.prune` is on, so these are merged leftovers. Use `git branch -vv | awk '/: gone]/{print $1}' | xargs -r git branch -d`. Use `-d`, never `-D`: a branch with unmerged work stays and gets reported.

## 2. Check before committing

1. `git status` and `git diff --stat`. Stage only this task's files by name; leave unrelated work alone.
2. Read `git diff --cached` in full and check for:
   - secrets: tokens, API keys, OAuth client JSON contents, `client_secret`, cookies, callback URLs with codes;
   - personal mail data: real subjects, bodies, addresses other than the owner's documented ones, screenshots of mail;
   - private paths that leak data (evidence files, user-data copies);
   - whitespace errors (`git diff --cached --check`).
3. Run the checks that match the change. Typical: `npm run typecheck && npm test`. Add `test:native`, `test:desktop` or `package:mac` when the change touches those boundaries; docs-only changes need none. Report failures; don't commit around them.

## 3. Commit and push

- The commit author is `founder@edgetr.tech`; the repo config already sets it, so don't touch global Git settings.
- Write a short, imperative subject line. The body says why.
- Push the branch (`git push -u origin <branch>`), or `main` in push-to-main mode.

## 4. PR

- **New PR:** `gh pr create --repo edgetr/volplane --base main` with a summary of what changed and what was verified, including what was *not* checked live.
- **Existing PR:** after pushing, refresh the body if the scope grew.
- **In T3 Code:** call `link_pull_request` with the PR URL.
- **Merging:** don't merge unless the owner asks. If they do, merge with `gh pr merge <n> --squash` (the repo deletes the remote branch automatically), switch back to `main`, pull, and `git branch -d` the local branch.

Never change repository visibility.
