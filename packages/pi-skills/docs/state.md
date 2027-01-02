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

- The extension omits managed skills and instructions from the current system prompt, including on the first turn.
- The extension can block `read` calls for managed files. Existing `/skill:SKILL_NAME` grants still apply.
- The extension can't enforce saved **Off** choices for nested instructions without the file.

The extension tries the file again at the next prompt or `read` call, so you don't need to restart Pi.

### Reset your choices

Back up `pi-skills.json`, then remove it to restore the defaults.

## Change a choice during a session

Pi updates its skills and project-instruction sections on the next turn. It doesn't rewrite earlier messages. If your provider folds system updates into the leading prompt instead of sending them in conversation order, the updated prompt can miss the provider's cache.

When you resume an older session, the extension leaves earlier `/skills` override notes in the saved transcript but omits them from normal turn requests. It doesn't remove resource content from earlier messages or summaries. Pi's separate requests to create compaction and branch summaries don't use this turn filter.
