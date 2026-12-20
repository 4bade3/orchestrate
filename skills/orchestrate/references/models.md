# Model and effort defaults

Edit this file to match your host's model catalog and budget. With one provider,
use only its column. These entries are starting points. Confirm which models
and effort settings your host offers before spawning.

| Job | Codex | Claude | Fallback if the named model is unavailable |
| --- | --- | --- | --- |
| Quick reads, searches, and summaries | `gpt-6.1-terra` · medium | `claude-sonnet-5-5` · medium | Smallest model · medium |
| Research, docs, and simple edits | `gpt-6.2-sol` · low | `claude-opus-5-5` · low | Mid-tier model · low |
| Implementation | `gpt-6.2-sol` · medium | `claude-opus-5-5` · medium | Mid-tier model · medium |
| Review critic or hard bug | `gpt-6.2-sol` · high | `claude-opus-5-5` · high | Strongest eligible model · high |
| L1 coordination | `gpt-6.1-terra` · medium | `claude-sonnet-5-5` · medium | Smallest model · medium |

Use the closest supported effort at or below the stated setting. If the host
cannot set effort, use its default and keep any user limits.

## Banned models

<!-- Replace the placeholder with one model or model family per bullet. Include aliases when known. -->

- *(Add banned models here.)*
