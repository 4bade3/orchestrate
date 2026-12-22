# Orchestrate

Give an agent team clear ownership, fresh reviews, and a shared definition of done.

[![MIT license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![skills.sh](https://img.shields.io/badge/skills.sh-orchestrate-222)](https://skills.sh/4bade3/orchestrate/orchestrate)
[![Claude Code](https://img.shields.io/badge/Claude_Code-supported-D97757)](#install)
[![Codex](https://img.shields.io/badge/Codex-supported-2457D6)](#install)
[![CI](https://img.shields.io/github/actions/workflow/status/4bade3/orchestrate/ci.yml?branch=main&label=CI)](https://github.com/4bade3/orchestrate/actions/workflows/ci.yml)
[![GitHub stars](https://img.shields.io/github/stars/4bade3/orchestrate)](https://github.com/4bade3/orchestrate/stargazers)

CI and stars badges render once the repository is public and GitHub has workflow data.

## Install

The [skills.sh CLI](https://github.com/vercel-labs/skills#readme) requires
Node.js 22.20 or later. Run `npx skills add` from the target project to install
there by default. Add `-g` for a user-wide install.

| Host | Install | Verify |
| --- | --- | --- |
| skills.sh CLI | Run `npx skills add 4bade3/orchestrate` and select your agent. | Run `npx skills list` from the project and look for `orchestrate`. For a user-wide install, run `npx skills list -g`. |
| Claude Code | In Claude Code, run `/plugin marketplace add 4bade3/orchestrate`, then `/plugin install orchestrate@orchestrate`. | Start a new session and check that `/orchestrate:orchestrate` appears in the slash-command menu. |
| Codex | Run `npx skills add 4bade3/orchestrate -a codex`. | Start a new session in the project, type `$`, and look for `orchestrate` in the skill picker. |

For a manual Codex installation, clone the repository and copy the whole skill
into your user skills directory. Use an unused destination or review your
existing copy before updating it.

```sh
git clone https://github.com/4bade3/orchestrate && cd orchestrate
mkdir -p ~/.agents/skills
cp -R skills/orchestrate ~/.agents/skills/
```

Invoke the skill with `/orchestrate:orchestrate` in Claude Code or `$orchestrate`
in Codex. You can also ask your agent directly.

> Use orchestrate to add rate limiting to the public API. Use rl3 for the
> middleware and rl1 for the documentation.

The core workflow runs on one provider using its native agent tool. If the
host cannot spawn agents, it performs the work and checks itself. The report
records whether a fresh critic reviewed the result. No Node.js setup is
needed to read the skill. The optional usage gate needs Node.js 22 or newer.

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

Use L0 → L1 only with Add-on B or a host known to support nested spawns. Otherwise, L0 acts as L1 and starts L2 builders and fresh L2 critics directly.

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

## Optional add-ons

- **A · Usage routing.** Ask the agent to enable Add-on A for the task. The
  script uses local quota records to recommend Claude or Codex and split
  parallel batches. Run it before each spawn or batch. The
  [usage gate guide](skills/orchestrate/scripts/README.md) explains the input
  records, routing rule, and optional hooks.
- **B · T3 Code delegation.** Ask the agent to enable Add-on B when your
  host exposes T3 delegation. The agent finds the newest version of each
  model variant in the live catalog. It uses T3 for nested or cross-provider
  delegation and when the native tool cannot set the exact model or effort,
  as described in the
  [skill](skills/orchestrate/SKILL.md#add-on-b-t3-code-delegation).
  Use both add-ons if you want T3 to carry out usage-based provider choices.

- **C · Live dashboard.** With Add-on B, ask for the dashboard. L0 starts a
  cheap, read-only watcher thread that shows the whole request as one card,
  every 15 minutes while work runs and every 60 minutes while it waits on you.
  See [Live dashboard](#live-dashboard).

Edit the [model table](skills/orchestrate/references/models.md) to match
your available models. It names variants (Opus, Sonnet, Sol, Terra), and the
agent uses the newest version of each that it can find. If a tool takes only
aliases, the host decides the version. Name a version in your request to use
that one, if your host can set exact versions. Add any models you want the
skill to rule out.

## Live dashboard

Add-on C starts one read-only watcher thread per request. It reads only the
threads that changed since its last tick, checks branches and PRs with
read-only git and gh, and draws one card. Everything starts collapsed under a
one-glance summary:

- **Hero:** a ring of asked items done, running and done agent counts, the
  elapsed clock, a PR chip with CI state, and a ⚑ count of things that need you.
- **Pipeline:** Local -> Feature -> Staging -> Main, with a count at each stop.
- **Asked:** each thing you asked, with status and links, plus drift chips:
  "＋" for work done but not asked, "−" for asked work that was dropped or blocked.
- **Needs you, Team, Recent:** approvals and decisions only you can make (a
  thread waiting for your answer shows up here on its own, and so does "Push
  main" when work is merged only into your local main, until you push it or
  say you will not); leads and their
  builders and critics with rounds, scores, commits and tests; a short event log.

Every part is clickable: strip segments, counts, ring, clock, ⚑, pipeline
stops, PR and branch chips, and thread rows. The watcher ticks every 15 minutes
while agents or CI run and every 60 minutes while only you or PR reviews are
pending. It watches the PRs for events but never fixes or merges anything. It
ends with a "Done" card only when everything asked is done or dropped, the work
is on main, no agent or CI is running and nothing needs you.

![Sample dashboard card, collapsed](docs/dashboard-sample.png)

![Sample dashboard card with every section open](docs/dashboard-sample-open.png)

[Open the sample](docs/dashboard-sample.html) (browser build, follows your
light or dark theme) or the [approved mockup](docs/dashboard-mockup.html).
In T3 the card uses the app theme and grows when you open a section; only the
newest card in the thread is current.

The renderer is a dependency-free script with small commands:

```sh
D=skills/orchestrate/scripts/dashboard.mjs
node $D changed --state s.json --threads list.json --root <id> --since <iso>  # which threads moved
node $D merge   --state s.json --patch patch.json                          # add facts
node $D stages  --repo . --branches feat/a,feat/b                          # Local/Feature/Staging/Main
node $D render  --state s.json --out card.html                             # draw; prints end, why, cadence
node $D render  model.json --standalone --out card.html                    # without T3
```

`--standalone` adds a page background, a live clock and a 30-second refresh.
The model, end rule and the watcher's prompts are in
[dashboard.md](skills/orchestrate/references/dashboard.md).

## When to use it

| Approach | Fits | Trade-off |
| --- | --- | --- |
| Direct or ad hoc work | A small fix, a lookup, or an exploratory task | Low overhead with ownership and acceptance criteria decided as you go |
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
The skill and Claude plugin install without hooks. The usage gate guide
shows how to add hooks if you enable usage routing.

## Repository layout

```text
skills/orchestrate/
├── SKILL.md              # Workflow and optional add-ons
├── agents/openai.yaml    # Codex display metadata
├── references/           # Brief templates and editable model defaults
└── scripts/              # Usage gate, dashboard renderer, tests, and setup guide
.claude-plugin/           # Claude Code plugin and marketplace manifests
scripts/                  # Skill validator and tests
docs/research.md          # Sourced notes on skill repo layouts and registration
.github/                  # CI and contribution templates
```

## Contributing and license

See [CONTRIBUTING.md](CONTRIBUTING.md) for local checks, [SECURITY.md](SECURITY.md)
for security reports, and [CHANGELOG.md](CHANGELOG.md) for release notes.

[MIT license](LICENSE).
