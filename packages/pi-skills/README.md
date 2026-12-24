# `pi-skills`

Lets you choose which skills and instructions Pi includes, so you can keep unrelated material out of the prompt.

## Get started

[Install the Pi extensions](../../README.md#get-started). In a trusted project, put project skills in `.pi/skills`, `.agents/skills`, `.claude/skills`, or `.codex/skills` between your working directory and the Git root.

In Pi's interactive terminal UI, run `/skills` and choose a category. Type to filter, and use the menu's key hints to toggle a resource or go back. The extension saves changes immediately. If another session is saving at the same time and your change doesn't save, try again.

Project skills start off. You can't toggle manual-only skills or global instructions marked **Always on**. Toggles for nested instructions control reads only.

## Configuration

The extension stores choices in `pi-skills.json` in your Pi agent directory. If that file is missing, it reads the legacy `pi-skill-toggle.json` without changing it. Repository choices apply across worktrees. Other choices use absolute paths.

To log cache diagnostics, set `PI_SKILLS_CACHE_DEBUG` to one of these values:

| Value | Effect |
| --- | --- |
| `1` | Appends diagnostics to `pi-skills-cache-debug.jsonl` in your Pi agent directory. |
| Any other nonempty value except `0` | Appends diagnostics to the specified path. |

The log doesn't include file contents and grows without limit.

## How it works

The following diagram shows what Pi includes by default, and what you can change with `/skills`:

<picture>
  <source media="(max-width: 1150px)" srcset="../../docs/images/skills-defaults-narrow.svg">
  <img src="../../docs/images/skills-defaults.svg" alt="Global skills and project instructions start in the prompt, and you can toggle them. Project skills start off, and you can toggle them. Manual-only skills run by command, and you cannot toggle them. Global instructions are always on. Nested instructions are not in the prompt at first, and their toggle controls reads only.">
</picture>

**Figure 1.** Project skills start off. Global instructions are always on.

Pi omits disabled resources from the prompt and blocks `read` and some subagent `bash` reads of them. If Pi blocks a read, don't retry it with another tool. To allow a skill for this session only, run `/skill:SKILL_NAME`, where `SKILL_NAME` is the skill's name. Subagents follow their parent's policy.

Depending on the model and available readers, the extension refreshes the skill catalog or appends a note when choices change mid-session. It doesn't rewrite the original prompt.

## Limitations

This extension isn't a sandbox. It doesn't check main-session `bash`, `edit`, `write`, `grep`, `find`, or `ls`. It doesn't check your `@file` attachments or `!` commands either. In subagents, the check can miss indirect or computed shell reads. The `read` check doesn't catch hard links to other files inside a disabled skill folder.

Turning off a resource doesn't erase earlier context. Another extension can replace the same prompt section. If Pi changes the available tools after the extension prepares a note, the note might not reflect that change until the next turn.

## Troubleshoot

If the state file is invalid or unreadable, repair it. If its version is too new, update the extension. To restore defaults or legacy choices by removing `pi-skills.json`, back it up first. The extension never resets it for you.

If loading fails on the first turn, Pi can list project skills that normally start off. If loading fails mid-session, the extension blocks reads of known resources until it recovers. If saving fails, the previous choices stay in effect.

## Get help

To ask a question or report a problem, see [Get help](../../README.md#get-help).
