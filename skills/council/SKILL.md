---
name: council
description: Trigger this if the user says 'council'.
---

# Council

Before auditing, address outstanding PR comments, fix known issues, and run
checks (skip fixes to code being replaced).

## Reviewers and rounds

- Load `orchestrate` (Claude plugin: `/orchestrate:orchestrate`) and apply its manager, review-loop, and credit-routing
  rules. Honor the per-task `rlN` override, including `rl0`. When usage routing is available, route each
  batch through the usage gate. Use its shares to route three
  independent, read-only reviewers in parallel. Select the allowed critic model and effort for each
  routed provider. If routing or the orchestrate skill is unavailable, use
  three independent native reviewers and the review rules here. Default to
  uncapped rounds, stop on an explicit round cap, and change strategy after
  eight rounds without a higher best score or if a fixed major finding returns.
  Reviewers must not spawn.
- Ask each fresh reviewer for a score out of 10 and findings ranked Critical,
  Important, or lower. Include the scope, relevant checks, and any prior
  findings with responses and open objections. Ask them to flag low-value
  tests and explain any realistic regression that needs a new test.
- Verify findings as they arrive and wait for the round to finish before
  editing. Fix real issues with the smallest change, then verify the fixes.
- Continue until every reviewer reaches the applicable gate on the current
  diff. The default is at least 9/10 with no Critical or Important findings.
  If the user says `council N`, require at least that score as well. Honor the
  applicable round cap and follow the stall rules in `orchestrate`.

## Reporting

Report the rounds, findings, and outcome in the thread. If a PR is open and
an update is authorized, record the result in the PR description. Use
round-local numbers if listing individual scores. Write `no score` if a
review omits one. Omit agent, model, provider, and harness attribution.

Adapted and modified from [tstack](https://github.com/t3dotgg/tstack). See [LICENSE](LICENSE).
