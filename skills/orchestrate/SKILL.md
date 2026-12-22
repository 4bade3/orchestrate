---
name: orchestrate
description: Coordinates multi-step work through manager, builder, and critic roles. Use when the user asks to orchestrate a task, use manager mode, divide work among agents, run a builder and critic loop, or apply a review override such as rl0, rl3, rl-1, or rl-1max. Use when a delegation brief specifies L0, L1, or L2.
---

# Orchestrate

Assign work through manager, task lead, and builder or critic roles. Use a
builder/critic loop to check the result. One provider is enough. Add-ons A
and B are optional.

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
  critic each round. Return the result, score, round count, and blockers.
- **L2, builder or critic:** Your brief says L2, or another agent started you
  without naming a level. Do the assigned work yourself. Never spawn.

L0 answers questions, lookups, and chat directly and runs single commands such
as tests or status checks directly. If the user invokes another skill or
command, follow its instructions.

## 2. Choose a model and effort

Read [models.md](references/models.md). Pick the smallest available model that
fits the job. Never use a model listed there as banned, including its aliases.
Default effort is medium. Reserve high for critics and hard bugs. Avoid any
higher setting or automatic escalation. Set model and effort explicitly
where the host supports them, and give each child its own brief.

## 3. Start agents

Use the host's native tool by default: Claude Code's Agent (or Task on older
hosts) or Codex's `spawn_agent`. Follow the host's available settings and any
user limits on delegation. With Add-on B, follow its delegation instructions.
Without Add-on B, use native tools for L0 → L1 only if the host is known to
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

### Stalls in uncapped loops

A stall occurs after eight consecutive rounds without beating the best score
so far, or when a fixed Critical or Important finding returns. L1 sends L0
the score history, open findings, and attempted fixes. L0 changes strategy and
keeps going. Options include splitting the task, changing the implementation,
adding context, raising effort to high, or assigning a new task lead where
nested spawns are supported.

Report each task's outcome, final score if reviewed, rounds run, provider
blocks, and any action that needs the user.

## Add-on A: usage routing

Enable this when both providers are available and you want to route work by
subscription usage. It needs Node.js and readable local usage records. Run
the gate before each spawn or batch, replacing `<skill-dir>` with the
installed skill directory.

- Starting from Claude Code: `node <skill-dir>/scripts/usage-gate.mjs`.
- Starting from Codex: `node <skill-dir>/scripts/usage-gate.mjs --prefer=claude`.

Use `recommend` for one spawn and `shares` for a batch. For example, a 60/40
split of five gives three and two. Round to the nearest whole count and give
an extra slot in a tie to the recommended provider. Unknown usage is
represented by `null`. A null recommendation means both providers are blocked.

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

Enable this if your host exposes T3 Code delegation. Use `delegate_task` for
L0 → L1 so an L1 can start children. For L1 → L2, use the native tool for the
same provider when it can set the requested model and effort. If it cannot,
use `delegate_task` when the live T3 catalog supports those settings. Use
`delegate_task` for cross-provider work. Add-on A can choose the provider and
is optional.

Before your first `delegate_task`, call `orchestrator_capabilities` and check
the live catalog. Set `providerInstanceId`, model, and supported options.
Claude uses `claudeAgent` and `effort`; Codex uses `codex` and
`reasoningEffort`. Use standard service unless speed is needed.

Use a stable, unique `clientRequestId` per delegation. Save the returned
task ID, follow the tool's `next` instruction, and cancel through
`task_cancel` when needed. Use the task tools for delegates and keep
top-level threads for user work.

## Add-on C: live dashboard

Enable this with Add-on B when the user wants to watch a team. Just before
L0 spawns the first L1 of a request, it launches one cheap, read-only watcher
thread. The watcher reasons about the request and draws one collapsed card:
what was asked and its status, where the work is (Local, Feature, Staging,
Main), what needs the user, the team with rounds and scores, and recent events.
It ticks every 15 minutes while agents or CI run and every 60 minutes while
only the user or PR reviews are pending, and stops only when the work is truly
over. It never spawns, edits work or messages other threads. After each L1
finishes, L0 sends the word `tick` to the watcher with `t3_thread_send`.
Launch and tick prompts and the no-T3 fallback are in
[dashboard.md](references/dashboard.md); the renderer is
`scripts/dashboard.mjs`. Name critic threads "Critic round N" and retitle
them "... · S/10" after each review so rounds and scores show up.
