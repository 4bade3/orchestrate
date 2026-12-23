# Task dashboard

Every orchestrated work request requires a dashboard in the user's thread.
L0 records the work and publishes the current card before each workflow
reply. `scripts/dashboard.mjs` stores, checks and draws the task list.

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
  When a task enters Needs you or its decision prompt changes, provide
  `decision` with a `description`
  explaining what the decision is and how it works, and exactly three
  `options`. Each option has a `label`, an actionable `requirement`, and a
  boolean `recommended`. Give each option a distinct label and requirement.
  Exactly one is true and must include `why` explaining
  the recommendation. Write each requirement so it can be sent directly to the
  agent. Line breaks and indentation in requirements are preserved in the
  dashboard and copied reply. If a review finding prompted the decision, include
  the evidence the user needs to choose in the description.

  ```json
  { "description": "Choose a limit. Requests above it receive a retry time.", "options": [
    { "label": "Low", "requirement": "Set the limit to 100 requests per minute.", "recommended": false },
    { "label": "Medium", "requirement": "Set the limit to 500 requests per minute.", "recommended": true, "why": "It balances capacity and headroom." },
    { "label": "High", "requirement": "Set the limit to 1,000 requests per minute.", "recommended": false }
  ] }
  ```
  Legacy tasks without `decision` keep their saved details and show that options
  have not been recorded. Add the choices when the decision is next updated.
- **Location:** set `branch` and, if useful, `at` (`Local`, `Pushed`, `Merged`, `Staging`, `Production`, or
  `PR #<number>`). These fields track where the work is. Set `status`
  separately to show who or what the task is waiting on. Changing or clearing
  the branch clears its previous progress. You can send fresh progress with a
  new branch in the same update.
  After a merge, record the destination branch and set `at` to `Merged`.
  After verifying a deployment, set `at` explicitly to `Staging` or `Production`.
  Use actual git and pull request checks. Work that landed in main says `main`.
- **Older files:** loading keeps every task, converts On hold to Needs you,
  and upgrades the location where the old file provides enough information.
  A task waiting on the user with no action recorded asks them to confirm
  what should happen next. Updates using `steps` or `latest` are rejected
  with instructions.
- **Project links:** add `[label, URL]` pairs to the task's `links` list for the
  repository, branch, pull request, or checks. These appear in the task's team
  and project view. Use `sessions` for `[label, threadId]` pairs such as a lead
  thread. Use `null` when the thread id is unknown.
- **Rounds:** use L1's `rounds` list as provided. Each review records `round`,
  `found`, `score`, and `built` and `reviewed` pairs in the form
  `[model, threadId]`. The thread ids connect the review to the people and
  known run durations in the task's agent overview. When a second lead or run
  works on the same task, send the old rounds from `show`, a heading such as
  `{ "group": "Run 2" }`, then the new rounds. The list is replaced as a whole.
- **Model names** (`built`, `reviewed`, `model`, and in rounds): the short name,
  such as `Opus 5.6`, not the exact id, which does not fit the card.
- **Team:** one row per lead, matched by `thread`. `task` may list several ids
  (`"6, 8"`). The script shows time when run records are available.
- **Related threads:** `threads` lists other main threads whose agents worked
  on this project, so their time counts too.
- Use a thread id or `null` for a session. Links must be `http(s)`. Write for
  the user: plain words, no dates, no internal terms.

## What the card shows

Each task appears in one category. Needs you contains tasks waiting on the
user, Working contains Working and In review, Others contains Not started,
Blocked and Dropped, and Done contains completed tasks. Only Needs you
starts expanded. OG marks requested work and XTR marks extra work.

The header shows the project name, segmented progress bar, elapsed time,
agent time and counts, and the number of tasks waiting on the user. The bar
counts requested tasks except dropped ones. Open it for the exact completion
count, which is also available to screen readers.

Wide dashboards put the task list beside the selected task's details. On
narrow screens the same two panes stack, with the task list above the
details. Selecting a task changes the contents of the details pane.

Needs you task rows show the action required. The details show the decision
description and three options. Each Copy button copies the task reference,
selected option and requirement. Paste the reply into the thread to record
your choice.

The compact agent overview shows models by role and counts each recorded
builder or reviewer thread once. A plus sign marks a partial count when
thread IDs are missing. If every ID for a recorded role is missing, the task
shows an unknown count and the header uses a dash. Open the task's team and
project links for the full roster. The branch and its push or PR state can be
shown independently of the task's work status. Task details can also show
the next action, request or reason, result, report and review rounds. The
report shows the newest final message from the task's leads, or the last
reviewer's final message. Main threads and active runs cannot supply a
report. Trailing JSON blocks stay hidden and long reports show a shortening
note.

Agent durations and reports use indexed, read-only queries against local T3
records. The dashboard only shows recorded durations. Agent time adds up
known run durations, including work that overlaps, while elapsed time
measures time since the task list opened.

When cards from the same thread share a T3 view, older cards fold to one line
with a Show / Hide button. Folding state lives in the frame. If T3 unloads the
newer card and reloads the older one, the older card opens until it sees a newer
card again. Standalone pages stay open.

## When to do what

1. **Start.** When a request first produces or changes work, run `init` and
   add every task before the first spawn. Skip this for plain questions,
   lookups and chat. Name the project once and keep the name. Add later
   requests in the same thread to the same file.
2. **Checkpoint.** Publish at kickoff, after every completed review round,
   and before a workflow status, decision request, handoff, blocker or final
   reply. Callbacks and resumed turns follow the same rule. A task can stay
   in the same section and still need a fresh card. When simultaneous results
   share a reply, record each result and publish one card for that reply.
   - Run `set` with the current statuses, decisions, links and review results.
     For a round, append its score and findings even when more fixes remain.
   - Run `render` and call
     `html_render({path: <out>, height: <height>, title: <title>})` with its
     output. Use `html_preview` to measure the current card when available.
     Confirm the tool returned an attachment. T3 measures responsive heights
     for the attachment, including narrower phone widths.
   - Then send the update using the four parts below. For a mid-turn update,
     use a visible message in the same user thread. Continue the work after
     the update when another round or verification step remains.
   - If attachment fails, retry after correcting the error or use the fallback
     below. Saving or generating the dashboard file alone does not publish it.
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
   starting with the task number and name, using the action from its summary.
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

At every checkpoint, run `D render --standalone --out <file>.html` and put the
current file link before the four-part reply. If the file cannot be generated
or opened by the user, put a compact Markdown dashboard there with task names,
status, decisions and latest review results. State the rendering issue in
the TLDR. Keep recording progress while the renderer is unavailable.
