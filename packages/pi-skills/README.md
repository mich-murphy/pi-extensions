# `pi-skills`

Turns skills and instruction files on or off without deleting them.

## Usage

Run `/skills` in the terminal UI. Pick a category, then toggle a skill or instruction file. Each change saves at once.

| Key | Action |
| --- | --- |
| Enter | Open a category, or toggle the selected row. |
| Space | Toggle the selected row while the search box is empty. |
| Type | Search by name. |
| Esc | Clear the search, go back, or close the menu. |

| Category | Default | Notes |
| --- | --- | --- |
| Global instructions | On | Loaded files show **Always on** and can't be toggled. |
| Global skills | On | The agent directory and `~/.agents/skills`. |
| Project instructions | On | `AGENTS.md` and `CLAUDE.md` from the working directory or its parents. |
| Project skills | Off | `.pi/skills`, `.agents/skills`, `.claude/skills`, and `.codex/skills` up to the Git root. |
| Manual only | Off | Skills with `disable-model-invocation: true`. They can't be toggled. |
| Nested instruction files | On | Tracked `AGENTS.md`, `AGENTS.override.md`, and `CLAUDE.md` deeper in the worktree. The toggle controls reads only. |

A choice for a file in a Git repository applies to every worktree of that repository. Other files are stored by absolute path.

## Behaviour

The extension leaves a turned-off resource out of the system prompt. It also blocks `read` calls to it in every session, and `bash` reads of it in subagents. A blocked call names the resource without assuming you turned it off yourself. The model must continue without it and must not retry through another tool. `/skill:name` keeps that skill readable for the current session only, even when a host reuses the extension for a new session. Your `@file` attachments and `!` commands aren't checked.

Subagents follow the parent session. After the first request, `openai` models that support mid-conversation system messages receive skill changes as an updated `skills` section when Pi has a reader (`read` or `bash`, including through Codemode). Pi appends the update without rewriting the original prompt. Instruction changes, sessions without a reader and corrections to conflicting older notes still use a note.

Claude and other models keep the original catalog and receive an appended note describing the changes. This keeps the start of the prompt stable. Switching models can refresh both sections.

## Limitations

This is a prompt and read control, **not a security boundary**:

- Main-session `bash` isn't checked, and `edit`, `write`, `grep`, `find`, and `ls` are never checked.
- The subagent `bash` check knows common readers such as `cat`, `sed`, and `rg`. It misses computed paths, globs, interpreter code, `eval`, `xargs`, `find -exec`, copies, aliases, and readers such as `jq` or `tar`. It skips commands over 100,000 characters. `test/shell-reads.test.ts` lists the forms it misses.
- `read` follows symlinks and hard links to a turned-off `AGENTS.md`, `CLAUDE.md`, or `SKILL.md`, but not hard links to other files in a skill folder.
- Git, network, and other commands can expose content.
- Turning a resource off doesn't erase earlier context.

## Configuration

| Setting | Effect |
| --- | --- |
| `<agent dir>/pi-skills.json` | Stores your choices. The menu manages it. If it's absent, the extension reads the older `pi-skill-toggle.json` and never changes it. |
| `PI_SKILLS_CACHE_DEBUG` | `1` appends cache diagnostics to `<agent dir>/pi-skills-cache-debug.jsonl`. Another value is the log path. Unset, empty, or `0` is off. |

The debug log holds no file contents and grows without limit. Delete it to reset.

## Troubleshoot

- **State error**: the file is invalid or unreadable. Fix or delete it. The extension never resets it.
- **Unknown state version**: update the extension, or delete the file.
- **State fails to load mid-session**: reads of every known resource are refused until you fix the file.
- **Save fails**: your previous choices stay.
