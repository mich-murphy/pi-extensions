# Configure `pi-claude`

This page lists the environment variables for `pi-claude`, and explains how to follow new models and move from `pi-claude-sdk`.

## Set environment variables

Set these variables before you start Pi:

| Variable | Effect |
| --- | --- |
| `PI_CLAUDE_PATH` | Sets the path to the Claude Code executable. If you don't set it, the extension uses `claude` on your `PATH`. If the path is invalid, the turn fails. |
| `PI_CLAUDE_ALLOW_EXTRA_USAGE` | Set to `1` to allow Extra Usage, which is pay-as-you-go billing, whenever Pi starts, reloads, or starts or switches sessions. By default, the extension blocks it. The `/claude extra-usage` commands override this value until then. |
| `PI_CLAUDE_ENTRYPOINT` | Sets the [client label](#set-the-client-label). The default is `pi-claude`. |
| `PI_CLAUDE_CLI_CACHE` | Set to `1` to let Claude Code add its own cache breakpoints to Pi's, unless you set `DISABLE_PROMPT_CACHING=1`. By default, the extension turns them off. |
| `PI_CLAUDE_CACHE_DIAGNOSTICS` | Set to `1` to write cache records to redirected standard error. See [Capture cache records](diagnostics.md#capture-cache-records). |
| `PI_CLAUDE_CACHE_DIAGNOSTICS_FILE` | Writes cache records to this file instead of standard error. |
| `PI_CACHE_RETENTION` | Sets how long Pi's cached prompts last: `short` (5 minutes, the default) or `long` (1 hour). `none` turns off Pi's cache breakpoints. |

The extension never runs a bundled copy of Claude Code.

### Set the client label

Claude Code receives the label as `CLAUDE_CODE_ENTRYPOINT`. If the extension rejects a label, it uses the default. A label must follow these rules:

- It matches `^[a-z0-9][a-z0-9._-]{0,63}$`.
- It doesn't start with `claude-` or `remote_`.
- It isn't `cli`, `mcp`, `sdk-cli`, `sdk-ts`, `sdk-py`, or `local-agent`.

## Follow new models

The extension lists one exact version for each supported model family, such as `claude-opus-5-6`, and requests that version. To list the models, run the following command:

```sh
pi --list-models claude
```

To follow new Opus versions, put `claude/claude-opus` first in `enabledModels`. Pi matches it to the listed Opus model.

## Move from `pi-claude-sdk`

The extension doesn't rewrite your settings. To update them, do the following:

1. Change extension paths from `packages/pi-claude-sdk` to `packages/pi-claude`.
2. In `settings.json`, change model prefixes from `claude-sdk/` to `claude/`.
3. Use `/claude status` and `/claude usage`. The old commands have no aliases.

If a `PI_CLAUDE_` variable isn't set, the extension reads the older `PI_CLAUDE_SDK_` name. The older name for `PI_CLAUDE_PATH` is `PI_CLAUDE_SDK_CLAUDE_PATH`. An empty new variable still hides the older one.
