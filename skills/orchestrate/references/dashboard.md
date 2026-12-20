# Live dashboard

One thread per user request that shows the whole team as a single picture:
L0 -> L1s -> L2s, each with status, elapsed time, model, round/score and PRs.
No prose. It is an opt-in polling exception.

## Cost choices

- Cheapest quick-read row of the model table, low effort. Pass it to
  `t3_thread_launch` as `modelSelection:{instanceId, model, options:{effort:"low"}}`;
  otherwise the thread inherits your model.
- Tick every 3 minutes (`180000` ms), fresh session each tick, so no history
  builds up. Each tick reads one page (40 threads) of this project and keeps
  state in a file, so it stays small.
- It only reads thread metadata. It never spawns, edits or messages work.

## L0: start it

Capture SINCE, then launch the dashboard just before you spawn the first L1 of
a request: call `t3_thread_launch` once with the
launch prompt below as `message` and title `📊 <task> dashboard`. Fill every
placeholder, because the thread starts with no history:

- `<ROOT>`: your own thread id
- `<TASK>`: short task name
- `<SINCE>`: ISO time of the user's request, captured BEFORE your first spawn
  (only threads created after it are shown, so one long L0 thread shows one
  card per request; a later SINCE would hide the first L1)
- `<SCRATCH>`: a writable temp folder, the same every tick
- `<skill-dir>`: the absolute path of the installed skill (replace it inside the prompt too)

Skip it when nothing is spawned. Never start a second one per request. The card
is final once L0 and all its descendants have finished: after you send your
final report and your turn ends, the next tick draws "Done" and deletes the
schedule.

Name critic threads "Critic round <n>". After each review, retitle that thread
to "Critic round <n> · <score>/10" with `t3_thread_update` (action `rename`);
that is where the card reads the score.

Without T3: after each spawn or finish, write the snapshot yourself and run
`node <skill-dir>/scripts/dashboard.mjs snap.json --standalone --out <dir>/<slug>.html`
(auto-refreshes every 30 s; open it in a browser). Tell the user the path once.

## Launch prompt

```
You are the dashboard thread for team root <ROOT> ("<TASK>"). Level L2: never
spawn, never edit or message other threads. No prose in any reply. Do now:
1. Run one tick (below).
2. SID = schedule_task({title:"dashboard:<ROOT>", schedule:{type:"interval",everyMs:180000},
   bindToCurrentThread:true, freshSession:true, prompt:<the tick prompt, verbatim>}).scheduledTaskId
3. schedule_task({scheduledTaskId:SID, prompt:<the tick prompt with <SID> replaced by SID>}).
4. Final reply: exactly `·` (one dot, no words).

TICK PROMPT:
Dashboard tick. Root <ROOT>, task "<TASK>", since <SINCE>, schedule id <SID>.
L2: never spawn or edit work. No prose, no schedule lookups.
1) t3_thread_list({includeSubagents:true, limit:40}): first page only.
2) Write <SCRATCH>/new-<ROOT>.json = {"rootThreadId":"<ROOT>","title":"<TASK>","since":"<SINCE>",
"threads":[the root and every returned thread that has a parentThreadId and createdAt >= <SINCE>,
each with only threadId,parentThreadId,title,status,model,createdAt,updatedAt,pullRequests,
linkedPullRequest,pullRequestCount,openPullRequestCount,settled,pendingBackgroundTasks,
blockedOnThreadWait]}. Copy ids exactly.
3) Run: node <skill-dir>/scripts/dashboard.mjs <SCRATCH>/new-<ROOT>.json
--state <SCRATCH>/state-<ROOT>.json --out <SCRATCH>/dash-<ROOT>.html
It prints {out,height,done}; done is true only after two finished ticks in a row.
4) html_render({path:<out>, height:<height>, title:"<TASK>"}).
5) If done is true: delete_scheduled_task({scheduledTaskId:"<SID>"}).
   Final reply: exactly `·` (one dot, no words, no summary).
```

In the first-turn tick `<SID>` is still empty (step 5 cannot fire before
step 3, and the first tick is never final). Each tick adds a new card with static times; the
last card is the current one.

## Snapshot

`dashboard.mjs` takes `{rootThreadId, title, since?, now?, threads:[...]}`
(the `t3_thread_list` fields). `--state` merges threads by id across ticks.
Statuses: running/starting/queued -> running, waiting -> waiting, completed ->
done, failed/interrupted/cancelled -> failed. A lead with more than 3 finished
workers shows the latest plus one "N done" row. Height is capped at 2000 px.
