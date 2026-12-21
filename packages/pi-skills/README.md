# `pi-skills`

## Usage

Put project skills in `.pi/skills`, `.agents/skills`, `.claude/skills` or `.codex/skills` between the working directory and the Git root. Run `/skills` in the terminal UI and choose a category. Type to filter and use the menu's key hints to toggle or go back. Changes save immediately. If another session is saving at the same moment, the toggle isn't saved and you can try again. Project skills start off; manual-only skills and global instructions marked **Always on** cannot be toggled. Nested instruction toggles control reads only. Repository choices apply across worktrees; other choices use absolute paths.

## Behaviour

Pi omits disabled resources from the prompt and blocks `read` and some subagent `bash` reads of them. Don't retry a blocked read with another tool. `/skill:name` allows that skill for this session only. Subagents follow their parent. Depending on the model and available readers, mid-session changes refresh the skill catalog or append a note; the original prompt isn't rewritten.

## Limitations

This is not a sandbox. Main-session `bash`, `edit`, `write`, `grep`, `find`, `ls`, your `@file` attachments and `!` commands aren't checked. Even in subagents, indirect or computed shell reads can bypass the check. `read` doesn't catch hard links to other files inside a disabled skill folder. Turning a resource off doesn't erase earlier context. Another extension can replace the same prompt section. If Pi changes which tools the model sees after a note is prepared, the note may not reflect the change until the next turn.

## Configuration

`<agent dir>/pi-skills.json` holds choices. If missing, the extension reads the unchanged legacy `pi-skill-toggle.json`. `PI_SKILLS_CACHE_DEBUG=1` appends diagnostics (not file contents) to `<agent dir>/pi-skills-cache-debug.jsonl`; another nonempty value except `0` sets the path. The file grows without limit.

## Troubleshoot

If state is invalid or unreadable, repair it; if its version is too new, update the extension. Back up the state file before removing it to restore the defaults or legacy choices. The extension never resets it. If loading fails on the first turn, Pi can list project skills that normally start off. Mid-session, reads of known resources are refused until recovery. If a save fails, the previous choices stay.
