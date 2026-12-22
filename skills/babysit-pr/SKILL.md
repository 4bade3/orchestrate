---
name: babysit-pr
description: Monitor a pull request through review and CI. Use when the user asks to monitor, watch, or babysit a PR.
---

# Babysit PR

## Waiting

Never write your own polling or `sleep` loop. Use one watcher per PR:

- **In T3 Code:** Handle current checks and comments first, then call
  `watch_pull_request` and end your turn. Call `unwatch_pull_request` before
  handing off, blocking, or asking the user a question.
- **Outside T3 Code:** Run `scripts/pr-wait <pr> [--repo owner/name] [--until ready|green|any-change]`
  using the installed script's absolute path and the PR checkout as the working
  directory. This requires Python 3 on a POSIX host and an authenticated `gh`.
  Exit 0 means the selected condition was met or the PR merged, 1 means
  action is needed, and 2 means the request could not start. Use `--until green`
  if the repo uses neither Greptile nor Macroscope, and verify review status
  separately. If the repository has no CI checks, skip the watcher and
  inspect the merge state and reviews directly. If the script is unavailable,
  use GitHub’s checks watcher and inspect review status.

If a wake needs no action, end your turn silently (never post "still waiting").
If watching fails on GitHub rate limits, check
`gh api rate_limit --jq .resources.graphql` and use REST endpoints
(`gh api repos/<owner>/<repo>/pulls/<n>` and `.../commits/<sha>/check-runs`)
when GraphQL is low.

## Reviews and CI

- Act only on checks and comments newer than the latest push. Verify every bot
  finding against the code before changing anything, and separate real breaks
  from CI flakes.
- Read `.macroscope/check-run-agents/*.md` if present before replying to
  Macroscope findings.
- CodeRabbit is advisory: fix real bugs it catches, but never wait for it or
  hold a merge on it.
- Dismiss false positives or low-value asks with a written reason and resolve
  the thread. Load `leaving-pr-comments` (Claude plugin:
  `/orchestrate:leaving-pr-comments`). If missing, post the reason with
  evidence and verify the posted reply before resolving.
- Keep the PR small: prove each fix, keep a permanent test only if it clears
  the repo's testing bar, and prefer deleting or narrowing code. If review
  fixes start growing the PR meaningfully, first try a narrower approach. Follow
  the active review-loop rules, and ask the user only when a decision or
  other hard stop requires their input.

## Base branch and merge

- Run `git fetch` and check the PR base branch before calling the PR ready or merging
  (`watch_pull_request` alerts on conflicts, not `BEHIND`). Rebase if `BEHIND`,
  `DIRTY`, or if new base commits touch this PR's files.
- If another PR makes this one obsolete, unwatch, report it, and ask before
  closing unless closure was authorized.
- Merge only if the user explicitly says "full send" and its merge gate
  passes. Never use `--admin`. If the `full-send` skill (Claude plugin:
  `/orchestrate:full-send`) is missing, hand off the ready PR. Without merge authorization,
  unwatch and report readiness.

Adapted and modified from [tstack](https://github.com/t3dotgg/tstack). See [LICENSE](LICENSE).
