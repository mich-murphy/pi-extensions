# `pi-claude`

Runs Claude models in Pi through the Claude Agent SDK so you can use your Claude Code subscription.

## Before you begin

Use Claude Code 2.1.317 or later. If you need to update it, run `claude update`. To sign in, run `claude auth login`.

Make sure `claude` is on your `PATH`, or set `PI_CLAUDE_PATH` to the executable. The provider never runs a bundled binary.

## Get started

[Install the Pi extensions](../../README.md#get-started). Open `/model`, search for `Agent SDK`, and select a model from the `claude` provider. To list the models from the command line, run `pi --list-models claude`.

The provider lists one exact version per family, such as `claude-opus-5-6`, and requests that version from Claude Code. To follow new Opus versions, put `claude/claude-opus` first in `enabledModels`. Pi matches it to the listed Opus model.

## Commands

**Billing warning:** By default, the extension stops the turn when Claude Code reports that it would bill to Extra Usage. Claude Code reports this after sending the request, so you might already incur a charge for that request. The guard can stop only later requests.

Use these commands to check your setup and manage Extra Usage:

| Command | Effect |
| --- | --- |
| `/claude` or `/claude status` | Shows the Agent SDK and Claude Code versions and the observed version that answered for each model. |
| `/claude usage` | Shows the remaining subscription allowance and reset time for each window when available. |
| `/claude extra-usage` | Shows whether the extension allows Extra Usage. |
| `/claude extra-usage on` | Allows Extra Usage if your organization permits it. |
| `/claude extra-usage off` | Turns on the guard, which stops the turn when Claude Code reports Extra Usage. |

To continue before the plan resets, run `/claude extra-usage on` and send a message. If your organization permits it, this allows pay-as-you-go billing until you turn it off, reload, or exit Pi. On `/reload`, the extension restores the environment setting.

## Migrate from `pi-claude-sdk`

If you're moving from `pi-claude-sdk`, update your settings and commands:

1. Change extension paths from `packages/pi-claude-sdk` to `packages/pi-claude`.
2. In `settings.json`, change model prefixes from `claude-sdk/` to `claude/`. The extension doesn't rewrite your settings.
3. Use `/claude status` and `/claude usage`. The old commands have no aliases.

## Configuration

Set these environment variables before starting Pi. If a `PI_CLAUDE_` variable is unset, the extension checks its old `PI_CLAUDE_SDK_` name. For `PI_CLAUDE_PATH`, the old name is `PI_CLAUDE_SDK_CLAUDE_PATH`.

| Variable | Effect |
| --- | --- |
| `PI_CLAUDE_PATH` | Sets the path to the Claude Code executable. If the path is invalid, the turn fails. |
| `PI_CLAUDE_ALLOW_EXTRA_USAGE` | Set to `1` to allow Extra Usage at startup. The `/claude extra-usage` commands can override this setting. |
| `PI_CLAUDE_ENTRYPOINT` | Sets the client label sent as `CLAUDE_CODE_ENTRYPOINT`. The default is `pi-claude`. The value must match `^[a-z0-9][a-z0-9._-]{0,63}$` and must not be a reserved label or start with `claude-` or `remote_`. The extension uses the default if it rejects the value. |
| `PI_CLAUDE_CLI_CACHE` | Set to `1` to let Claude Code add cache breakpoints alongside Pi's, unless you set `DISABLE_PROMPT_CACHING=1`. |
| `PI_CLAUDE_CACHE_DIAGNOSTICS` | Set to `1` to write cache records to redirected standard error. See [Turn on cache diagnostics](docs/diagnostics.md#turn-on-diagnostics). |
| `PI_CLAUDE_CACHE_DIAGNOSTICS_FILE` | Turns on diagnostics and appends cache records to the specified file. |
| `PI_CACHE_RETENTION` | Controls Pi's breakpoints: `none`, `short` (5 minutes, the default), or `long` (1 hour). |

## How it works

### Run models and tools

The following diagram shows a turn that uses one tool. `pi-claude` passes each step between Pi and Claude through Claude Code:

<picture>
  <source media="(max-width: 1150px)" srcset="../../docs/images/claude-turn-narrow.svg">
  <img src="../../docs/images/claude-turn.svg" alt="Pi sends a prompt. Claude asks for a tool. Pi runs the tool and returns the result. Claude answers.">
</picture>

**Figure 1.** Claude asks for a tool, but only Pi runs it.

The provider removes API keys and the Bedrock, Vertex, and Foundry switches from Claude Code's environment. Pi manages the conversation, approvals, tool execution, and retries. The provider doesn't load Claude Code settings, `CLAUDE.md`, user hooks, MCP servers, or built-in tools. Claude Code retries a request only as often as Pi's `retry.provider.maxRetries` allows. If you don't set it, Claude Code doesn't retry.

The listed models use adaptive thinking. You can't turn thinking off for them. The provider doesn't replay thinking on later turns.

### Check subscription limits

After a usage-limit stop, including an Extra Usage guard stop, the provider checks plan usage. If it knows the reset time, it publishes it on Pi's `usage-limit` channel. It prefers the latest applicable blocking reset from the plan over the reset from the request.

While Extra Usage is off, the provider checks again before sending the next request. What happens next depends on the result:

- **The plan still reports a block:** the provider sends no request, unless the reported reset is more than two minutes old.
- **The check fails temporarily:** the provider retries the check once after a minute. If that check also fails temporarily, the provider sends the request, unless another turn has found a block in the meantime.
- **The check fails permanently:** the provider stops that turn with an error. The model's next turn proceeds without another check, unless the provider detects a new block.

### Filter Bash output

Across all providers, the extension replaces suspected binary or long base64 `bash` output, including the structured `output` field. It preserves the exit status. This guard is best effort, not a sandbox.

Pi tells the model not to dump executables or raw binary or base64 data, even without a shell. It suggests alternatives only if the available Pi tools provide shell access, including through `codemode`.

## Limitations

The provider is experimental. For cache-sensitive or API-billed work, use Pi's `anthropic` provider.

The provider accepts JPEG, PNG, GIF, and WebP images. It replaces other images with text notes. Pi records subscription cost as zero.

Claude Code names its scratch directory after the session ID. The provider passes Pi's session ID if it's a UUID, so the directory stays the same for the session, but its contents are temporary. If you set a custom `--session-id` that isn't a UUID, the directory changes on every request.

## Troubleshoot

To recover from a provider or setup issue, follow the steps for the message or symptom:

| Message or symptom | What to do |
| --- | --- |
| "This session's folder is missing or unreadable" | From an existing folder, run `pi --session SESSION_FILE`, or run `pi --fork SESSION_FILE` to keep the original. |
| "Claude Code is too old" | Run `claude update`, then `/claude status`. |
| Usage limit | Run `/claude usage` to see when the window reopens. |
| "The response stream was interrupted" | If automatic retries are on, let Pi retry. |
| "Claude kept going without Pi" (`internal-continuation`) | Pi stops without retrying. Review completed tool calls and file changes before sending `continue`. Don't repeat commands with side effects. |
| `Tool pi_claude_sdk_validation_error not found` in a child session | The rejected call didn't run. Replay supplies the correction. |
| Saved model missing from the picker | Settings can still name a removed ID such as `claude-5.5-opus` or `claude-opus`. Set `defaultModel` to an ID from `pi --list-models claude`, then reload. |
| Unexpected SDK error | Check `/claude status` and review completed work before sending `continue`. |

Replace `SESSION_FILE` with the path to your `.jsonl` session file. To inspect a failure without raw SDK output, [capture failure records](docs/diagnostics.md#failure-records).

## Learn more

For more on diagnostics and maintenance, see the following guides:

- [Cache and error diagnostics](docs/diagnostics.md)
- [SDK upgrade steps for maintainers](docs/sdk-upgrade.md)

## Get help

To ask a question or report a problem, see [Get help](../../README.md#get-help).
