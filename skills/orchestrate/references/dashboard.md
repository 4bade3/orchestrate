# Live dashboard

One read-only watcher thread per user request. It shows everything going on for
that request as one card with almost no words, and runs until the work is truly
over. Everything starts collapsed under a one-glance summary; every part is
clickable. Visual spec: `docs/dashboard-mockup.html` in the repository.

## Model

`scripts/dashboard.mjs` is a deterministic renderer. The watcher writes facts;
the script computes every count, the ring, elapsed time, summaries, the
pipeline, the end condition and the cadence.

```
{ title, now?, since?, rootThreadId?, final?,
  objectives: [{ id, title, short?, status, stage?, note?, links: [LINK] }],
      status: done | running | waiting | dropped | blocked | todo
  drift: { added: [{ id, title, href? }], dropped: [{ id, title, href? }] },
  where: [{ id, label, stage, branch?, href?, detail?, settled?, closed? }],
      stage: local | feature | staging | main
  needsYou: [{ id, kind, title, href?, branch?, icon? }],
      kind: approve | merge | decision | login | review | other
  team: [{ threadId, title, level, status, stage?, round?, score?, createdAt?, updatedAt?,
           elapsedMs?, model?, rounds?: [score], commits?, tests?, openFindings?, doing?,
           branch?, branchHref?, href?, links?: [LINK], children?: [team row] }],
      status: running | waiting | done | failed
  recent: [{ ts, status, title, href? }],
  prs: [{ number, url, state, ci, review, behind?, conflict?, branch? }],
      state: open | merged | closed   ci: pass | fail | running | none
      review: approved | changes | pending | none
  threads?: [t3_thread_list rows] }
LINK = { kind: thread | branch | pr | ci | url, label, href?, state? }
```

- With `threads` (the state file always has them), team rows come from the
  thread tree under `rootThreadId` created after `since`; `team` entries then
  only add facts by `threadId` (a fact's `status` is ignored there: the
  thread's own status wins). Critic titles "Critic round N · S/10" give
  each lead its round, score and rounds sparkline.
- `pipeline: { local: [...], feature: [...], ... }` is accepted as another
  way to write `where`.
- `settled: true` marks work that is meant to stay where it is (for example
  local-only files). `closed: true` marks a branch whose PR was closed.
- hrefs are kept only for `http(s)://` and `t3-thread://`; everything else is
  drawn as plain text. All text is escaped. Any href may also be a markdown
  link `[Title](url)`, the form `t3_thread_list` gives in `link`: the script
  takes the url out of it.
- A thread with `waitingForInput` adds its own Needs-you row (id
  `input:<threadId>`, links to the thread) and drops it once answered; it
  counts as user-pending, not as running work. A thread that is `idle` with
  no background tasks, thread wait or input pending counts as done.
- A row with `unpushed: true` (from `stages`: its work is in the local main
  only) adds one Needs-you row `push-main` ("Push main"); it drops out once
  no row is unpushed. `changed` lists such branches in `branches` every
  tick, so the tick after the user pushes main clears the flag even though no
  thread changed. A branch deleted while the local main is ahead of its
  remote (`git merge --no-ff x; git branch -d x`) gives way to a repo-level
  row `{id:"<repo>:<main>", branch:<main>, stage:main, unpushed:true}`, so
  "Push main" stays until main is pushed (the gone branch's own row is
  removed, never shown as Main: it may have been abandoned). If the user means
  never to push main, send `{id, "closed":true}` for each row with
  `unpushed:true`: closed rows add no "Push main" and are not re-checked, for
  the rest of the request (send `closed:false` if the user changes their mind).
  `settled` does not hide it, and `_remove` on the `push-main` Needs-you row
  alone comes back on the next render.
- Main means the work reached main once. Work merged and then reverted on
  main still shows Main; send `{id, "settled":true}` or `_remove` for it if
  it should not count. A branch whose own net change is empty (a commit and
  its revert on the branch, or only a merge of main) is not Main unless an
  own commit landed in main.
- `stages` cannot see every merge: a branch made in another clone and merged
  by fast-forward, or a remote-only branch without gh, may stay Feature. Send
  `{id, "settled":true}` for a Feature row whose work the threads say is
  merged or finished.
- A v1 snapshot (`{rootThreadId, title, since, threads}`) still renders: it
  becomes a model with the team from threads.

Card, top to bottom: hero (ring = objectives done/total, running/done counts,
elapsed clock, PR chip, ⚑ count) -> Local / Feature / Staging / Main pipeline
-> where rows -> objective strip -> Needs you -> Asked (with ＋/− drift chips)
-> Team -> Recent. Clicks: a strip segment opens its objective, the counts open
Team filtered, the ring opens Asked, the clock opens Recent, ⚑ opens Needs you,
a pipeline stop opens its rows, PR and branch chips open GitHub, thread rows
open the T3 thread. The `height` printed is the collapsed height; in T3 the
card grows when a section is opened.

## End and cadence

`render` returns `end` and `why` (what is still open). `end` is true only when:

- every objective is done or dropped by the user;
- every `where` item is on main (or settled, or its PR closed) and no PR is open;
- every agent (root included) has finished, and no review round is open;
- no PR has CI running;
- nothing is in Needs you.

`done` (the final "Done" card) needs two `end:true` renders in a row.
`cadenceMs` is 900000 (15 min) while an agent or CI runs, 3600000 (60 min)
when only the user or PR reviews are pending (a thread waiting for the user's
input, and leads that only wait on it, count as pending), 300000 (5 min) on an
`end:true` render that is not yet confirmed, so the confirming tick comes soon,
and 0 when done. When only
Needs you items remain the watcher keeps going at 60 min; it never ends early.

## Commands

All print one JSON line. `S` is the state file.

| Command | Does |
| --- | --- |
| `changed --state S --threads list.json --root R --since T --title X` | Stores thread metadata; prints `{changed, fresh, root, branches, known}`: in-scope thread ids whose `updatedAt` moved or are new, whether the root moved, the branches to re-check (not yet on main, or with `unpushed:true`; printed as `<repo>:<branch>`, which `stages` skips in any other repo), and `known = {objectives:[{id,title,status}], needsYou:[{id,title}], drift:{added:[{id,title}], dropped:[{id,title}]}}`, what the board already holds. Logs started and finished threads to Recent. |
| `merge --state S --patch patch.json` | Deep-merges facts. Lists merge by key (`id`, `threadId`, PR `url`, `where.id`); objectives, Needs you and drift fall back to the same title and get `id` = a slug of the title when none is given; `"_remove": true` deletes an item (by id, or by title); Recent is a union. `{"watched":[url]}` / `{"unwatched":[url]}` confirm PR watch calls. |
| `render --state S --out F` | Renders; prints `{out, height, done, end, why, cadenceMs, cadenceChanged, watch, unwatch, rows}`. `watch`/`unwatch` list PR urls to (un)watch; each url stays listed every render until `merge` confirms it. Add `--standalone` for a browser page, `--open` to open every section. |
| `render model.json --out F` | Renders a hand-written model (no state). |
| `stages --repo DIR --branches a,b` | Read-only git/gh: per branch, Local (uncommitted changes in its own worktree, unpushed commits, or a never-pushed branch with nothing ahead of main and no own work: one that only synced with a fast-forward or rebase, or had its commits reset away unmerged), Feature (pushed or open PR; also a pushed or remote-only branch with nothing ahead of main and no own work, such as `git switch -c x; git push -u origin x`), Staging (in `staging`/`develop`/`dev`), Main (in the default branch, local or remote, so a fast-forward or `--no-ff` merge of a never-pushed branch counts, with `unpushed:true` on the row while only the local main has it; its change already in it after a squash or rebase merge; or PR merged and the remote branch gone). A branch with nothing ahead of main and no merged PR is Main only on own-work evidence: its reflog records a commit made on it (commit, amend, cherry-pick, a real merge) that is still in its history, or, when all were reset away, one whose change landed in main (`git merge --squash x` then `git reset --hard main` on x). A branch with no own reflog commits (remote-only, or made in another clone) is Main when it was merged with a merge commit: its tip is a later parent of a merge on main's first-parent chain whose subject names the branch (`Merge branch 'x'`, `Merge pull request #N from o/x`, `Merged in x (...)`) and a local branch of that name is not newer than that merge. A fast-forward merge leaves no such trace, so such a branch stays Feature; send `settled:true` if it is done. A branch whose commits add nothing to main (a commit and its revert, or only a `--no-ff` merge of main) follows the no-work rules unless one of its own commits landed in main. The main branch itself is Local while it has uncommitted changes, else Main, with `unpushed:true` while the local main is ahead of its remote. All git calls use full refs (`refs/heads/`, `refs/remotes/`), so a tag with a branch's name is ignored. A branch gone locally and remotely with no merged PR gets `gone:true` and a `{id, branch, "_remove":true}` where row, so `merge` drops it (its old tip is unknown; merged work is already on main); while the local main is ahead of its remote, a repo-level main row with `unpushed:true` is added too, so "Push main" stays. An upstream counts as pushed only when it is the same-name remote branch, so `git worktree add -b X <path> origin/main` stays Local until it has commits. Prints `{branches, where, prs}` ready to merge. Works without gh or a remote. |
| `snapshot.json --out F [--state S]` | v1 usage, unchanged. |

## The watcher thread

It is an L2-like reader and the one allowed polling exception.

- Never spawns, never edits work, never messages other threads, never merges,
  fixes or replies on PRs. It reads and draws.
- Fresh session each tick, cheapest quick-read model row, effort low. Pass it
  to `t3_thread_launch` as `modelSelection:{instanceId, model, options:{effort:"low"}}`.
- Each tick reads only what changed: `changed` names the threads whose
  `updatedAt` moved, and only those (plus the root's new user messages) are read.
- Code facts come from read-only git/gh (`stages`), never from editing.
- PRs are watched babysit-pr style but watch-only: `watch_pull_request` so CI,
  review, conflict and merge events wake it; none of babysit-pr's action steps
  are used. Anything that needs the user goes into Needs you. At the end every
  PR is unwatched.
- Cadence: `schedule_task` interval 15 min, switched to 60 min when `render`
  says so (only when `cadenceChanged`). PR events and an L0 nudge (the single
  word `tick` sent with `t3_thread_send`) trigger extra ticks.
- Ends with the final "Done" card, unwatches every PR and deletes its schedule.
  Every reply is exactly `·`.

## L0: start it

Capture SINCE, then launch the watcher just before the first L1 spawn of a
request: `t3_thread_launch` once, title `📊 <task> dashboard`, the launch prompt
below as `message`, quick-read model, effort low. Fill every placeholder,
because the thread starts with no history:

- `<ROOT>`: your own thread id
- `<TASK>`: short task name
- `<SINCE>`: ISO time of the user's request, captured BEFORE your first spawn
- `<SCRATCH>`: a writable temp folder, the same every tick
- `<REPO>`: absolute path(s) of the repo(s) the work happens in, comma-separated
- `<skill-dir>`: absolute path of the installed skill (replace it inside the prompt too)

`<SID>` is filled by the watcher itself. After each L1 finishes, send the word
`tick` to the watcher with `t3_thread_send`. Name critic threads "Critic round
N" and retitle them "Critic round N · S/10" after each review. Skip the
watcher when nothing is spawned; never start a second one per request.

## Launch prompt

```
You are the read-only dashboard watcher for "<TASK>" (root thread <ROOT>).
Level L2: never spawn, never edit files or work, never message other threads,
never merge, fix or comment on PRs. Every reply is exactly `·`. Do now:
1. Run the TICK PROMPT below once, with <SID> left empty (do its PR watch calls,
   skip its schedule_task call and step 9).
2. SID = schedule_task({title:"dashboard:<ROOT>", schedule:{type:"interval",
   everyMs:<cadenceMs from step 1, or 900000 if it was 0>}, bindToCurrentThread:true,
   freshSession:true, prompt:<the TICK PROMPT, verbatim>}).scheduledTaskId
3. schedule_task({scheduledTaskId:SID, prompt:<the TICK PROMPT with <SID> replaced by SID>}).
4. Final reply: exactly `·`.

TICK PROMPT:
Dashboard tick for "<TASK>". Root <ROOT>. Since <SINCE>. Schedule <SID>. Repos <REPO>.
You are a read-only L2 watcher: never spawn, edit work, message threads, merge,
fix or comment on PRs. No prose. D = node <skill-dir>/scripts/dashboard.mjs
S = <SCRATCH>/state-<ROOT>.json
1) t3_thread_list({includeSubagents:true, limit:40}). If its last row has
   updatedAt >= <SINCE> and there is a next cursor, read the next page (max 3 pages).
   Write <SCRATCH>/list-<ROOT>.json = {"threads":[<ROOT>'s row and every row with
   createdAt >= <SINCE>, each with only threadId, parentThreadId, title, status,
   model, createdAt, updatedAt, link, pullRequests, settled,
   pendingBackgroundTasks, blockedOnThreadWait, waitingForInput]}. Copy values
   exactly.
2) Run: D changed --state S --threads <SCRATCH>/list-<ROOT>.json --root <ROOT>
   --since <SINCE> --title "<TASK>"   It prints {changed, fresh, root, branches,
   known}. branches: where rows not yet on main, plus rows still waiting
   for a push of main (re-checked even when no thread changed). known holds
   the objectives, needsYou and drift already on the board.
3) If changed is empty, go to step 4. Otherwise t3_thread_read each changed id
   (view "messages", limit 20, maxCharsPerItem 1500); for <ROOT> read only user
   messages newer than <SINCE>. From what you read, build a patch. Reuse the
   exact ids from known for anything already there (a new title under an old
   id updates it); send {id, "_remove":true} for a stale or duplicate
   objective, a resolved Needs-you item or a wrong drift entry.
   - objectives: each distinct thing the user asked in <ROOT> is one
     {id:"short-kebab", title:"<=6 words", short:"1 word", status, stage?, links}.
     status: done | running | waiting | blocked | todo; dropped only if the user
     dropped it. links: {kind:"thread", label:"L1", href:<that thread's link>},
     {kind:"branch", label:<branch>}, {kind:"pr", label:"#N", href:<PR url>}.
   - drift.added [{id, title}] for finished work nobody asked for;
     drift.dropped [{id, title}] for asked work that was dropped or is blocked.
   - team [{threadId, stage?, commits?, tests? (like "48 ✓"), openFindings?,
     doing? (<=2 words), branch?}] for leads you read.
   - needsYou [{id, kind, title <=8 words, href}] for anything only the user can
     do: approve, merge, decide, log in, review a PR (kind approve | merge |
     decision | login | review). href: the thread's link or the PR url. A
     thread waiting for input gets its own row; do not add one for it.
   A thread href is that thread's `link` from step 1, pasted as-is (the
   markdown form is fine). Never invent an href.
4) For each repo dir in <REPO>, with that repo's branches from step 3 plus
   every one of `branches` from step 2 (pasted as-is), even when changed was empty (skip
   only if both are empty):
   run D stages --repo <dir> --branches <b1,b2>  and put its "where" and "prs"
   into the patch. Send {id, "_remove":true} for a where row of deleted or
   abandoned work, {id, "settled":true} for local-only work meant to stay
   local or for a Feature row whose work the threads say is merged or
   finished, and {id, "closed":true} for each row with unpushed:true
   only if the user said main will not be pushed. Add recent [{ts, status,
   title <=6 words, href}] for PR merged / CI failed / review events you saw.
5) If the patch has anything: write it to <SCRATCH>/patch-<ROOT>.json and run
   D merge --state S --patch <SCRATCH>/patch-<ROOT>.json
6) Run: D render --state S --out <SCRATCH>/dash-<ROOT>.html
   It prints {out, height, done, cadenceMs, cadenceChanged, watch, unwatch}.
7) html_render({path:<out>, height:<height>, title:"<TASK>"}).
8) watch_pull_request each url in watch; unwatch_pull_request each url in unwatch.
   If any call succeeded, write <SCRATCH>/ack-<ROOT>.json = {"watched":[urls
   watched now], "unwatched":[urls unwatched now]} and run
   D merge --state S --patch <SCRATCH>/ack-<ROOT>.json  (unconfirmed urls are
   listed again next tick).
   If cadenceChanged and cadenceMs > 0: schedule_task({scheduledTaskId:"<SID>",
   schedule:{type:"interval", everyMs:<cadenceMs>}}).
9) If done is true: delete_scheduled_task({scheduledTaskId:"<SID>"}).
Final reply: exactly `·`. A later message that is just `tick`, or a PR watch
event, means: run steps 1-9 again, then reply `·`.
```

In the first tick `<SID>` is still empty; the first tick is never final
(`done` needs two ending renders in a row). Each tick adds a new card; the last
card is the current one.

## Without T3

L0 writes the model (or a patch) itself after each spawn or finish and runs:

```
node <skill-dir>/scripts/dashboard.mjs merge --state <dir>/state.json --patch patch.json
node <skill-dir>/scripts/dashboard.mjs render --state <dir>/state.json --standalone --out <dir>/<slug>.html
```

or `render model.json --standalone --out <dir>/<slug>.html` for a hand-written
model. The page refreshes every 30 s, keeps the clock live, and follows the
system light or dark theme. Tell the user the path once.
