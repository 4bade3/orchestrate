# Brief templates

Fill the `<...>` parts. Keep each brief short; point to files and commits
instead of pasting them. Never put secrets in a brief.
When L0 acts as L1, it sends the L2 briefs directly. Use the L1 brief when
Add-on B or the host supports nested spawns.

## L1 (from L0)

```
Load the `orchestrate` skill (`<actual path to orchestrate/SKILL.md>`). Level: L1.
Goal: <one task, 1-3 sentences, with the user-visible outcome>
Files / repo: <abs paths, base commit or branch>
Review: <rlN, default rl-1>
Known provider blocks: <none | codex blocked until <time> | ...>
Constraints: <out of scope, no push, no deploy, etc.>
Return: result, final score, rounds run, provider blocks hit, remaining blockers.
```

## L2 builder (from L1)

```
Load the `orchestrate` skill (`<actual path to orchestrate/SKILL.md>`, sections 1 and 6). Level: L2. Do not spawn.
Goal: <the part to build>
Files: <abs paths>
Done when: <checks to run and pass>
Round <n> findings to fix (if any): <ids with verdicts and responses>
Return: what changed (paths), check results, any finding you dispute with evidence.
```

## L2 critic (from L1, one fresh spawn per round)

```
Load the `orchestrate` skill (`<actual path to orchestrate/SKILL.md>`, sections 1 and 6). Level: L2. Do not spawn. Review only; do not edit.
Goal of the work: <1-2 sentences>
What to review: <abs paths, or `git diff <base>` in <repo>>
Checks: <results; note missing or pre-failing>
Earlier rounds: <findings, builder responses, open objections>
Score the work out of 10. Rank findings Critical (goal is broken),
Important (a real problem users or callers will hit), or Minor.
Mark each earlier finding `resolved` or `still open: <reason>`.
Last step, if you can: rename your own thread to `Critic round <n> · <score>/10` (t3_thread_update).
Reply:
SCORE: <0-10>/10
C1 [Critical|Important|Minor] <where> <issue>. Fix: <suggestion>
```

## Dashboard (from L0, once per request, Add-on C)

Launch it with the prompt in [dashboard.md](dashboard.md) (title
`📊 <task> dashboard`, cheapest model, low effort). Fill ROOT, TASK, SINCE,
SCRATCH, REPO and the skill path; capture SINCE before the first spawn. Send
`tick` to it after each L1 finishes. Name critic threads "Critic round <n>"
and retitle them with the score after each review.
