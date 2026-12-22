---
name: ship-update
description: Commit and publish Volplane changes the owner's way — onto the open PR by default, or straight to main when the owner calls the change small or says "push to main". Use when the owner asks to commit, push, open or update a PR, or ship the current work.
disable-model-invocation: true
---

# Shipping Volplane changes

The rules are in the root `AGENTS.md` ("Git, PRs and authority"). This skill is the sequence.

## 1. Pick the target

- **The owner said the change is small, or "push to main":** `git switch main && git pull`, commit on `main` and `git push origin main`. No branch, no PR. Do steps 2 and 3, skip step 4.
- **Otherwise, look for an open PR:** `gh pr list --repo edgetr/volplane --author @me --state open`.
  - If one is open, check out its branch, pull, and add commits there. Stack onto it rather than opening another PR, even when the new change is on a different topic; update the PR title and body to cover everything in it.
  - If none is open, `git switch main && git pull`, then create a descriptive branch such as `docs/…`, `app/…` or `fix/…`.
  - Before branching, clear earlier merged leftovers: local branches whose remote is gone (`git branch -vv` marks them `: gone]`), remote branches of merged PRs, and their worktrees. GitHub deletes the head branch on merge, and `fetch.prune` is on, so these are usually merged leftovers. PRs land as squash merges, so `git branch -d` refuses them. For each one, get the merged PR's head with `gh pr list --repo edgetr/volplane --state merged --head <branch> --json number,headRefOid`. Delete it with `git branch -D` only when its tip is that head or an ancestor of it and no open PR uses it. Remove a worktree only when it is clean. A branch with unmerged work stays and gets reported.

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
- Push the branch (`git push -u origin <branch>`), or `main` for a small change.

## 4. PR

- **New PR:** `gh pr create --repo edgetr/volplane --base main` with a summary of what changed and what was verified, including what was *not* checked live.
- **Existing PR:** after pushing, refresh the body if the scope grew.
- **In T3 Code:** call `link_pull_request` with the PR URL.
- **Merging:** don't merge unless the owner asks. If they do, merge with `gh pr merge <n> --squash` (the repo deletes the remote branch automatically), switch back to `main`, pull, and delete the local branch with `git branch -D` after the check in step 1, with its worktree and any earlier merged leftovers.

Never change repository visibility.
