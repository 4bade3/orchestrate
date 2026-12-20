# Research: how agent-skill repos are laid out and registered

Date of research: 2026-12-20. Every claim has its source inline. Anything not checked against a source is marked **UNVERIFIED**.

## 1. Layout: `skills/<name>/SKILL.md` or a root `SKILL.md`

**How `npx skills add owner/repo` finds skills.** The skills CLI looks in these places ([creating-skills.md](https://github.com/vercel-labs/skills/blob/main/docs/creating-skills.md)):

- The repo root, if it holds a `SKILL.md`.
- `skills/`, `skills/.curated/`, `skills/.experimental/`, `skills/.system/`, plus many agent folders such as `.agents/skills/` and `.claude/skills/`.
- It walks each of those folders up to 3 levels deep. That covers `skills/<name>/SKILL.md` and category layouts such as `skills/<category>/<name>/SKILL.md`.
- A shallower `SKILL.md` hides deeper ones. So a root `SKILL.md` hides everything under `skills/`.
- If the standard places hold no skills, it falls back to a recursive search. `--full-depth` searches outside these folders.
- It also reads the skills listed in `.claude-plugin/marketplace.json` or `.claude-plugin/plugin.json`. Those paths resolve at the depth they are written, with no 3-level cap.
- A root `skills.sh.json` can add extra search folders (`"paths": ["./tools/skills"]`). Each path must start with `./`. If two skills share a name, the first match wins.

**What popular repos do:**

| Repo | Layout | Source |
| --- | --- | --- |
| anthropics/skills | `skills/<name>/SKILL.md`, plus `.claude-plugin/marketplace.json`, `spec/`, `template/` | [repo](https://github.com/anthropics/skills) |
| vercel-labs/agent-skills | `skills/<name>/SKILL.md` (zips sit beside some of them), plus `skills.sh.json`, `AGENTS.md`, `CLAUDE.md` | [repo](https://github.com/vercel-labs/agent-skills) |
| vercel-labs/skills (the CLI) | has a `skills/` folder in the CLI repo | [repo](https://github.com/vercel-labs/skills) |
| openai/skills | `skills/.curated/<name>/SKILL.md` with `agents/openai.yaml` | [repo](https://github.com/openai/skills/tree/main/skills/.curated/pdf) |
| geekjourneyx/md2wechat-skill (single skill, about 3.9k stars) | `skills/md2wechat/` plus `.claude-plugin/marketplace.json` with `"source": "./"` | [repo](https://github.com/geekjourneyx/md2wechat-skill) |
| bergside/awesome-design-skills (about 4.1k stars) | `skills/` plus `LICENSE`, `README.md` | [repo](https://github.com/bergside/awesome-design-skills) |

**Which is safest for `npx skills add`:** use `skills/<name>/SKILL.md`. It is one of the CLI's standard search folders ([creating-skills.md](https://github.com/vercel-labs/skills/blob/main/docs/creating-skills.md)). It is the default skills folder for a Claude Code plugin ([plugins reference, Standard layout](https://code.claude.com/docs/en/plugins-reference.md)). Every large repo above uses it. A root `SKILL.md` also works with both tools ([creating-skills.md](https://github.com/vercel-labs/skills/blob/main/docs/creating-skills.md); [plugins reference](https://code.claude.com/docs/en/plugins-reference.md): "A plugin with `SKILL.md` at its root, no `skills/`, and no `skills` key loads as a single skill"). But it hides any nested skills and leaves no room to add a second skill.

Install commands ([skills README](https://github.com/vercel-labs/skills#readme)):

```bash
npx skills add 4bade3/orchestrate                      # project install (the default)
npx skills add 4bade3/orchestrate -g                   # user-wide install
npx skills add 4bade3/orchestrate --skill orchestrate -a claude-code
```

The README says the CLI needs Node.js 22.20 or later. It records project installs in `skills-lock.json` and installs them into `.agents/skills/<name>` ([skills README](https://github.com/vercel-labs/skills#readme)).

**skills.sh leaderboard and telemetry.**
- skills.sh shows a "Skills Leaderboard" ranked by installs, with "All Time", "Trending (24h)" and "Hot" views ([skills.sh](https://skills.sh), fetched 2026-12-20).
- The CLI sends anonymous telemetry. For GitHub sources it sends the repo and skill names only after GitHub confirms the repo is public. `DISABLE_TELEMETRY=1` or `DO_NOT_TRACK=1` turns it off ([troubleshooting.md](https://github.com/vercel-labs/skills/blob/main/docs/troubleshooting.md#telemetry)).
- So a public repo seems to get on the board once people run `npx skills add` on it. **UNVERIFIED:** whether a minimum install count applies, and how often the board refreshes. No source documents either.
- `skills.sh.json` can also sort a repo's skills into groups (`groupings`, `notGrouped`) for its skills.sh page ([vercel-labs/agent-skills skills.sh.json](https://github.com/vercel-labs/agent-skills/blob/main/skills.sh.json)). **UNVERIFIED:** how skills.sh renders these groups.

## 2. Claude Code plugin marketplace

**marketplace.json** goes at `.claude-plugin/marketplace.json`. Sources: [marketplace docs](https://code.claude.com/docs/en/plugin-marketplaces.md), [marketplace reference](https://code.claude.com/docs/en/plugins/marketplace-reference.md).

- Required at the top level: `name`, `owner` (an object whose `name` is required; `email` and `url` are optional), and `plugins` (an array).
- Optional at the top level: `description` and `metadata.pluginRoot`.
- Marketplace `name` rules: letters, digits, `.`, `_` and `-`; it starts with a letter or digit; no `..`. Some names are reserved, such as `agent-skills`, `anthropic-agent-skills`, names starting with `claudeai-`, and other spellings of reserved names.
- Each plugin entry requires `name` and `source`. Common optional fields are `description`, `version`, `author`, `homepage`, `repository`, `license`, `keywords`, `strict` and `skills`.
- `source` can be a relative path starting with `./` (or `"."` for the root), a `github` object (`{"source":"github","repo":"owner/repo"}`), or a `git-subdir` object.
- Relative paths resolve from the marketplace root, which is the folder that holds `.claude-plugin/`. A path that uses `..` fails validation.
- Keep the entry `name` the same as the `name` in `plugin.json`. The entry name is the install id. The manifest name is the prefix on the plugin's skills.

**How an entry points at skills** ([plugins reference](https://code.claude.com/docs/en/plugins-reference.md#marketplace-entries-and-the-manifest)):
- If the entry's `source` is the marketplace root and the entry lists `skills` folders, only those folders load. That is the pattern anthropics/skills uses: `"source": "./"`, `"strict": false`, `"skills": ["./skills/xlsx", ...]` ([marketplace.json](https://github.com/anthropics/skills/blob/main/.claude-plugin/marketplace.json)).
- `strict` defaults to `true`. If the plugin has a `plugin.json` and `strict` is `false`, any component field on the entry (such as `skills`) is a conflict, and the plugin fails to load.
- If there is no `plugin.json`, the entry is the manifest, whatever `strict` says.

**plugin.json** goes at `<plugin root>/.claude-plugin/plugin.json`. It is optional. Without it, Claude Code loads components from the default folders (`skills/`, `commands/`, `agents/`, `hooks/hooks.json`, and so on) ([plugins reference](https://code.claude.com/docs/en/plugins-reference.md)).
- `name` is the only required field. Use kebab-case, with no spaces, `@`, `:` or path separators.
- Validation fails names that pass as Anthropic's own, such as names starting with `claude-` or `anthropic-`. It warns when `claude` appears as a whole word anywhere in the name.
- Optional fields include `version`, `description`, `author` (where `name` is required), `homepage`, `repository`, `license`, `keywords` and `skills`. `skills` adds to the default `skills/` scan.
- Setting `version` keeps users on that version until you change it.

**Install flow:**
1. In the shell, run `claude plugin marketplace add <owner>/<repo>`. Then run `claude plugin install <entry-name>@<marketplace-name>` ([marketplace docs](https://code.claude.com/docs/en/plugin-marketplaces.md#host-your-marketplace)).
2. In a session, use `/plugin marketplace add anthropics/skills`, then `/plugin install document-skills@anthropic-agent-skills` ([anthropics/skills README](https://github.com/anthropics/skills#readme)).
3. Check your files first with `claude plugin validate .` ([marketplace docs](https://code.claude.com/docs/en/plugin-marketplaces.md)).
4. Plugin skills run as `/<plugin-name>:<skill-name>` ([marketplace docs](https://code.claude.com/docs/en/plugin-marketplaces.md)).

## 3. Codex: `agents/openai.yaml` and how Codex finds skills

Source for this section: [Codex skills docs](https://developers.openai.com/codex/skills.md).

**Where Codex finds skills:**
- `.agents/skills` in each folder from the current working directory up to the repo root.
- `$HOME/.agents/skills` for the user.
- `/etc/codex/skills` for admins.
- System skills bundled with Codex, which include `skill-creator` and `skill-installer`.
- Codex follows symlinked skill folders. If two skills share a `name`, Codex does not merge them, and both can show up.

**`$skill-installer`** installs curated skills (for example `$skill-installer linear`). You can also ask it to download skills from other repos. For wider sharing, OpenAI suggests packaging skills as plugins.

**Invoking a skill:** use `/skills`, or type `$` to mention a skill. Since Codex CLI 0.176.0, the first skill list the model sees holds names and locations only, without descriptions. So the skill's name should say what the task is.

**`agents/openai.yaml`** lives inside the skill folder (`<skill>/agents/openai.yaml`) and is optional. Its fields:

```yaml
interface:
  display_name: "..."
  short_description: "..."
  icon_small: "./assets/small-logo.svg"
  icon_large: "./assets/large-logo.png"
  brand_color: "#3B82F6"
  default_prompt: "..."
policy:
  allow_implicit_invocation: true   # default true; false = explicit $skill only
dependencies:
  tools:
    - type: "mcp"
      value: "..."
      description: "..."
      transport: "streamable_http"
      url: "https://..."
```

The real file in openai/skills sets only `interface.display_name`, `short_description`, `icon_large` and `default_prompt` ([openai/skills pdf](https://github.com/openai/skills/tree/main/skills/.curated/pdf)).

## 4. SKILL.md frontmatter rules

**Agent Skills spec** ([agentskills.io/specification](https://agentskills.io/specification)):
- `name` is required. It has 1 to 64 characters: lowercase `a-z`, `0-9` and `-`. It cannot start or end with `-`, cannot contain `--`, and **must match the parent folder name**.
- `description` is required. It has 1 to 1024 characters and should say what the skill does and when to use it.
- Optional fields: `license`; `compatibility` (up to 500 characters); `metadata` (a map of string keys to string values); `allowed-tools` (a space-separated list, experimental).

**Skills CLI** requires `name` and `description`. It reads `metadata.internal: true` to hide a skill unless `INSTALL_INTERNAL_SKILLS=1` is set ([creating-skills.md](https://github.com/vercel-labs/skills/blob/main/docs/creating-skills.md)).

**Codex** requires `name` and `description` ([Codex skills docs](https://developers.openai.com/codex/skills.md)).

**Claude Code** ([skills docs](https://code.claude.com/docs/en/skills.md)):
- `name` is optional and defaults to the folder name. `description` is recommended.
- `description` and `when_to_use` together are cut at 1,536 characters in the skill list.
- Extra optional fields include `when_to_use`, `argument-hint`, `disable-model-invocation`, `user-invocable`, `allowed-tools`, `model` and `compatibility`.

**Safe common rule:** set both `name` and `description`. Keep `name` equal to the folder name. Keep `description` at 1024 characters or fewer, with the main use case first. Add Claude-only fields only if you need them.

## 5. README patterns and badges

The skills CLI README uses these badges ([README source](https://github.com/vercel-labs/skills/blob/main/README.md)):

- License: `https://img.shields.io/github/license/<owner>/<repo>.svg`
- npm version: `https://img.shields.io/npm/v/<pkg>.svg`
- npm downloads: `https://img.shields.io/npm/dm/<pkg>.svg`
- skills.sh: `https://skills.sh/b/<owner>/<repo>` (with an optional `?style=for-the-badge`), linking to `https://skills.sh/<owner>/<repo>`. This returned `image/svg+xml` when checked on 2026-12-20, after a redirect to `www.skills.sh` ([badge](https://skills.sh/b/vercel-labs/skills)).
- Style: `?style=for-the-badge&labelColor=000000`.

Generic shields.io patterns ([shields.io](https://shields.io/badges)):
- **CI:** `https://img.shields.io/github/actions/workflow/status/<owner>/<repo>/<file>.yml?branch=main`. **UNVERIFIED** in a skill repo, because none of the repos checked uses it.
- **Static badges:** `https://img.shields.io/badge/<label>-<message>-<color>`.
- A "Claude Code" or "Codex" badge is a static badge, for example `https://img.shields.io/badge/Claude%20Code-plugin-D97757` and `https://img.shields.io/badge/Codex-skill-000000`. **UNVERIFIED:** I found no official Claude Code or Codex badge, and none of the repos checked uses one.

README patterns seen in these repos:
- A one-line pitch.
- An install block for each agent: `npx skills add ...`, `/plugin marketplace add ...` plus `/plugin install ...`, and Codex.
- A list of skills.
- A license section.

Sources: [anthropics/skills README](https://github.com/anthropics/skills#readme), [skills README](https://github.com/vercel-labs/skills#readme).

## 6. Recommended repo files

From the repos checked:
- `LICENSE`, used by vercel-labs/skills, bergside/awesome-design-skills and md2wechat.
- `README.md`, used by all of them.
- `AGENTS.md`, used by vercel-labs/agent-skills and md2wechat.
- `.claude-plugin/marketplace.json`, used by anthropics/skills and md2wechat.
- `skills.sh.json`, which is optional and used by vercel-labs/agent-skills.
- `.github/` for CI, used by vercel-labs/agent-skills and md2wechat.

Do not put a `CLAUDE.md` at the plugin root. Claude Code does not load it as context, and `claude plugin validate` warns about it ([plugins reference](https://code.claude.com/docs/en/plugins-reference.md#standard-layout)).

## Recommended layout for 4bade3/orchestrate

> Note: the published repo ships `plugin.json` with a `source: "./"` marketplace entry (Option B below), validated with `claude plugin validate .`. It has no `AGENTS.md`. This section records the research recommendation, not the final tree.

```text
orchestrate/
├── .claude-plugin/
│   ├── marketplace.json
│   └── plugin.json            # optional; omit if strict:false entry lists skills
├── skills/
│   └── orchestrate/
│       ├── SKILL.md           # name: orchestrate
│       ├── agents/
│       │   └── openai.yaml    # Codex UI metadata (optional)
│       └── references/        # optional extra docs
├── .github/workflows/ci.yml
├── docs/research.md
├── AGENTS.md
├── LICENSE
└── README.md
```

Use one plugin source, the repo root. Pick one of two shapes, and do not mix them, because `strict: false` together with a `plugin.json` and entry `skills` fails to load ([marketplace reference](https://code.claude.com/docs/en/plugins/marketplace-reference.md)).

**Option A (recommended, the anthropics/skills pattern): no `plugin.json`.** `.claude-plugin/marketplace.json`:

```json
{
  "name": "orchestrate",
  "owner": { "name": "4bade3" },
  "description": "Manager-mode orchestration skill for coding agents",
  "plugins": [
    {
      "name": "orchestrate",
      "source": "./",
      "description": "Manager mode (L0/L1/L2), usage-routed model picks, and a builder/critic review loop.",
      "version": "0.1.0",
      "license": "MIT",
      "strict": false,
      "skills": ["./skills/orchestrate"]
    }
  ]
}
```

**Option B: with `plugin.json`, and no `skills` or `strict` on the entry.** The default `skills/` scan then picks up the skill. `.claude-plugin/plugin.json`:

```json
{
  "name": "orchestrate",
  "version": "0.1.0",
  "description": "Manager mode, usage-routed model picks, and a builder/critic review loop.",
  "author": { "name": "4bade3" },
  "repository": "https://github.com/4bade3/orchestrate",
  "license": "MIT",
  "keywords": ["orchestration", "subagents", "review-loop"]
}
```

`skills/orchestrate/SKILL.md` frontmatter:

```yaml
---
name: orchestrate
description: <= 1024 chars; what it does and when to use it, key use case first.
license: MIT
---
```

`skills/orchestrate/agents/openai.yaml`:

```yaml
interface:
  display_name: "Orchestrate"
  short_description: "Manager mode and builder/critic review loop"
  default_prompt: "Use $orchestrate to plan, delegate, and review this task."
policy:
  allow_implicit_invocation: true
```

Install lines for the README:

```bash
# skills CLI (any agent)
npx skills add 4bade3/orchestrate            # add -g for user-wide
# Claude Code
claude plugin marketplace add 4bade3/orchestrate
claude plugin install orchestrate@orchestrate
# Codex: install with npx skills add (writes .agents/skills/orchestrate),
# or copy skills/orchestrate to ~/.agents/skills/orchestrate
```

Badges:

```markdown
[![License](https://img.shields.io/github/license/4bade3/orchestrate.svg)](LICENSE)
[![skills.sh](https://skills.sh/b/4bade3/orchestrate)](https://skills.sh/4bade3/orchestrate)
[![CI](https://img.shields.io/github/actions/workflow/status/4bade3/orchestrate/ci.yml?branch=main)](https://github.com/4bade3/orchestrate/actions)
![Claude Code](https://img.shields.io/badge/Claude%20Code-plugin-D97757)
![Codex](https://img.shields.io/badge/Codex-skill-000000)
```

CI idea: run `claude plugin validate .` and check that the frontmatter `name` matches the folder name. **UNVERIFIED:** whether `claude plugin validate` runs headless in GitHub Actions without login.

## Open questions

1. **Marketplace name.** Is `orchestrate` too generic? The docs warn that a user cannot add two marketplaces with the same name. A more unique name such as `4bade3-orchestrate` would change the install id to `orchestrate@4bade3-orchestrate` ([marketplace docs](https://code.claude.com/docs/en/plugin-marketplaces.md#host-your-marketplace)).
2. **skills.sh.** When does a new repo appear on the leaderboard and badge? Does the badge render before the first install? **UNVERIFIED.**
3. **Codex.** Should we also publish an OpenAI plugin, or is `npx skills add` plus `~/.agents/skills` enough? OpenAI prefers plugins for distribution ([Codex skills docs](https://developers.openai.com/codex/skills.md)). The OpenAI plugin manifest format was not researched here.
4. **License choice.** MIT is assumed in the snippets. The owner needs to confirm it.
5. **Claude-only fields.** Should `SKILL.md` use Claude-only fields such as `when_to_use`? Other tools ignore or might reject them. **UNVERIFIED** for the skills CLI and Codex.
