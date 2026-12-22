# Task dashboard

L0 draws one card of the whole request in the user's own thread. L0 supplies
the facts. `scripts/dashboard.mjs` stores, checks and draws them.

## Hard rule

Never delete, rename or renumber a task unless the user explicitly asks. Only
its state and details change, and new requests are added at the end. The script
refuses anything else. A dropped task stays on the card with status `Dropped`.

## Commands

In each shell call, first define
`D() { node <skill-dir>/scripts/dashboard.mjs "$@"; }`, with the installed
skill directory for `<skill-dir>`. Then run the commands below.

| Command | Does |
| --- | --- |
| `D init --project "<name>"` | Creates this thread's task file. Running it again with the same name changes nothing. |
| `D set <<'EOF'` … `EOF` | Applies an update (JSON on stdin, or a file path). Prints the ids of `added` tasks. |
| `D show` | Prints everything stored. |
| `D render` | Draws the card. Prints `{out, height, title}` for `html_render`. `--out <file>` picks the place. |
| `D render --standalone` | Draws a page for a normal browser. |
| `D remove --id 3 --user-asked` | Only when the user explicitly asked. The number is not used again. |
| `D rename --id 3 --task "<name>" --user-asked` | Same condition. `--project "<name>"` renames the project. |

- The file is `~/.agents/orchestrate/tasks/<thread id>.json`. It survives
  compaction and restarts. Change it only through `set`, and never put secrets
  in it.
- The thread id comes from the shell (`T3CODE_THREAD_ID`, else the Codex or
  Claude session id). If there is none, `init` makes one: pass it as `--thread`
  from then on. A command without it lists the known files.
- If a command says the file is damaged, do not replace it. Repair it by hand
  or ask the user.

## Update format

Send only what changed. An item with an `id` is updated, and one without is
added. `null` clears a detail. `steps` merge one by one. `rounds`,
`sessions` and `links` are replaced as a whole, so send the full list.

```json
{
  "latest": "The limiter is merged. The docs are in review.",
  "asked": [
    { "id": "1", "status": "Done", "branch": "main", "built": "Opus 5.6", "reviewed": "Sol 6.2", "score": "9/10",
      "result": "Too many requests now get a clear error.",
      "how": "The first version let some requests through, so it was reworked once.",
      "steps": { "local": ["Yes", "Tests pass"], "feature": ["Merged", "feat/limiter"],
        "pr": ["Merged", "PR #12", "https://github.com/acme/api/pull/12"], "main": ["Yes", "Checks pass"], "use": ["No", "Not deployed"] },
      "sessions": [["Lead", "<thread id>"]],
      "links": [["PR #12", "https://github.com/acme/api/pull/12"]],
      "rounds": [{ "round": 1, "found": "Two requests at once could pass the limit.",
        "built": ["Opus 5.6", "<thread id>"], "reviewed": ["Sol 6.2", "<thread id>"], "score": "7/10" }] },
    { "task": "Write the docs", "asked": "A page that explains the limits.", "status": "Working" }
  ],
  "extra": [{ "task": "Fix a flaky test", "why": "It blocked the checks for task 1.", "status": "Working" }],
  "team": [{ "task": "1", "name": "Limiter", "model": "Sonnet 5.6", "status": "Done", "thread": "<thread id>" }]
}
```

- **Task:** `task` (short name, about 25 characters; it cannot be
  changed later), `status`, `branch`, `built`, `reviewed`,
  `score`, `asked` (what the user wanted), or `why` for an extra task
  (required), `result`, `how`, `left` (what remains), `steps`, `sessions`,
  `links`, `rounds`.
- **Status:** Not started, Working, In review, Needs you, Blocked, On hold
  (the user parked it), Done, Dropped.
- **Steps:** `local`, `feature`, `pr`, `main`, `use` (in use), each
  `[state, note, link]`. State is Yes, Merged, No, Partly, Old version, Skipped
  or Not needed. An open PR is Partly. A missing step shows No. Set these from
  plain `git` and `gh` checks, not from memory.
- **Rounds:** L1's `rounds` list, pasted as is. When a second lead or run works
  on the same task, send the old rounds (from `show`), `{ "group": "Run 2" }` as a
  heading, then the new ones: the list is replaced as a whole.
- **Model names** (`built`, `reviewed`, `model`, and in rounds): the short name,
  such as `Opus 5.6`, not the exact id, which does not fit the card.
- **Team:** one row per lead, matched by `thread`. `task` may list several ids
  (`"6, 8"`). The script fills in the time.
- **Other:** `latest` is one line on the newest change. `threads` lists other
  main threads whose agents worked on this project, so their time counts too.
- Use a thread id or `null` for a session. Links must be `http(s)`. Write for
  the user: plain words, no dates, no internal terms.

Times and the agent count come from T3's local records, read-only. If they
cannot be read, the card leaves them out. "Done x of n" counts asked tasks
without the dropped ones.

## When to do what

1. **Start.** When a request first produces or changes work, run `init` and
   add every task before the first spawn. Skip this for plain questions,
   lookups and chat. Name the project once and keep the name. Add later
   requests in the same thread to the same file.
2. **Update.** When a task's state changes (work started, a lead finished, a PR
   or CI event, a user decision), run `set`, then `render`, then
   `html_render({path: <out>, height: <height>, title: <title>})`, at most once
   per turn and near its end. No schedule and no polling. Nothing changed
   means no new card.
3. **After compaction or a restart,** run `show` before anything else.
4. **PRs.** Call `watch_pull_request` for each open PR until it is merged or
   closed.
5. **Stop tracking** only when every task is Done or Dropped and its work is
   merged or meant to stay local.

If you notice that something was missed, do it. Do not show it as "missed".
Work the user did not ask for goes under `extra` with its reason.

## Reply under the card

Leave out empty parts, and never repeat the card in prose.

1. **What changed,** short.
2. **Open in T3:** only sessions that are running or need the user, as the
   markdown `link` T3 returns, such as `[Limiter](t3-thread://...)`. These links
   work in the reply and never in the card.
3. **Needs you:** a numbered list. Each item is one plain sentence with enough
   background to answer it, and names its task number.
4. **Your recommendation and the next step.**

> The limiter is merged, and the docs are in review.
>
> **Open in T3:** [Docs](t3-thread://...)
>
> **Needs you**
> 1. Task 1: the new limit is ready but not live, and turning it on may slow
>    two large customers. Should I deploy it today?
>
> I recommend deploying today, because the limit can be raised in one step.
> Next, I'll finish the docs review.

The user answers by number. Record the decision with `set`, then pass it on in
a new brief to the agent that needs it. Never message a `childThreadId`.

## Thread ids for the Reviews table

- L0 takes each lead's id, for `sessions` and `team`, from the `childThreadId`
  that `delegate_task` returned.
- L1 takes each builder's and critic's id from the `childThreadId` that
  `delegate_task` returned.
- An agent started by `delegate_task` can print its own id with
  `printenv T3CODE_THREAD_ID`. Critics report theirs in their reply.
- A native sub-agent shares its parent's shell, so that command prints the
  parent's id. Use its row in `t3_thread_list` (`includeSubagents: true`), or
  `null` if it is not there.

## Without T3

Run `D render --standalone --out <file>.html` and give the user the path once,
or keep a small markdown table (#, task, status, score) in the reply. The rest
stays the same, without T3 links.
