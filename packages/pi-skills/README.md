<h1>
<picture>
  <source media="(max-width: 1150px)" srcset="../../docs/images/pi-skills-header-narrow.svg">
  <img src="../../docs/images/pi-skills-header.svg" alt="pi-skills">
</picture>
</h1>

`pi-skills` lets you choose which of your skills Pi lists, and which instructions it includes in the prompt.

## How it works

The following diagram shows what Pi includes by default, and what you can change with `/skills`:

<picture>
  <source media="(max-width: 1150px)" srcset="../../docs/images/skills-defaults-narrow.svg">
  <img src="../../docs/images/skills-defaults.svg" alt="You can toggle global skills and project instructions, which start in the prompt, and project skills, which start off. Manual-only skills run by command, and you cannot toggle them. Global instructions start in the prompt, and you can only toggle them from off to on. Nested instructions are not in the prompt at first, and their toggle controls reads only.">
</picture>

**Figure 1.** Project skills start off. You can't turn off global instructions.

Turning off a resource removes it from the current system prompt on the next turn. The extension also blocks `read` calls for it in the main session and in subagents. Subagents follow their parent's choices.

Pi lists enabled skills when `read` or `bash` is selected, including when another tool provides indirect access to the reader. Instructions don't require a reader.

Nested instructions are Git-tracked instruction files that Pi hasn't loaded. Their toggles only control reads.

## Get started

Before you add project skills, review them, and make sure that Pi trusts the project.

1. [Install the Pi extensions](../../README.md#get-started).
2. Optional: Put project skills in `.pi/skills`, `.agents/skills`, `.claude/skills`, or `.codex/skills`. Use your working directory, or any directory between it and the Git root. If Pi is running, run `/reload`.
3. In Pi's terminal UI, run `/skills`, and choose a category.
4. To filter the list, type. The menu shows the keys that toggle a resource and go back.

## Use a skill that's turned off

To use a skill for one session, run `/skill:SKILL_NAME` in the main session. Replace `SKILL_NAME` with the skill's name.

Pi adds the skill to the conversation, and lets this session and its subagents read the skill's files. This lasts until you reload Pi or switch sessions.

## Limitations

This extension isn't a sandbox, and doesn't protect sensitive files.

- It checks only `read`. It doesn't check `bash`, `edit`, or `grep` in any session.
- It doesn't check `@file` attachments or `!` commands.
- It can miss hard links to other files in the directory of a skill that's turned off.
- Turning off a resource doesn't remove it from earlier messages.
- Another extension can replace the same prompt section.

## Troubleshoot

- **Pi blocks a read:** don't try another tool. To allow the read, turn on the resource.
- **Your choices don't load or save:** see [Recover your saved choices](docs/state.md#recover-your-saved-choices).

## Learn more

- [Saved choices](docs/state.md)

## Get help

To ask a question or report a problem, [open an issue](https://github.com/mich-murphy/pi-extensions/issues).

## License

[MIT](../../LICENSE). The font in the images uses the [SIL Open Font License](../../docs/images/LICENSE-Monaspace.txt).
