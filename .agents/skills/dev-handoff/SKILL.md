---
name: dev-handoff
description: >-
  Coordinate safe shift handoffs on the dev branch between Antigravity Desktop
  App and Antigravity Web for antinpharma/thuocre-website. Use when the
  user asks to hand off work ("bàn giao ca", "push dev", "lưu để bên kia làm
  tiếp"), pick up work ("nhận ca", "pull dev", "làm tiếp từ bên kia"), or
  promote finished dev changes to main ("đẩy lên main", "tạo PR cho sếp").
---

# Dev Branch Handoff Workflow (`thuocre.vn`)

This repository deploys `thuocre.vn` automatically whenever commits are
pushed to `main` (see `.github/workflows/daily-prices.yml`). All work-in-progress
handoffs between sessions (Desktop App and Web) MUST stay on branch `dev`.

## Safety Rules

- **Never** push unfinished work directly to `main` or `master`.
- **Never** commit secrets, tokens, passwords, `.env`, `.dev.vars`, or
  `gha-creds-*.json`.
- **Public repository caution:** Do not write credentials, private URLs not
  already in the repo, customer PII, or sensitive internal notes in commit
  messages or `HANDOFF.md`.
- Always preserve all rules in `AGENTS.md` (including `PRIVATE_PRICES: true`,
  CopyofLan Column I pricing, Da Nang stock/FEFO lots rules, and running
  `npm test` before merging to `main`).

## 1. Handing Off Work (`bàn giao ca`)

When finishing a session so another Antigravity instance can continue:

1. Check branch and status:
   ```bash
   git branch --show-current
   git status -s
   ```
   - Confirm the active branch is `dev`. If not on `dev`, stop and ask before
     switching or committing.
2. Run relevant checks if code changed (for example `npm test` or syntax check
   on modified files) and note any failing or skipped checks.
3. Verify no sensitive files are staged (`git status --porcelain`).
4. Commit and push to `origin/dev` with a clear, concise summary of:
   - What was completed
   - Files modified
   - Exact next steps and any remaining issues
   ```bash
   git add -A
   git commit -m "WIP: <short summary>" -m "<next steps>"
   git push -u origin dev
   ```
   - If `git push` is rejected because `origin/dev` moved ahead, run
     `git pull --rebase origin dev`, resolve safely, re-verify, then push.
     Never force-push `dev` unless explicitly requested.
5. Report the pushed commit hash and next steps back to the user.

## 2. Picking Up Work (`nhận ca`)

When resuming work from another Antigravity instance:

1. Check local working tree, then fetch and switch to `dev` (Antigravity Web VMs
   clone single-branch `main` by default, so register and fetch `dev` explicitly):
   ```bash
   git status -s
   ```
   - If local uncommitted edits exist, pause and ask the user how to handle them
     before switching or pulling.
   - Register `dev` on `origin`, fetch `origin/dev`, and fast-forward local `dev`:
     ```bash
     git remote set-branches --add origin dev
     git fetch origin +refs/heads/dev:refs/remotes/origin/dev
     git show-ref --verify --quiet refs/heads/dev \
       && (git checkout dev && git pull --ff-only origin dev) \
       || git checkout -b dev --track origin/dev
     ```
2. Read project context:
   - Read `AGENTS.md` at the repository root.
   - Inspect recent handoff history: `git log -n 5 --stat` (and full message of
     the latest commit with `git log -n 1`).
   - If `HANDOFF.md` exists in the repo root, read it.
3. Briefly summarize the current state and next step for the user, then proceed
   with the remaining work.

## 3. Promoting `dev` to `main` (`đẩy lên main` / `tạo PR cho sếp`)

Because `main` receives automated daily `thuocre.vn` catalogue updates (and new
Antigravity Web sessions load skills from default branch `main`):

1. Fetch latest `origin/main` and `origin/dev` explicitly, then merge `origin/main`
   into `dev` first to resolve any catalogue/price updates cleanly:
   ```bash
   git remote set-branches --add origin dev
   git fetch origin +refs/heads/main:refs/remotes/origin/main +refs/heads/dev:refs/remotes/origin/dev
   git checkout dev
   git pull --ff-only origin dev
   git merge origin/main
   ```
2. Remove temporary `HANDOFF.md` if it was tracked and is no longer needed.
3. Run `npm test` and `node scripts/build-site.mjs --cloudflare` to verify tests
   and static site packaging succeed cleanly.
4. Push `dev` and open a Pull Request to `main` (preferred so reviewers can
   inspect before deploying `thuocre.vn`):
   ```bash
   git push origin dev
   gh pr create --base main --head dev --title "<summary>" --body "<details>"
   ```
   Only merge directly into `main` when the user explicitly requests immediate
   deployment.
