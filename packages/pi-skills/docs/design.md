# `pi-skills` design

## Policy scope

The menu, the prompt filter, and the read guard ask one resolver for each choice.

- A path inside a Git worktree is keyed by the canonical common Git directory and the relative path. Every linked worktree shares the choice. A pruned worktree counts as outside Git.
- Global discovery paths, the agent directory and `~/.agents/skills`, always use absolute paths.
- Absolute paths aren't resolved through symlinks.

An instruction protects only its own file. A skill protects the directory that holds its `SKILL.md` and everything below it. A separately loaded nested skill follows its own choice. The guard compares on-disk identity, so symlinks and case variants share protection.

## Supplemental skill discovery

In a trusted project, the extension adds skills from the working directory up to the Git root: `.pi/skills` in ancestors, and `.claude/skills` and `.codex/skills` in the working directory and its ancestors. Native skill names win, including excluded ones. Among supplemental copies, the first found wins.

## Subagents

Each session registers a policy object in `globalThis[Symbol.for("pi-skills.sessions")]`, keyed by session ID. A session is a subagent when its header records a parent session ID. `/new` and `/fork` record a path instead, so they stay main sessions.

At every call, the parent decides what the subagent reads and which known resources its prompt shows. A parent that can't decide blocks the path. Without a parent, the subagent uses its saved state.

## Prompt freezing

A mid-session prompt change invalidates the provider cache. Each run reads the current branch's transcript and picks an epoch:

- `initial`: the transcript has no system message, so current toggles shape the prompt.
- `model-change`: you selected another model since the latest response, so the prompt takes current toggles.
- `frozen`: every other run. The prompt keeps its resources.

The model's view is the prompt's resources, overridden by the latest `skills` note or older `pi-skill-toggle` note. When your choice differs from that view, the run appends one hidden note. Each note lists every difference from the prompt, so the latest note survives compaction.

## State file

`pi-skills.json` is written atomically with mode `0600` and stores only non-default choices.

| Key | Content |
| --- | --- |
| `version` | `7` |
| `files` | Absolute path to `"enabled"` or `"disabled"` |
| `repositories` | Common Git directory to relative path to `"enabled"` or `"disabled"` |

Each toggle rereads, changes one choice, and replaces the file. Versions 4 to 6 migrate in memory. When worktrees disagree, the main checkout wins. The next toggle saves version 7 and drops the losing values, so back up the file first to keep them. Versions below 4 load as empty, and newer versions are refused.

## Maintainer invariants

- Never edit resource contents or override a skill's manual-only setting.
- Use one resolver for the menu, prompt, and reads. Never identify resources by display or folder name.
- Guard `bash` only in subagent sessions. Never guard `edit`, `write`, `grep`, `find`, or `ls`.
- Preserve native discovery winners and exclusions, global-first menu order, unrelated saved choices, and the project-skills-off default.
- Let a registered parent decide a subagent's reads and visibility. Never throw on malformed registry content.
- Change a resource's prompt status only in the `initial` or `model-change` epoch. Announce every other toggle in a note.
- Derive the prompt and the model's view from the current branch's transcript.
- Render skill entries exactly like Pi's `formatSkillsForPrompt`.
- Never write diagnostics to stdout or stderr.
