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

### Fixed

- Dashboard thread links work with the markdown `link` that `t3_thread_list`
  returns (`[Title](t3-thread://...)`); unsafe urls are still dropped.
- `changed` prints the objectives, Needs-you items and drift already on the
  board, so each fresh watcher session reuses their ids instead of adding
  copies; `_remove` works for all three.
- A thread waiting for your input adds its own Needs-you row and keeps the
  watcher at the 60-minute cadence.
- `stages` counts squash-merged branches and merged PRs with a deleted branch as
  Main, and a new branch with no commits as Local. A never-pushed branch merged
  locally (fast-forward or `--no-ff`) is Main, judged by the commits its
  reflog records as its own and the local main; a branch that only synced to
  main (fast-forward, rebase) or had its commit reset away stays Local; a
  branch deleted without a merged PR leaves the board.
- `stages` checks each branch's own worktree for uncommitted changes, and a
  worktree branch started from `origin/main` stays Local until it has commits.
- A branch merged only into the local main shows as Main with a "Push main"
  Needs-you row until main is pushed; `changed` keeps re-checking it, so the
  row clears on the tick after the push even when no thread changed.
- A branch pushed before it had commits, or only on the remote at main's tip,
  shows as Feature instead of Main. Work that landed in main and was then
  reset away on its branch (squash then `reset --hard main`, or reset to an
  already merged commit) counts as Main instead of staying Local.
- `stages` uses full refs, so a tag named like a branch or like main cannot
  change a stage.
- Deleting a branch after merging it into the unpushed local main no longer
  drops "Push main": a repo-level main row keeps it until main is pushed.
- Without gh, a branch merged with a merge commit (remote-only, or made in
  another clone) shows as Main when a merge on main's first-parent chain names
  it; a fast-forwarded one stays Feature, and the watcher settles Feature rows
  the threads call merged or finished.
- A never-pushed branch whose net change is empty (commit then revert, or only
  a merge of main) no longer shows as Main.
- Documented how to drop "Push main" for good when main is never pushed:
  `closed` on the unpushed rows.
- Uncommitted changes on the main branch itself show as Local, not Main.
- Merge-commit evidence needs the exact branch name and a branch that is not
  newer than the merge, so `x` never matches `feat/x` and a reused name with no
  new commit is not Main.
- `changed` prints branches as `<repo>:<branch>` and `stages` skips other
  repos' entries, so one repo's branches cannot add "Push main" in another.
- A watcher fact's `status` no longer overrides the thread's own status.
- An `idle` thread with nothing pending counts as done.
- The first ending render asks for a 5-minute tick, so the Done card is
  confirmed soon instead of after a full interval.
- PR watch and unwatch calls stay listed until the watcher confirms them.
- The Asked mini bar keeps a fixed segment width.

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
