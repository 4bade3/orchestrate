# Changelog

This project follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and [Semantic Versioning](https://semver.org/).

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
