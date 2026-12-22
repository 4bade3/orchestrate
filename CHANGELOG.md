# Changelog

This project follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Changed

- The model table names variants (Opus, Sonnet, Sol, Terra) instead of fixed
  versions. Agents use the newest version of the chosen variant, from T3 Code's
  live catalog or the host's own model list. Where a tool takes only aliases,
  the host decides the version. A dated list of ids is the last resort.
- With T3 Code, agents use `delegate_task` when the native tool takes only
  model aliases, because an alias does not set an exact version.
- Banning a model family covers every version and alias, and bans beat "newest".

## [0.1.0] - 2026-12-20

### Added

- Manager, task lead, builder, and critic workflow with configurable review rounds.
- Brief templates and editable model defaults.
- Optional offline usage routing and T3 Code delegation.
- Claude Code marketplace, Codex metadata, and installation instructions.
- Dependency-free tests, skill validation, and CI.
