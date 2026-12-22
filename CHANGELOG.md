# Changelog

This project follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Changed

- Live dashboard v2: a read-only watcher that shows one collapsed, clickable
  card per request: asked items with drift, a Local/Feature/Staging/Main
  pipeline, Needs you, the team with rounds and scores, and recent events.
- `dashboard.mjs` renders a documented model and adds `changed`, `merge`,
  `render` and `stages` commands, an end rule that waits until the work is on
  main and nothing needs the user, and a 15/60-minute cadence. PRs are watched
  for events, never fixed or merged. v1 snapshots still render.
- New sample (`docs/dashboard-sample.*`, `docs/dashboard-sample-open.*`) and
  the approved mockup in `docs/dashboard-mockup.html`.

## [0.2.0] - Unreleased

### Added

- Add-on C: a live dashboard thread that redraws one card of the team tree
  (status, elapsed time, model, round and score, PRs) every 3 minutes and
  stops when the team is done.
- Dependency-free `dashboard.mjs` renderer with a `--standalone` browser mode,
  tests, and a sample card in `docs/dashboard-sample.html`.

## [0.1.0] - 2026-12-20

### Added

- Manager, task lead, builder, and critic workflow with configurable review rounds.
- Brief templates and editable model defaults.
- Optional offline usage routing and T3 Code delegation.
- Claude Code marketplace, Codex metadata, and installation instructions.
- Dependency-free tests, skill validation, and CI.
