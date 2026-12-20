# Live dashboard

One thread per user request that shows the whole team as a single picture:
L0 -> L1s -> L2s, each with status, elapsed time, model, round/score and PRs.
No prose. It is an opt-in polling exception.

## Cost choices

- Cheapest quick-read row of [models.md](models.md), low effort.
- Tick every 3 minutes (`180000` ms). Each tick is a fresh session, so no
  history builds up. Timers on the card tick live between renders.
- It only reads thread metadata. It never spawns, edits or messages work.

## L0: when to start it

When you spawn the first L1 of a request, run once:
`t3_thread_launch` with the launch prompt below (title
`📊 <task> dashboard`). Fill `<ROOT>` with your own thread id and `<TASK>`
with a short task name. Skip it when nothing is spawned. Do not start a
second one for the same request.

Without T3: after each spawn or finish, write the snapshot yourself and run
`node <skill-dir>/scripts/dashboard.mjs snap.json --standalone --out <dir>/<slug>.html`
(auto-refreshes every 30 s; open it in a browser). Tell the user the path once.

## Launch prompt

```
You are the dashboard thread for team root <ROOT> ("<TASK>"). Level L2: never
spawn, never edit or message other threads. No prose in any reply.
Do now:
1. Run one tick (below).
2. schedule_task({title:"dashboard:<ROOT>", schedule:{type:"interval",everyMs:180000},
   bindToCurrentThread:true, freshSession:true, prompt:<the tick prompt, verbatim>}).
3. Reply with nothing.

TICK PROMPT:
Dashboard tick for root <ROOT> (task "<TASK>"). L2: never spawn or edit work.
No prose. 1) t3_thread_list({includeSubagents:true, allProjects:true, limit:200});
follow cursor until done. Keep root <ROOT> and every thread whose parentThreadId
chain reaches it. 2) Write {"rootThreadId":"<ROOT>","title":"<TASK>","threads":[kept
threads with threadId,parentThreadId,title,status,model,providerInstanceId,
createdAt,updatedAt,pullRequests,settled]} to <SCRATCH>/dash-<ROOT>.json.
3) Run: node <skill-dir>/scripts/dashboard.mjs <SCRATCH>/dash-<ROOT>.json --out <SCRATCH>/dash-<ROOT>.html
(prints {out,height,done}). 4) html_render({path:<out>, height:<height>, title:"<TASK>"}).
5) If done is true: list_scheduled_tasks, find the task titled "dashboard:<ROOT>",
and call delete_scheduled_task on it (or schedule_task enabled:false). Reply with nothing.
```

`<SCRATCH>` is any writable temp dir. The title lookup is how a tick finds its
own schedule id. If the root is missing from the list, render nothing and stop
the schedule.

## Snapshot

`dashboard.mjs` takes `{rootThreadId, title, now?, threads:[...]}` (the
`t3_thread_list` fields). Round and score come from titles ("Critic round 6",
"9/10"), so name L2 critics that way. Statuses: running/starting/queued ->
running, waiting -> waiting, completed -> done, failed/interrupted/cancelled ->
failed. The card is final when nothing runs or waits.
