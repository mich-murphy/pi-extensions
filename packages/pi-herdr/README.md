# `pi-herdr`

Lets you inspect and control Herdr workspaces, tabs, panes, and coding agents from Pi.

## Before you begin

Run Pi inside [Herdr](https://herdr.dev) with local socket protocol version 22 or later. The extension doesn't register tools outside Herdr.

## Get started

[Install the Pi extensions](../../README.md#get-started). In Pi's `codemode`, run `return await api("herdr");` to discover the tools. To inspect the live layout, run `return await tools.herdr.snapshot({});`.

## Tools

Before you send keys, run a command, or prompt an agent, check the target. These actions can change files or start other work. Close only panes, tabs, or workspaces you've created, unless asked otherwise.

After `agent_start` returns, the agent might not be ready. Before you prompt it, call `agent_wait` with `timeout_ms`. Without a limit, the wait might never end if the agent exits at launch.

## How it works

If Pi has registered `codemode`, the extension activates it at session start, even with `--no-builtin-tools`. If `codemode.mode` is `"only"`, the extension leaves activation to Pi.

New panes and tabs don't take focus by default.

## Limitations

Reads return up to 512 KiB of structured terminal text. To check whether output is incomplete, inspect `truncated`.

The extension doesn't expose server lifecycle controls.

## Get help

To ask a question or report a problem, see [Get help](../../README.md#get-help).
