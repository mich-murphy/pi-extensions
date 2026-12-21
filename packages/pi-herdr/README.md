# `pi-herdr`

## Tools

In [Herdr](https://herdr.dev) (local socket protocol 22+), run `return await api("herdr");` inside Pi's `codemode` to see the tools. Inspect the live layout with `return await tools.herdr.snapshot({});`. Check the target before sending keys, running a command or prompting an agent. These actions can change files or start other work. Close only panes, tabs, or workspaces you created unless asked.

## Behaviour

No tools are registered outside Herdr. Inside Herdr, the extension activates `codemode` at session start if Pi has registered it, even with `--no-builtin-tools`, unless `codemode.mode` is `"only"`.

`agent_start` returns before the agent is ready. Call `agent_wait` with `timeout_ms` before prompting it; without a limit, the wait may never end if the agent exits at launch.

New panes and tabs don't take focus by default. Reads return up to 512 KiB of structured terminal text; check `truncated`. Server lifecycle controls are not exposed.
