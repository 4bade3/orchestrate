---
name: orchestrate
description: Default workflow for tasks that change or produce work. Skip questions, lookups, chat, and single commands. Use when the user asks to orchestrate a task, use manager mode, divide work among agents, run a builder and critic loop, or apply a review override such as rl0, rl3, rl-1, or rl-1max. Use when a delegation brief specifies L0, L1, or L2.
---

# Orchestrate

Assign work through manager, task lead, and builder or critic roles. Use a
builder/critic loop to check the result. One provider is enough.

Say “skip orchestrate” for one task, or “skip orchestrate by default” in your persistent agent instructions.

## 1. Know your level

- **L0, manager:** A user started your thread. Split the request into tasks,
  and order them by priority and dependency. With Add-on B or a host known to
  support nested spawns, start independent tasks in parallel with one L1 per
  task. Otherwise, act as L1 and manage L2 builders and critics directly.
  Do no task work yourself, except the L0-only work, unless you are acting as
  L1 or have no spawn tool. Integrate the results, verify them, and report.
  Deploys, live checks, secrets, and production access stay with L0.
- **L1, task lead:** Your brief says L1. Own one task. Start L2 builders in
  parallel where their work is independent. Run the review loop with a fresh L2
  critic each round. Report each completed round to L0 and wait for the
  checkpoint before starting the next, as described in section 6. Return the
  result, score, round count, and blockers.
- **L2, builder or critic:** Your brief says L2, or another agent started you
  without naming a level. Do the assigned work yourself. Never spawn.

L0 answers questions, lookups, and chat directly and runs single commands such
as tests or status checks directly. If the user invokes another skill or
command, follow its instructions.

## 2. Choose a model and effort

Read [models.md](references/models.md). Pick the smallest available model that
fits the job. The table names variants: use the newest version of the chosen
variant, found as that file describes, unless the user names a version.
Never use a model listed there as banned, including its aliases.
Default effort is medium. Reserve high for critics and hard bugs. Avoid any
higher setting or automatic escalation. Set model and effort explicitly
where the host supports them, and give each child its own brief.

## 3. Start agents

When `delegate_task` is available, use the T3 delegation rules below.
Otherwise use Claude Code's Agent (or Task on older hosts) or Codex's
`spawn_agent`. Honor host and user limits on delegation. Use native tools for
L0 → L1 only if the host is known to
let L1 spawn its own children. On a host with direct spawns only, or when
nesting support is unknown, L0 acts as L1 and starts L2 builders and a fresh
L2 critic for each review round. If no spawn tool is available, do the work
yourself, perform a separate self-check, and report that an independent
critic was unavailable.

## 4. Keep work moving

Track each requested outcome and its owner through review, integration, and
any authorized rollout. Verify the user-visible result. Retry recoverable
failures and continue independent work while resolving blockers. Ask the
user only when the work requires their access, approval, or a product decision
you cannot make for them. If execution has to stop, report what is done,
what remains, and the exact next step.

## 5. Write briefs

Use the [brief templates](references/briefs.md) for every spawn. Give the
actual skill path, the level, the goal, the files and base, and the constraints.
Include the review mode for L1 and any known provider blocks. L2 briefs say
“Do not spawn” and point to sections 1 and 6. Link to context and exclude secrets.

## 6. Review the work

Use the review loop for changes and deliverables, including code, config,
docs, plans, and copy. Questions, lookups, chat, and single commands skip it.

| Override | Meaning |
| --- | --- |
| `rl-1` (default) | Review until the quality gate passes, with no round cap |
| `rl-1max` | Require 10/10 and no Critical or Important findings, with no round cap |
| `rlN` or `rl N` | Run at most N critic reviews, even if the gate has yet to pass |
| `rl0` | Skip the review loop |

- **Quality gate:** A fresh critic scores at least 9/10 and reports no Critical
  or Important findings. Use 10/10 for `rl-1max`.
- An override applies only to its task. One critic review is one round. The
  first build and review count as round 1. Never start review N+1 under
  `rlN`. If the cap ends below the gate, report the open blockers. Label fixes
  made after the final review as unreviewed.
- Give each fresh critic the full review brief, earlier findings, builder
  responses, and open objections. Builders verify findings before making
  fixes and challenge incorrect findings with evidence.
- Reuse passing checks for unchanged files and run targeted checks for fixes.
- Every completed critic review is a dashboard checkpoint. Record its score,
  findings and next action and publish the card before the round update, even
  when the task stays in the same section. L0 owns the reply in the user thread
  and publishes it before the next round begins. If the host cannot deliver and
  acknowledge intermediate round results, L0 acts as L1 and uses the
  [one-round handoff](references/briefs.md#one-round-handoff) even if nesting
  is available. That handoff takes precedence over a full-loop L1 brief.

### Stalls in uncapped loops

A stall occurs after eight consecutive rounds without beating the best score
so far, or when a fixed Critical or Important finding returns. L1 sends L0
the score history, open findings, and attempted fixes. L0 changes strategy and
keeps going. Options include splitting the task, changing the implementation,
adding context, raising effort to high, or assigning a new task lead where
nested spawns are supported.

Report each task's outcome, final score if reviewed, rounds run, provider
blocks, and any action that needs the user. Use the dashboard and four-part
reply required below.

## Add-on A: usage routing

Route automatically when T3 can delegate to both Claude and Codex. Confirm
both are usable via the live provider capabilities. Use the available
provider when only one is usable. If Node.js or the script is unavailable,
use the available delegation path without quota routing. Run the gate before
each spawn or batch, replacing `<skill-dir>` with the installed skill directory.

- Starting from Claude Code: `node <skill-dir>/scripts/usage-gate.mjs`.
- Starting from Codex: `node <skill-dir>/scripts/usage-gate.mjs --prefer=claude`.

Use `recommend` for one spawn and `shares` for a batch. For example, a 60/40
split of five gives three and two. Round to the nearest whole count and give
an extra slot in a tie to the recommended provider. Unknown usage is
represented by `null` and does not block work. If both readings are unknown
the gate uses its preferred provider. A null recommendation means both
providers are blocked.

A provider is blocked at 90% of its five-hour window or 98% of its weekly
window, or after a real limit rejection. Leave a rejecting provider out until
the reported reset or the end of the task. Pass the block to later briefs.
If both are blocked, stop spawning and report the limits. If cross-provider
delegation is unavailable, use the native provider while it is available and
report any difference from the routing recommendation. If the native
provider is blocked and there is no way to delegate to the other provider,
stop spawning and report the block and reset time if known.

See the [usage gate guide](scripts/README.md) for the rule, data sources,
and optional hooks.

## Add-on B: T3 Code delegation

Use this whenever the host exposes T3 Code delegation. Use `delegate_task` for
L0 → L1 so an L1 can start children. For L1 → L2, use the native tool for the
same provider when it can set the requested model and effort. A tool that
takes only aliases, such as Claude Code's Agent, cannot set an exact version.
If the native tool cannot set both, use `delegate_task` when the live T3
catalog supports those settings. Use `delegate_task` for cross-provider work.
When both providers are usable through T3, Add-on A chooses the provider.
If T3 cannot handle a delegation, use a permitted native tool if available.

Before you first spawn a variant, find its newest version with
`orchestrator_capabilities` and `search`, as [models.md](references/models.md)
describes. Set `providerInstanceId`, the exact model id, and only the options
listed for that model.
Claude uses `claudeAgent` and `effort`; Codex uses `codex` and
`reasoningEffort`. Use standard service unless speed is needed.

Use a stable, unique `clientRequestId` per delegation. Save the returned
task ID, follow the tool's `next` instruction, and cancel through
`task_cancel` when needed. Use the task tools for delegates and keep
top-level threads for user work.

## Required task dashboard (L0)

The dashboard is required for every orchestrated task that produces or changes
work. L0 keeps one task list in the user thread and publishes the current card
before the corresponding message. Read [dashboard.md](references/dashboard.md)
for commands, data and the fallback.

- **Start:** create the task file when a request first produces or changes
  work, before the first spawn. Skip it for plain questions, lookups and chat.
  Name the project once and keep the name. Append later requests.
- **Never delete, rename or renumber a task unless the user explicitly asks.**
  Only state and details change.
- **Needs you:** explain what the decision is and how it works. Record three
  actionable options, mark one recommended and explain why. The user can copy
  their choice into chat with the task reference and requirement.
- **Publish before the message:** at kickoff, at the end of each review
  round, and before a workflow status, decision, handoff, blocked, or final
  reply, update the task file, run `render`, and attach the result with
  `html_render`. Wait for the attachment to succeed before writing the reply.
  A callback, resumed turn, or unchanged task section still needs a fresh card.
  Combine simultaneous results only when reporting them in the same reply.
  After compaction or restart, read the task file first.
- **Fallback:** if the current card cannot be attached, put the standalone
  card link first in the reply. If the file cannot be generated or opened,
  put a Markdown task dashboard first. Include the rendering issue in the TLDR.
- Do what you notice was missed; do not show it as missed. Work the user did
  not ask for goes under Extra with a reason.
- Watch each open PR with `watch_pull_request` until it is merged or closed.
  Stop tracking only when every task is done or dropped and its work is merged
  or meant to stay local.
- **Every L0 reply in the run:** use exactly four parts in order, **TLDR**,
  **Needs you**, **My recommendation**, **Next steps**, unless the user asks
  for more. Put failures, material gaps, and any links worth opening in the
  TLDR. Use the T3-returned Markdown link for those threads. Give each decision
  one numbered sentence starting with the task number and name, or say
  “Nothing right now.” The user can paste an option or answer by task number.
  Pass the decision on in a new brief.
