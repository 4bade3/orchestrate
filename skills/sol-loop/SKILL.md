---
name: sol-loop
description: Use when the user says "sol loop".
---

# sol-loop

Have a second model review your code in a loop before (or after) opening a PR.

Make the smallest changes that resolve verified findings. Keep fixes within
the requested scope.

## Reviewer

Load `orchestrate` (Claude plugin: `/orchestrate:orchestrate`) and follow its manager and credit-routing rules. Use the usage gate before each spawn when routing is available. Choose the
allowed critic model and effort. If routing is unavailable, use native
delegation. If orchestrate is missing, use the review rules below and the
host's available critic settings. Use one fresh reviewer per round.
The reviewer must not spawn.

## Review gate

Apply the review settings in `orchestrate` and the per-task override. The
default `rl-1` requires at least 9/10 and no Critical or Important findings, with no round
cap. Skip delegation for `rl0`. Apply the requested cap for `rlN` and require
10/10 for `rl-1max`. Follow the orchestrate stall rules for uncapped
reviews. If orchestrate is missing, return the open findings after eight
rounds without beating the best score or if a fixed major finding returns.

## 1. Scope

Check `git status --short` and keep unrelated changes out of scope (stop and
ask if they overlap). Find the base commit (`git merge-base HEAD
origin/<base-branch>` after `git fetch origin`, or `HEAD` for uncommitted work
only). Run the relevant checks before sending for review.

## 2. Review brief

Send this brief in round 1:

```
Review only. Do not edit, commit, push, comment on PRs, or start subagents.
Repo: <abs path>
Base: <sha> (diff with `git diff <base> [-- <paths>]`, plus untracked files in `git status --short`)
Intent: <1-2 sentences>
Out of scope: <scope>
Checks: <results; note missing or pre-failing>

Read surrounding code. Find real bugs, broken callers, or mismatches with intent.
Skip style unless it hides a bug. Favor the smallest change.
Flag unneeded code, guards, or low-value tests (say whether to delete, trim, or fold).
Do not ask for tests on rare edge cases, UI polish, or nits. Only ask for a test if you name the realistic regression and why existing checks miss it.

Severity: Critical (intent is broken), Important (real bug callers will hit), or nit.
Reply format:
SCORE: <0–10>/10
VERDICT: APPROVE or CHANGES
S1 [Critical|Important|nit] <file>:<line> <issue>. Fix: <suggestion>
```

## 3. Handle findings

Verify each finding and its severity yourself. Rare edge cases, other paths,
or bare "add a test" asks are nits no matter how they are labeled.

- **Agree:** Make the smallest fix (prefer deleting or narrowing code over
  adding helpers, caches, or options) and prove it works. Keep a permanent test
  only if it clears the repo's testing bar.
- **Disagree:** Reply with concrete evidence (`file:line`, test, or output).
- **Nit or out of scope:** Decline in one line and note it as a follow-up.

Re-run targeted checks and `git diff --shortstat <base>`. If the diff grows
meaningfully, revisit the approach and narrow the fix before the next round.

## 4. Follow-up rounds

Run another round if the current diff has substantive changes or the last
review fell short of the applicable gate and the round budget allows it.

Send a fresh review task with the original brief, what you fixed or disputed
(with evidence), open objections, and the diff since the last round. Ask the
reviewer to assess the current diff, focus on open findings and changed code,
and mark each old ID as `resolved` or `still open: <reason>`.

## 5. Finish

- **Approved:** The current diff meets the applicable score and has no
  Critical or Important findings.
- **Round cap reached:** Report the score and remaining blockers without
  marking the work approved.
- **Uncapped stall:** Return the score history, open findings, and attempts
  to the manager for a new approach under the `orchestrate` stall rules.

Do not push during the loop. Push after the gate passes only when authorized.
When adding a review result to a PR, state the outcome without agent, model,
provider, or harness attribution.

Summarize the rounds, final score, diff size before and after, fixes, declined
findings, and whether you pushed.

Adapted and modified from [tstack](https://github.com/t3dotgg/tstack). See [LICENSE](LICENSE).
