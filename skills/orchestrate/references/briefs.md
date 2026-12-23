# Brief templates

Fill the `<...>` parts. Keep each brief short; point to files and commits
instead of pasting them. Never put secrets in a brief.
When L0 acts as L1, it sends the L2 briefs directly. Use the L1 brief when
Add-on B or the host supports nested spawns.

## One-round handoff

Use this when the host only returns a delegate's final result. L0 holds
the review loop and uses the L2 builder and L2 critic briefs below as separate
handoffs. Give both the current round number and previous findings. The critic
returns one result with its score and findings. Before the next round, L0
records that result, attaches the dashboard and sends the round update in the
user thread. The task's review mode still determines when the loop stops.

## L1 (from L0)

```
Load the `orchestrate` skill (`<actual path to orchestrate/SKILL.md>`). Level: L1.
Goal: <one task, 1-3 sentences, with the user-visible outcome>
Files / repo: <abs paths, base commit or branch>
Review: <rlN, default rl-1>
Known provider blocks: <none | codex blocked until <time> | ...>
Constraints: <out of scope, no push, no deploy, etc.>
At the end of each round, report the score, findings and next action to L0. Wait for L0's dashboard checkpoint before starting the next round. Use this full-loop brief only when the host supports that exchange.
Return a final message that stands on its own in the user's task card. In plain words, give the result first, then what changed, what you checked (including the final score, rounds run and any provider blocks), and what is left. End with the fenced JSON block shown below. Use the childThreadId returned by delegate_task, or null if unavailable.
```

```json
{
  "rounds": [
    {
      "round": 1,
      "found": "The reviewer verified the update and found no issues.",
      "built": ["Opus 5.6", null],
      "reviewed": ["Sol 6.2", null],
      "score": "9/10"
    }
  ]
}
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
Reply:
SCORE: <0-10>/10
C1 [Critical|Important|Minor] <where> <issue>. Fix: <suggestion>
THREAD: <if delegate_task started you: `printenv T3CODE_THREAD_ID`; otherwise: none>
```
