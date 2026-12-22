# Changelog

This project follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.0] - 2026-12-22

First public release (beta).

### Added

- Bundle seven helper skills, each with its upstream MIT license.
- Add-on C, a task dashboard. The manager draws one card of all tasks in the
  user's own thread when something changes, with a fixed reply format under it.
- `dashboard.mjs`, a dependency-free script that stores the tasks in one file
  per thread, checks every update, and draws the card. It refuses to drop,
  rename, or renumber a task unless the user asked.
- Task leads write standalone reports for the card and end with review rounds
  in a fenced JSON block.
- Manager, task lead, builder, and critic workflow with configurable review rounds.
- Brief templates and editable model defaults.
- Optional offline usage routing and T3 Code delegation.
- Claude Code marketplace, Codex metadata, and installation instructions.
- Dependency-free tests, skill validation, and CI.

### Changed before release

- Use orchestrate by default for changes and deliverables. Detect T3 delegation,
  usage routing, and the task dashboard when their prerequisites are available.
- Validate every bundled skill on Node.js 22 and 24.
- Fold older cards when a newer card appears in the same thread. Draw a new
  card when a change is visible to the user.
- Keep the final report visible if a later message in the same run is blank
  or still streaming.
- Group the task card into Needs you, Working, Others, Done, and Team. Show
  required decisions directly in the card and collapse reports and reviews.
- Use branch and optional push or PR progress for work location. Upgrade
  older dashboard files on read and preserve all tasks.
- Use TLDR, Needs you, My recommendation, and Next steps in every manager
  reply during a dashboard run.
- The model table names variants (Opus, Sonnet, Sol, Terra) instead of fixed
  versions. Agents use the newest version of the chosen variant, from T3 Code's
  live catalog or the host's own model list. Where a tool takes only aliases,
  the host decides the version. A dated list of ids is the last resort.
- With T3 Code, agents use `delegate_task` when the native tool takes only
  model aliases, because an alias does not set an exact version.
- Banning a model family covers every version and alias, and bans beat "newest".
