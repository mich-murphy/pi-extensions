# `pi-skills` verification map

Run the read-only doctor first. Each run uses fresh fixtures. Never drive a shared session or weaken a journey to match a bug.

| Feature | Covers | Driver |
| --- | --- | --- |
| [Menu](menu.md) | `/skills`, labels, search, invalid arguments, Esc, and two terminal sizes | `verify.py` |
| [Changes](changes.md) | Enter and Space, manual-only rows, saved state, reload, and restart | `verify.py` |
| [Scope](scope.md) | One choice across worktrees, reset, global choices, and repository isolation | `verify.py` |
| [Guard](guard.md) | Model reads of turned-off, default-off, enabled, and invoked skills | `model.py` |
| [Cache](cache.md) | A frozen prompt plus toggle notes | `model.py` |
| [Subagent](subagent.md) | A child follows the parent and keeps full reuse | `model.py` |

## Fixture

- Global `verify-global` starts on. Project `verify-project` starts off. `verify-manual` is manual only.
- Global and root instructions, and tracked `web/agent/AGENTS.md` and `api/CLAUDE.md`, start on.
- The main and linked directories share a Git common directory. `other` is an independent repository with the same paths.

Enter opens a category. Type to search inside it. Enter toggles a result. Space toggles only with an empty search. Esc clears the search, returns to the main menu, then closes. Closing never undoes saved changes.

## Read the model report

- `commonPrefixChars`: what a prefix cache can reuse. 100% means the previous request is a strict prefix.
- `unreusedChars`: the new turn, any note, and any invalidated tail.
- `systemPatchMessages`: system messages after the head. None may appear after request 1.
- `skillsVisible`: the prompt's list, overridden by the latest note.
- `toolOutcomes`: each scripted `read` or `bash` call, its target, and whether it was allowed.
- `debug`: `PI_SKILLS_CACHE_DEBUG` epochs, notes, and load failures.
