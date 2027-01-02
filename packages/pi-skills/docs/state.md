# Saved choices

## Where choices are saved

The extension saves choices in `pi-skills.json` in your Pi agent directory, which is `~/.pi/agent` by default. It reads version 7. If you still have `pi-skill-toggle.json` or a version 4–6 file, back it up and save a choice with the previous extension before upgrading. Check that `pi-skills.json` now says `"version": 7`.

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

Back up `pi-skills.json`, then remove it to restore the defaults.

## Change a choice during a session

The extension doesn't rewrite earlier messages. It tells the model about a change in one or both of the following ways:

- For some OpenAI models, it refreshes the list of skills.
- If the prompt still doesn't match your choices, it adds a note to the conversation.

If Pi changes the available tools after the extension prepares a note, the note might not reflect that change until the next turn.
