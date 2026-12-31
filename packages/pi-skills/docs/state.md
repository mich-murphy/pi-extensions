# Saved choices and diagnostics

## Where choices are saved

The extension saves choices in `pi-skills.json` in your Pi agent directory, which is `~/.pi/agent` by default. If that file is missing, the extension reads the older `pi-skill-toggle.json`, and doesn't change it.

Choices for project files in a Git repository apply to every worktree. Other choices use absolute paths.

A global instruction file with a saved **Off** choice stays off. You can turn it back on in `/skills`, but you can't turn it off there.

## Recover your saved choices

If Pi can't load or save your choices, it tells you why. The following table lists what to do:

| Problem | What to do |
| --- | --- |
| Another session is saving its choices | Try again. |
| The file is invalid or unreadable | Fix the problem that Pi reports, or [reset your choices](#reset-your-choices). |
| The file is from a newer version | Update the extensions. |
| Another error stops a save | Fix the problem that Pi reports, and then make the change again. Until then, your earlier choices stay in effect. |

While the file doesn't load, `/skills` doesn't open, and the extension doesn't overwrite the file. The following also applies until the file loads:

- If the session hasn't started its first turn, Pi can include instructions that you turned off, and list project skills that normally start off.
- If the session is already running, its prompt keeps the same skills and instructions.
- The extension blocks `read` calls for every skill and instruction file that Pi has loaded, except skills that you allowed with `/skill:SKILL_NAME`.
- The extension can't block nested instructions that you turned off.

The extension tries the file again at the next prompt or `read` call, so you don't need to restart Pi.

### Reset your choices

1. Back up `pi-skills.json` and `pi-skill-toggle.json`, if they exist.
2. Choose what to go back to:
   - **The defaults:** remove both files.
   - **The older choices:** if you have a valid `pi-skill-toggle.json`, remove only `pi-skills.json`.

## Change a choice during a session

The extension doesn't rewrite earlier messages. It tells the model about a change in one or both of the following ways:

- For some OpenAI models, it refreshes the list of skills.
- If the prompt still doesn't match your choices, it adds a note to the conversation.

If Pi changes the available tools after the extension prepares a note, the note might not reflect that change until the next turn.

## Log cache diagnostics

The log grows without limit. It doesn't include the text of your files, but it includes file paths, session IDs, and model names. Review it before you share it.

To turn on the log, set `PI_SKILLS_CACHE_DEBUG` before you start Pi. The following table lists the values:

| Value | Effect |
| --- | --- |
| `1` | Appends to `pi-skills-cache-debug.jsonl` in your Pi agent directory. |
| `0` or empty | Turns the log off. |
| Any other value | Uses the value as a file path, and appends to that file. |

If `PI_SKILLS_CACHE_DEBUG` isn't set, the extension uses the older `PI_SKILL_TOGGLE_CACHE_DEBUG`.

The extension omits the usage record for a turn if the provider supplies a non-finite token count.
