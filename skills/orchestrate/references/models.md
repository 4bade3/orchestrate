# Model and effort defaults

Edit this file to match your host's model catalog and budget. With one provider,
use only its column. With T3 delegation and both providers available, use
the usage gate to choose between columns. These entries are starting points. Confirm which models
and effort settings your host offers before spawning.

The table names model variants, not versions. Use the newest version of the
variant, as described in [Find the newest version](#find-the-newest-version).

| Job | Codex | Claude | Fallback if the named variant is unavailable |
| --- | --- | --- | --- |
| Quick reads, searches, and summaries | Terra · medium | Sonnet · medium | Smallest model · medium |
| Research, docs, and simple edits | Sol · low | Opus · low | Mid-tier model · low |
| Implementation | Sol · medium | Opus · medium | Mid-tier model · medium |
| Review critic or hard bug | Sol · high | Opus · high | Strongest eligible model · high |
| L1 coordination | Terra · medium | Sonnet · medium | Smallest model · medium |

Use the closest supported effort at or below the stated setting. If the host
cannot set effort, use its default and keep any user limits.

## Find the newest version

A version the user names wins, unless it is banned. If you cannot set that
version, tell the user before you spawn. Otherwise, look up each variant you
need once per thread and reuse the result.

**Pick from a list.** Keep only plain ids: `claude-<variant>-N[-M]` or
`gpt-N[.M]-<variant>`. Skip previews, dates, and any other suffix. Skip banned
models. Take the highest version, comparing number by number: 5.10 beats 5.9,
and a missing second number is 0 (`claude-<variant>-5` is 5.0).

**With T3 Code (Add-on B).** Call `orchestrator_capabilities` with
`search: "<variant>"`, such as `search: "opus"`. The default list is shortened
(see `omittedModels`), so always search. Pick only from the matching provider:
`claudeAgent` for Opus and Sonnet, `codex` for Sol and Terra. Pass only the
options listed for the model you picked. They can differ between versions.

**Without T3 Code.** Pick from the host's own model list if it has one. If the
spawn tool takes only aliases, pass the variant's alias: Claude Code's Agent
takes `opus` or `sonnet`. The host decides which version an alias means, so
report the alias, not a version. An alias cannot guarantee a version, so if
the user named one, use a tool that can set it. If any version of the variant
is banned and you cannot tell what the alias runs, treat the variant as
unavailable.

**Last resort.** Use these ids only if you can read no model list and the tool
needs an exact id. Verified in T3 Code's catalog on 2026-12-22:

- Opus: `claude-opus-5-6`
- Sonnet: `claude-sonnet-5-6`
- Sol: `gpt-6.2-sol`
- Terra: `gpt-6.1-terra`

If the host rejects the id, or a search has no plain match, treat the variant
as unavailable.

Newest applies inside one variant. Never switch variants to get a higher
version number. Use the Fallback column only when the variant is unavailable
or banned.

## Banned models

<!-- Replace the placeholder with one model or model family per bullet. Include aliases when known. -->

Banning a family covers every version and alias of it. Bans beat "newest".

- *(Add banned models here.)*
