# `pi-claude`

Runs Claude models in Pi through the Claude Agent SDK and your Claude Code subscription.

## Requirements

- Claude Code 2.1.317 or later, signed in with `claude auth login`. To update it, run `claude update`.
- `claude` on your `PATH`, or `PI_CLAUDE_PATH` set to its executable. The provider never runs a bundled binary.

## Usage

Open `/model` and pick a `claude/...` model, or run `pi --list-models claude`.

The provider lists one exact version per family, such as `claude-opus-5-6`, and requests that version from Claude Code. To follow new versions, put `claude/claude-opus` first in `enabledModels`: Pi matches it to the listed Opus. The models use adaptive thinking and can't turn thinking off. Search for `Agent SDK` to find the provider.

> [!WARNING]
> By default, a turn fails when Claude reports it would bill to Extra Usage. Claude Code reports this after it sends the request, so that request can already be billed. The guard stops only later requests. To continue before the plan resets, run `/claude extra-usage on` and send a message. This permits pay-as-you-go billing until you turn it off, reload or exit Pi, if your organisation allows it.

| Command | Effect |
| --- | --- |
| `/claude` or `/claude status` | Shows the Agent SDK and Claude Code versions, and which version answered for each model. |
| `/claude usage` | Shows the remaining subscription allowance and reset time for each window. |
| `/claude extra-usage [on\|off]` | Shows or changes the Extra Usage setting. `/reload` resets it to the environment setting. |

## Configuration

Set these variables before starting Pi. Unset `PI_CLAUDE_` variables fall back to their `PI_CLAUDE_SDK_` names. The old name for `PI_CLAUDE_PATH` is `PI_CLAUDE_SDK_CLAUDE_PATH`.

| Variable | Effect |
| --- | --- |
| `PI_CLAUDE_PATH` | Path to the Claude Code executable. An invalid path fails the turn. |
| `PI_CLAUDE_ALLOW_EXTRA_USAGE` | `1` allows Extra Usage from startup. `/claude extra-usage` overrides it. |
| `PI_CLAUDE_ENTRYPOINT` | Client label sent as `CLAUDE_CODE_ENTRYPOINT`. Default `pi-claude`. Must match `^[a-z0-9][a-z0-9._-]{0,63}$`. |
| `PI_CLAUDE_CLI_CACHE` | `1` lets Claude Code add cache breakpoints alongside Pi’s unless you’ve set `DISABLE_PROMPT_CACHING=1`. |
| `PI_CLAUDE_CACHE_DIAGNOSTICS` | `1` writes cache records to redirected stderr. See [Capture cache diagnostics](docs/diagnostics.md#turn-on-diagnostics). |
| `PI_CLAUDE_CACHE_DIAGNOSTICS_FILE` | Appends cache records to this file, and turns on diagnostics. |
| `PI_CACHE_RETENTION` | Controls Pi’s breakpoints: `none`, `short` (5 minutes, the default), or `long` (1 hour). |

## Behaviour

- The provider removes API keys and Bedrock, Vertex, and Foundry switches from Claude Code's environment.
- Pi owns the conversation, approvals, and tool execution. Claude Code settings, `CLAUDE.md`, hooks, MCP servers, and built-in tools aren't loaded.
- Pi owns retries. Claude Code retries a request only as often as Pi's `retry.provider.maxRetries` allows, and not at all when it's unset.
- To inspect a failure without raw SDK output, [capture failure records](docs/diagnostics.md#failure-records).
- After a usage-limit stop, including an Extra Usage guard stop, the provider checks plan usage and publishes the latest blocking reset on Pi’s `usage-limit` channel when known. With Extra Usage off, it checks again before sending the next request. If the plan still reports a block, it sends no request unless the reported reset is more than two minutes old. If that check fails temporarily, it retries once after a minute. If the retry also fails temporarily, it sends the request, unless another turn has found a block meanwhile. If the check fails permanently, it stops that turn with a message and sends that model's next one.
- The extension replaces suspected binary or long base64 `bash` output across all providers, including the structured `output` field. It preserves the exit status. It's a best-effort guard, not a sandbox. Pi tells the model not to dump executables or raw binary or base64 even without a shell. It suggests alternatives only if the current Pi tools provide shell access, including through codemode.

## Limitations

- The provider is experimental. For cache-sensitive or API-billed work, use Pi's `anthropic/...` provider.
- Images must be JPEG, PNG, GIF, or WebP. Other images become text notes.
- Pi records subscription cost as zero.
- Thinking isn't replayed on later turns.
- Claude Code names its scratch directory after the session ID, so pi-claude passes Pi's. The directory then stays the same for the whole session, but its contents are temporary. With a custom `--session-id` that isn't a UUID, it changes on every request.

## Troubleshoot

- **"This session's folder is missing or unreadable"**: from an existing folder, run `pi --session <path>.jsonl`, or `pi --fork <path>.jsonl` to keep the original.
- **"Claude Code is too old"**: run `claude update`, then `/claude status`.
- **Usage limit**: run `/claude usage` to see when the window reopens.
- **“The response stream was interrupted”**: let Pi retry if automatic retries are enabled.
- **“Claude kept going without Pi”** (`internal-continuation`): Pi stops without retrying. First review completed tools and file changes, then send `continue`. Don't repeat commands with side effects.
- **`Tool pi_claude_sdk_validation_error not found` in a child**: the rejected call didn't run, and replay supplies the correction.
- **Saved model missing from the picker**: settings can still name a removed ID such as `claude-5.5-opus` or `claude-opus`. Set `defaultModel` to an ID from `pi --list-models claude`, then reload.
- **Unexpected SDK error**: check `/claude status`, then completed work, then send `continue`.

## Migrate from `pi-claude-sdk`

- Change extension paths from `packages/pi-claude-sdk` to `packages/pi-claude`.
- Change `claude-sdk/` model prefixes to `claude/` in `settings.json`. The extension doesn't rewrite settings.
- Use `/claude status` and `/claude usage`. The old commands have no alias.

## Further reading

- [Cache and error diagnostics](docs/diagnostics.md)
- [SDK upgrade steps for maintainers](docs/sdk-upgrade.md)
