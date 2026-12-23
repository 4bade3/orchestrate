# Orchestrate

Give an agent team clear ownership, fresh reviews, and a shared definition of done.

[![MIT license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![skills.sh](https://img.shields.io/badge/skills.sh-orchestrate-222)](https://skills.sh/4bade3/orchestrate/orchestrate)
[![Claude Code](https://img.shields.io/badge/Claude_Code-supported-D97757)](#install)
[![Codex](https://img.shields.io/badge/Codex-supported-2457D6)](#install)
[![CI](https://img.shields.io/github/actions/workflow/status/4bade3/orchestrate/ci.yml?branch=main&label=CI)](https://github.com/4bade3/orchestrate/actions/workflows/ci.yml)
[![GitHub stars](https://img.shields.io/github/stars/4bade3/orchestrate)](https://github.com/4bade3/orchestrate/stargazers)

**Beta (0.1.0).** The core workflow is tested with Claude Code on its own. A fresh
install in T3 Code with both Claude and Codex has not been tested by another user yet.
Please [report problems](https://github.com/4bade3/orchestrate/issues/new/choose).

## What you get

- `orchestrate` coordinates builders and independent critics by default for
  tasks that change or produce work. Questions, lookups, chat, and single
  commands skip it.
- Seven companion skills cover shipping and PR work (`full-send`, `full-stop`,
  `file-pr`, `babysit-pr`, `leaving-pr-comments`) and independent review
  (`council`, `sol-loop`).
- T3 delegation and the task card turn on when their T3 tools are available.
  Usage routing turns on when T3 can delegate to both Claude and Codex.
  With one provider, the workflow uses the available delegation path.
- More builders and review rounds use more quota. Say “skip orchestrate” for
  one task, or put “skip orchestrate by default” in your persistent agent
  instructions.

## Install

The [skills.sh CLI](https://github.com/vercel-labs/skills#readme) requires
Node.js 22.20 or later. Run from the target project, or add `-g` for a user-wide
install. Installing can replace skills with matching names, including the
tstack originals.

Install the whole set for both agents, or select just one skill:

```sh
npx skills add 4bade3/orchestrate --agent claude-code codex --skill '*' --yes
npx skills add 4bade3/orchestrate --agent claude-code codex --skill full-stop --yes
```

For a local checkout, replace `4bade3/orchestrate` with its absolute path.
Run `npx skills list` (add `-g` for user-wide installs) to verify the skills.

To install the full Claude Code plugin, run
`/plugin marketplace add 4bade3/orchestrate`, then
`/plugin install orchestrate@orchestrate`. Start a new session and look for
`/orchestrate:orchestrate` and the companion commands, such as
`/orchestrate:full-stop`.

Invoke with `/orchestrate` in Claude Code,
`/orchestrate:orchestrate` if installed as a Claude plugin, or `$orchestrate`
in Codex. You can also ask your agent directly.

> Use orchestrate to add rate limiting to the public API. Use rl3 for the
> middleware and rl1 for the documentation.

The core workflow runs on one provider using its native agent tool. If the
host cannot spawn agents, it performs the work and checks itself. The report
records whether a fresh critic reviewed the result. No Node.js setup is
needed to read the skill. The usage gate and dashboard need Node.js 22 or newer.

## How it works

```mermaid
flowchart TD
    L0["L0 · Manager<br/>Split work, integrate, verify"]
    L1["L1 · Task lead<br/>Own one task and its review"]
    B["L2 · Builder<br/>Implement or fix"]
    C["L2 · Fresh critic<br/>Score and rank findings"]
    G{"Quality gate passed?"}
    S{"Round cap or stall?"}
    L0 -- "Nested spawns supported" --> L1
    L0 -- "Direct delegation" --> B
    L1 --> B
    B -- "manager starts a fresh critic" --> C
    C --> G
    G -- Yes --> L0
    G -- No --> S
    S -- Continue --> B
    S -- "Report cap or escalate stall" --> L0
```

Use L0 → L1 only with T3 Code delegation or a host known to support nested spawns. Otherwise, L0 acts as L1 and starts L2 builders and fresh L2 critics directly.

L0 assigns independent tasks in parallel. Whoever acts as L1 gives each builder
and critic a brief with the goal, relevant files, and checks. Critics rank findings as
Critical, Important, or Minor. Builders verify each finding before fixing
it and give evidence when they disagree. If eight uncapped rounds fail to
improve the best score, or a fixed Critical or Important finding returns,
L0 changes strategy.

### Review modes

| Override | When the review loop ends |
| --- | --- |
| `rl-1` (default) | At 9/10 or better with no Critical or Important findings, with no round cap |
| `rl-1max` | At 10/10 with no Critical or Important findings, with no round cap |
| `rlN` or `rl N` | At the default quality gate or after N critic reviews, whichever comes first |
| `rl0` | Skip the review loop |

Each critic review counts as one round. A capped task that falls short reports
its open findings. Any fixes made after the last review are marked unreviewed.

### Example: add rate limiting with native delegation

The host supports direct spawns only.

1. **L0** acts as L1 and briefs two L2 builders, one for middleware and
   integration tests (`rl3`) and one for API docs (`rl1`). Both briefs
   specify that excess requests return HTTP 429 with a `Retry-After` header.
2. **Middleware, round 1.** An L2 builder adds per-client limits and tests.
   L0 starts a fresh L2 critic, who scores it **7/10**. An Important finding
   shows that concurrent requests can exceed the limit.
3. **Middleware, round 2.** The builder makes counter increments atomic and
   tests simultaneous requests. A new critic scores the change **9/10**
   with no Critical or Important findings.
4. **Docs, round 1.** The L2 builder documents the header and client retry
   behavior. L0 starts a fresh L2 critic, who scores the docs **9/10** with
   no Critical or Important findings.
5. **L0** combines both tasks, runs the API tests, and reports each score
   and round count.

## Automatic add-ons

- **Usage routing.** With both providers available through T3, the workflow
  runs the [usage gate](skills/orchestrate/scripts/README.md) before each spawn
  or batch. It uses local quota records and still picks a provider when usage
  is unknown.
- **T3 Code delegation.** With the T3 delegate tool, the workflow uses the
  live model catalog and delegates nested or cross-provider tasks through
  T3. On other hosts, it uses native agents when available.
- **Task dashboard.** The manager publishes the current task card before
  workflow replies. Outside T3, the manager links a standalone card.

Edit the [model table](skills/orchestrate/references/models.md) to match
your available models. It names variants (Opus, Sonnet, Sol, Terra), and the
agent uses the newest version of each that it can find. If a tool takes only
aliases, the host decides the version. Name a version in your request to use
that one, if your host can set exact versions. Add any models you want the
skill to rule out.

## Task dashboard

Every orchestrated work request gets a task dashboard in your current thread.
The dashboard needs Node.js 22 or newer.

![Sample dashboard with task groups and a details pane](docs/dashboard-sample.png)

- **Header.** The segmented progress bar shares the project heading and
  opens the completion count. Header totals show elapsed time, known agent
  time, builder and reviewer counts, and how many tasks need you.
- **Tasks.** Each task appears once, under Needs you, Working, Others, or
  Done. Only Needs you starts expanded. On wide screens, the task list is
  beside the details pane. On phones, the list stays above a separate details
  pane when you select a task. OG marks requested work and XTR marks extra work.
- **Needs you.** Select a task to read the description and three options.
  The recommendation includes its reason. Copy an option to get a
  ready-to-send reply with the task reference and requirement.
- **Task overview.** Open the compact agent summary for team and project
  links, including recorded branch, pull request, and check links. The work
  status and branch location can change independently. Task details also show
  the request or reason, result, report, and review rounds where available.
- **Under the card:** every manager reply has four parts in order. **TLDR**
  includes any threads worth opening in T3. **Needs you** lists decisions by
  number or says “Nothing right now.” **My recommendation** and **Next steps**
  follow. Paste a copied option into the thread or answer by task number.

![Sample dashboard with a decision selected](docs/dashboard-sample-open.png)

[View the phone layout](docs/dashboard-sample-mobile.png)

The manager refreshes the card before kickoff, every review-round update and
each status, decision, handoff, blocker, callback or final reply. A newer card folds older
cards in the same thread to one line with a Show / Hide button. Tasks are never deleted, renamed, or
renumbered unless you ask, and the script refuses an update that would do so.

The task file is stored in `~/.agents/orchestrate/tasks/` on your machine.
Agent durations come from known T3 Code run records. Missing durations are
left out. Final reports also use read-only T3 Code queries. Without T3 Code, the script writes a
page for your browser:

```sh
node skills/orchestrate/scripts/dashboard.mjs render --file docs/dashboard-sample.json --standalone --open 3 --out card.html
```

The commands and the data shape are in
[dashboard.md](skills/orchestrate/references/dashboard.md). The samples use
made-up data.

## When to use it

| Approach | Fits | Trade-off |
| --- | --- | --- |
| Direct or ad hoc work | A lookup, an exploratory task, or a small fix where you say “skip orchestrate” | Low overhead with ownership and acceptance criteria decided as you go |
| Plain review loop | One builder needs repeated feedback on a single deliverable | Simple to run with coordination handled separately if the work grows |
| Orchestrate | Multiple workstreams or work that needs an independent reviewer | Clear ownership and stopping rules with more briefing and review time |

## FAQ

**Do I need both providers or T3 Code?**  
One provider is enough. The agent uses its host's native tool. If nested
spawns are unavailable, L0 can directly manage L2 builders and critics.

**How do I cap time spent on review?**  
Add `rl2` for at most two critic reviews on a task. Use `rl0` when
you want to skip the loop. Questions and single commands already skip it.

**Where do I put work instructions?**  
Put the outcome and constraints in your request. The agent can use the
[brief templates](skills/orchestrate/references/briefs.md) to pass them along.

**Does installing the skill add hooks?**  
Installing adds no hooks and changes no settings. Routing runs without hooks.
The usage gate guide shows how to add optional hooks.

## Repository layout

```text
skills/                   # Eight independently installable skills
└── orchestrate/
    ├── SKILL.md          # Workflow and automatic add-ons
    ├── agents/openai.yaml # Codex display metadata
    ├── references/     # Brief templates and editable model defaults
    └── scripts/         # Usage gate, dashboard renderer, tests, and setup guide
.claude-plugin/           # Claude Code plugin and marketplace manifests
scripts/                  # Skill validator and tests
.github/                  # CI and contribution templates
```

## Contributing and license

See [CONTRIBUTING.md](CONTRIBUTING.md) for local checks, [SECURITY.md](SECURITY.md)
for security reports, and [CHANGELOG.md](CHANGELOG.md) for release notes.

[MIT license](LICENSE). The seven companion skills are modified copies of
[tstack](https://github.com/t3dotgg/tstack), Copyright (c) 2026 Theo Browne.
Their MIT notice ships in each skill folder.
