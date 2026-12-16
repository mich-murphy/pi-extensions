# `pi-claude`

Runs Claude models in Pi through the Claude Agent SDK and your Claude Code subscription.

## Requirements

- Claude Code 2.1.317 or later, signed in with `claude auth login`. To update it, run `claude update`.
- `claude` on your `PATH`, or `PI_CLAUDE_PATH` set to its executable. The provider never runs a bundled binary.

## Usage

Open `/model` and pick a `claude/...` model, or run `pi --list-models claude`.

| ID | Context | Max output | Thinking levels |
| --- | --- | --- | --- |
| `claude-5.5-sonnet` | 1,000,000 | 128,000 | `low` to `max` |
| `claude-5.5-opus` | 1,000,000 | 128,000 | `low` to `max` |
| `claude-5.2-fable` | 1,000,000 | 128,000 | `minimal` (sent as `low`) to `max` |
| `claude-5.5-haiku` | 1,000,000 | 128,000 | `low` to `max` |
| `claude-4.5-haiku` | 200,000 | 32,000 | `off` to `high`, as manual budgets |

The 5.x models can't turn thinking off. Every model carries the `Agent SDK` label in `/model` and search, and `claude-4.5-haiku` has `rank: 1` so fuzzy matches prefer newer models.

| Command | Effect |
| --- | --- |
| `/claude` or `/claude status` | Shows the Agent SDK and Claude Code versions, and which model answered for each alias. |
| `/claude usage` | Shows the remaining subscription allowance and reset time for each window. |
| `/claude extra-usage [on\|off]` | Shows or switches whether turns can bill to Extra Usage until Pi exits. |

## Configuration

Set these environment variables before you start Pi. Each one also reads its older `PI_CLAUDE_SDK_` name when unset. `PI_CLAUDE_PATH` was `PI_CLAUDE_SDK_CLAUDE_PATH`.

| Variable | Effect |
| --- | --- |
| `PI_CLAUDE_PATH` | Path to the Claude Code executable. An invalid path fails the turn. |
| `PI_CLAUDE_ALLOW_EXTRA_USAGE` | `1` allows Extra Usage from startup. `/claude extra-usage` overrides it. |
| `PI_CLAUDE_ENTRYPOINT` | Client label sent as `CLAUDE_CODE_ENTRYPOINT`. Default `pi-claude`. Must match `^[a-z0-9][a-z0-9._-]{0,63}$`. |
| `PI_CLAUDE_CLI_CACHE` | `1` uses Claude Code's caching instead of the provider's breakpoints. |
| `PI_CLAUDE_CACHE_DIAGNOSTICS` | `1` writes cache records to redirected stderr. See [Diagnostics](docs/diagnostics.md). |
| `PI_CLAUDE_CACHE_DIAGNOSTICS_FILE` | Appends cache records to this file, and turns on diagnostics. |
| `PI_CACHE_RETENTION` | Pi's variable: `none`, `short` (5 minutes, the default), or `long` (1 hour). |

> [!WARNING]
> By default, a turn fails when Claude reports it would bill to Extra Usage. Claude Code reports this after it sends the request, so that request can already be billed. The guard stops only later requests. Your organisation's Extra Usage setting still decides whether Claude bills or rejects a request.

## Behaviour

- The provider removes API key, Bedrock, Vertex, and Foundry variables from Claude Code, so turns never bill outside the subscription.
- Pi owns the conversation, approvals, and tool execution. Claude Code settings, `CLAUDE.md`, hooks, MCP servers, and built-in tools aren't loaded.
- Pi owns retries. Claude Code retries a request only as often as Pi's `retry.provider.maxRetries` allows, and not at all when it's unset. See [Retry ownership](docs/architecture.md#retry-ownership).
- Error text never includes raw SDK output. With stderr redirected, each failure writes one `[claude-error]` JSON record. To capture it, run `pi 2>claude-diagnostics.log`.
- On a usage limit with a known reset time, the provider publishes `{ provider: "claude", resetsAt }` on Pi's `usage-limit` event channel; a turn stopped by the Extra Usage guard publishes no reset time, so `pi-retry` doesn't wait for that reset.
- The extension quarantines binary or long base64 `bash` output across all providers while leaving ANSI-formatted text alone and keeping the exit status and structured result intact. This is a best-effort guard, not a sandbox. The prohibition on dumping executables or raw binary/base64 stays in place even without a shell; safer shell utilities are suggested only if the current Pi tools provide shell access, including through codemode.

## Limitations

- The provider is experimental. For cache-sensitive or API-billed work, use Pi's `anthropic/...` provider.
- Images must be JPEG, PNG, GIF, or WebP. Other images become text notes.
- Pi records subscription cost as zero.
- Thinking isn't replayed on later turns.
- Each SDK query has a new session ID. A changed ID doesn't make earlier scratch files foreign, but `/tmp/claude-*` scratchpads are ephemeral and can be cleared between turns. With an available Pi tool, check a recorded path before relying on it. When saving durable files, use a project-local git-ignored directory or a user-chosen path.

## Troubleshoot

- **`ENOENT` or "session working directory is unavailable"**: the start worktree is gone. From an existing worktree, run `pi --session <path>.jsonl`, or `pi --fork` to keep the original.
- **"Claude Code is too old"**: run `claude update`, then `/claude status`.
- **Usage limit**: run `/claude usage` to see when the window reopens.
- **Response stream was interrupted**: no action needed. Pi retries the turn.
- **Claude continued inside the SDK**: review completed tools and file changes, then send `continue`. Don't repeat commands with side effects. See [the safety boundary](docs/architecture.md#internal-continuation-safety-boundary).
- **`Tool pi_claude_sdk_validation_error not found` in a child**: the rejected call didn't run, and replay supplies the correction.
- **Fable missing from the picker**: settings can still name the removed Fable 5.1. Change them to `claude/claude-5.2-fable`, then reload.
- **Unexpected SDK error**: check `/claude status`, then completed work, then send `continue`.

## Migrate from `pi-claude-sdk`

- Change extension paths from `packages/pi-claude-sdk` to `packages/pi-claude`.
- Change `claude-sdk/` model prefixes to `claude/` in `settings.json`. The extension doesn't rewrite settings.
- Use `/claude status` and `/claude usage`. The old commands have no alias.

## Further reading

- [Architecture](docs/architecture.md)
- [Cache and error diagnostics](docs/diagnostics.md)
- [Runner API for extension authors](docs/runner-api.md)
- [SDK upgrade steps for maintainers](docs/sdk-upgrade.md)
