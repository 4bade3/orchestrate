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
added. `null` clears a detail. `rounds`,
`sessions` and `links` are replaced as a whole, so send the full list.

```json
{
  "asked": [
    { "id": "1", "status": "Done", "branch": "main", "built": "Opus 5.6", "reviewed": "Sol 6.2", "score": "9/10",
      "result": "Too many requests now get a clear error.",
      "how": "The first version let some requests through, so it was reworked once.",
      "sessions": [["Lead", "<thread id>"]],
      "links": [["PR #12", "https://github.com/acme/api/pull/12"]],
      "rounds": [{ "round": 1, "found": "Two requests at once could pass the limit.",
        "built": ["Opus 5.6", "<thread id>"], "reviewed": ["Sol 6.2", "<thread id>"], "score": "7/10" }] },
    { "task": "Write the docs", "asked": "A page that explains the limits.", "status": "Working", "branch": "docs/limits", "at": "Local" }
  ],
  "extra": [{ "task": "Fix a flaky test", "why": "It blocked the checks for task 1.", "status": "Working" }],
  "team": [{ "task": "1", "name": "Limiter", "model": "Sonnet 5.6", "status": "Done", "thread": "<thread id>" }]
}
```

- **Task:** `task` (short name, about 25 characters; it cannot be
  changed later), `status`, `branch`, `built`, `reviewed`,
  `score`, `asked` (what the user wanted), or `why` for an extra task
  (required), `result`, `how`, `left`, `at`, `sessions`, `links`, `rounds`.
- **Status:** Needs you, Working, In review, Not started, Blocked, Dropped,
  Done. Use Needs you when the user has to act and Working when an agent does.
  Needs you requires `left`, a short sentence stating the user's action.
- **Location:** set `branch` and, if useful, `at` (`Local`, `Pushed`, or
  `PR #<number>`). Changing or clearing the branch clears its previous
  progress. You can send fresh progress with a new branch in the same update.
  After a merge, set the destination (`main` or `staging`) and clear `at`.
  Use actual git and pull request checks. Work that landed in main says `main`.
- **Older files:** loading keeps every task, converts On hold to Needs you,
  and upgrades the location where the old file provides enough information.
  A task waiting on the user with no action recorded asks them to confirm
  what should happen next. Updates using `steps` or `latest` are rejected
  with instructions.
- **Rounds:** L1's `rounds` list, pasted as is. When a second lead or run works
  on the same task, send the old rounds (from `show`), `{ "group": "Run 2" }` as a
  heading, then the new ones: the list is replaced as a whole.
- **Model names** (`built`, `reviewed`, `model`, and in rounds): the short name,
  such as `Opus 5.6`, not the exact id, which does not fit the card.
- **Team:** one row per lead, matched by `thread`. `task` may list several ids
  (`"6, 8"`). The script fills in the time.
- **Related threads:** `threads` lists other main threads whose agents worked
  on this project, so their time counts too.
- Use a thread id or `null` for a session. Links must be `http(s)`. Write for
  the user: plain words, no dates, no internal terms.

## What the card shows

Needs you is always visible. Working groups Working and In review. Others
groups Not started, Blocked and Dropped and appears only when it has tasks.
Working, Others, Done and Team start closed. OG marks work the user asked for
and XTR marks extra work. “Done x of n” counts asked tasks except dropped ones.

The For you line shows the required action without opening a task. In other
sections, Left to do comes first inside the task. An open row also shows the
request or reason, the result, links, and closed Report and Reviews controls
when those details are available. The Report shows the newest final message
from the task's leads, or the last reviewer's final message. Main threads and
active runs cannot supply a report. Trailing JSON blocks stay hidden and long
reports show a shortening note.

Agent time, counts and reports use indexed, read-only queries against local T3
records. The card still works when those records are unavailable.

When cards from the same thread share a T3 view, older cards fold to one line
with a Show / Hide button. Folding state lives in the frame. If T3 unloads the
newer card and reloads the older one, the older card opens until it sees a newer
card again. Standalone pages stay open.

## When to do what

1. **Start.** When a request first produces or changes work, run `init` and
   add every task before the first spawn. Skip this for plain questions,
   lookups and chat. Name the project once and keep the name. Add later
   requests in the same thread to the same file.
2. **Update.** Run `set` to record the change. Draw a new card only when
   something visible changes, such as a task moving section, a new “For you”
   item, or a PR opening or merging. A restarted lead only needs a task-file
   update. Run `render`, then
   `html_render({path: <out>, height: <height>, title: <title>})`, at most once
   per turn and near its end. No schedule and no polling.
3. **After compaction or a restart,** run `show` before anything else.
4. **PRs.** Call `watch_pull_request` for each open PR until it is merged or
   closed.
5. **Stop tracking** only when every task is Done or Dropped and its work is
   merged or meant to stay local.

If you notice that something was missed, do it. Do not show it as "missed".
Work the user did not ask for goes under `extra` with its reason.

## Reply under the card

Use exactly these four parts in every L0 reply during the run, in this order,
unless the user asks for more.

1. **TLDR** gives what happened in one to three short sentences. Include
   failures and anything material that still needs verification. When a
   sub-agent is worth opening, link its name here using the exact Markdown
   link T3 returned. Those links open in T3. Links on the card open in a browser.
2. **Needs you** lists decisions by number. Each item is one short sentence
   starting with the task number and name, in the style of the For you line.
   If there are no decisions, say “Nothing right now.”
3. **My recommendation** states what you recommend.
4. **Next steps** states what happens next.

Keep change lists, how-to tables, test counts and design details in the lead's
report. The user answers by number. Record the decision with `set` and give it
to the agent in a new brief.

> **TLDR**
>
> The limiter is merged and [Docs](t3-thread://example) is in review.
>
> **Needs you**
>
> 1. Task 3, Client limits, choose one of the three proposed limits.
>
> **My recommendation**
>
> Start with the middle limit.
>
> **Next steps**
>
> Finish the docs review and record the client limit once you choose it.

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
or keep a small Markdown task card above the reply. Keep the same four parts
under it.
