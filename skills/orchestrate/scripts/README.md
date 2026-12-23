# Scripts

- `usage-gate.mjs` picks a provider by usage (Add-on A). See below.
- `dashboard.mjs` stores, checks, and draws the required task card. Publish
  it before checkpoint replies in T3 or link the standalone card elsewhere. See
  [dashboard.md](../references/dashboard.md) for its commands and data shape.
  Older task files are upgraded when read. New updates use `branch` and
  optional `at` independently of task status. Use `links`, `sessions`, and
  `rounds` to populate the task's team and project view. The renderer uses
  indexed, read-only T3 lookups for known durations and final reports. In T3, embedded cards
  fold when they see a newer card from the same thread.
  It needs Node.js 22 or newer and has no dependencies. Agent time and count
  need `node:sqlite` and T3 Code's local records, and are left out without them.

# Usage gate

The usage gate routes work between Claude and Codex using local quota
records. It needs Node.js 22 or newer and uses only built-in modules. It runs
offline and reads no credentials. The workflow runs it automatically when
T3 can delegate to both providers. Unknown usage leaves both eligible unless
a known limit blocks one.

## Run before choosing a provider

Replace `<path>` with the absolute path to the installed skill's `scripts`
directory.

```sh
node <path>/usage-gate.mjs
node <path>/usage-gate.mjs --prefer=claude
```

Use the first command for a Claude session and the second for a Codex
session. The preferred provider wins when both have the same score or both
scores are unknown and neither is blocked.

The script prints one JSON line, including when the skill is installed via a
symlink. The `codex` and `claude` objects include
`windows`, `usedPct` and `resetsAt` for the fullest window, and
`remainingPct` and `hoursToReset` for weekly usage. They also include
`urgency`, `blocked`, and `source`. A null reading means unknown.

1. A five-hour window at 90% or more, a weekly window at 98% or more, or a
   recent Claude rejection blocks a provider. A rejection without a reset
   blocks without supplying a quota reading for that window. Known limits
   take precedence over missing or invalid readings.
2. For each unblocked provider with weekly data, urgency equals weekly
   percentage remaining divided by the hours until reset (at least one).
   Higher urgency means more unused quota per hour before reset.
3. `recommend` picks the unblocked provider with the highest urgency, then
   follows the preferred side on ties. A scored provider comes before an
   unscored one. If both are blocked, it returns null.
4. `shares` divides a parallel batch in proportion to urgency if both
   providers are eligible and scored. Otherwise all slots go to
   `recommend`, or neither provider gets any slots if both are blocked.
   Round only when converting shares into whole slots.

Honor a real limit error even if a recent sample looks healthy. Keep the
rejecting provider out of the batch until it resets or the task ends.

## Data sources

- **Codex** reads `token_count` events with `payload.rate_limits` in
  `~/.codex/sessions/**/*.jsonl`. A window of six hours or less is classified
  as `five_hour`. Longer windows are classified as `weekly`. The newest
  matching record wins.
- **Claude** reads incoming, decoded Claude Agent SDK `rate_limit_event`
  records from T3 provider logs at `~/.t3/userdata/logs/provider/events.*.log`,
  or bare events from Claude project logs at `~/.claude/projects/**/*.jsonl`.
  It uses subscription-wide `five_hour` and `seven_day` windows and keeps the
  newest reading for each.

Samples must be at most six hours old. Quota readings need a future reset.
A Claude rejection without a reset can block until it ages out or a newer
sample for the same window supersedes it.

The reader processes the last 1 MiB of each of the 128 newest files per
provider. Each provider's sources share that cap. The reader skips hidden
directories and symlinked entries and reads transcript text without printing
it. Different host versions may expose different usage records. Check
`source` if a reading is unknown.

## Optional hooks

Installation adds no hooks and changes no settings. Routing works without hooks.
Both hooks attach the gate result as tool context. Keep running the plain gate
before picking a target. The hook does not authorize, block, or reroute a
pending call. Tool wrappers can also bypass the matcher.

For Claude Code, merge this `PreToolUse` entry into your chosen hooks
configuration. For Codex, the TOML example uses the same matcher. Review
and trust the hook in the Codex `/hooks` menu when prompted.

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "^(Agent|Task|spawn_agent|mcp__t3[-_]code__delegate_task)$",
        "hooks": [
          {
            "type": "command",
            "command": "node <path>/usage-gate.mjs --hook",
            "timeout": 10
          }
        ]
      }
    ]
  }
}
```

```toml
[[hooks.PreToolUse]]
matcher = "^(Agent|Task|spawn_agent|mcp__t3[-_]code__delegate_task)$"

[[hooks.PreToolUse.hooks]]
type = "command"
command = "node <path>/usage-gate.mjs --hook --prefer=claude"
timeout = 10
```

Replace the placeholder before loading either configuration. If the path has
spaces, quote the script path inside the command string. See the
[Claude Code hooks reference](https://code.claude.com/docs/en/hooks) and
[Codex hooks reference](https://developers.openai.com/codex/hooks).

## Test

From the repository root:

```sh
node --test "skills/orchestrate/scripts/*.test.mjs"
```

The dashboard tests use a temporary home folder and a small made-up database.
The usage gate tests use temporary fixtures for routing, stale or rejected samples,
log parsing, symlink handling, and hook output.
