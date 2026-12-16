# `pi-claude` architecture

## Turns

Pi owns the conversation, tools, approvals, and cancellation. For each model turn, the provider does the following:

1. Replays Pi's transcript into one prompt, with one content block per entry.
2. Opens an SDK `query()` with a short bridge system prompt, Pi's instructions, and Pi's tool catalog.
3. Reads messages until the first `result`, then aborts the query.
4. Returns text or the tool calls Claude requested.

The SDK keeps no session, so each turn is stateless. A query stops after 8 SDK turns and fails with a typed error.

## Tool bridge

When Pi declares at least one tool, an always-loaded in-process MCP server advertises exactly those tools and their input schemas. When the catalog is empty, the runner creates no MCP server. The reserved validation recovery tool never counts as a declaration. SDK tool names are `mcp__pi__<name>`, or `mcp__pi__pi_<hash>` for names the SDK can't carry. Names that match a built-in JavaScript object property, such as `constructor`, are also hashed, because the MCP server stores tools in a plain object. A schema with an unsupported keyword becomes permissive, and Pi still validates the arguments.

- **`PreToolUse`**: validates input with Pi's validator and returns `permissionDecision: "defer"`. The provider hands deferred calls to Pi. If an MCP handler runs instead, the turn fails with `tool-contract`.
- **`PostToolBatch`**: turns calls that resolved without deferral into corrections that don't run, and stops the query. A valid call to a declared Pi tool without the `mcp__pi__` prefix goes to Pi as that tool, unless the name is also a Claude Code built-in.
- **Validation recovery**: invalid input, unexpected tools, and tool calls printed as text become calls to the reserved `pi_claude_sdk_validation_error`. It never runs code. Pi records an error result with fixed correction text. A `tool_call` guard always blocks the reserved name. Later turns collapse the call and its result into one text note.

To investigate a rejection, find `pi-claude-rejected-tool` in the assistant diagnostics and match `details.toolCallId`. `details.attemptedToolName` appears only for kinds `declared`, `sdk_builtin`, and `bare_pi`. Diagnostics exclude inputs.

## Isolation from host configuration

Each query sets `settingSources: []`, `tools: []`, `strictMcpConfig: true`, and `skills: []`. It runs with `permissionMode: "dontAsk"` and auto-allows `mcp__pi__*` only when the `pi` server is present. Hooks use `onFailure: "block"`, so a failing hook stops the turn. Memory, compaction, and tool search stay with Pi.

## Replay format

Each entry becomes a tagged block: `<\user>`, `<\assistant>` with `<\call>` tags, and `<\results>` with one `<\result>` per call. Tag names inside content are rewritten so content can't forge a boundary. Errored and aborted assistant messages are skipped. Calls to tools missing from the catalog render as `past-call` and `past-result`. Earlier entries render the same on every turn.

## Prompt caching

The provider places up to four `cache_control` breakpoints, never on the closing block:

- The preamble: tools, bridge prompt, and Pi instructions.
- The previous request's tail.
- The newest entry.
- An intermediate entry when more than 20 blocks separate two breakpoints.

`DISABLE_PROMPT_CACHING=1` stops Claude Code from adding its own breakpoints. `PI_CLAUDE_CLI_CACHE=1` restores them. Retention follows `cacheRetention`, then `PI_CACHE_RETENTION`. A system prompt or tool set change costs one prefix rewrite. See [Diagnostics](diagnostics.md).

## Error text

The provider discards raw SDK `errors` and `result` text. Only allowlisted structured fields produce short messages. Terminal categories outrank earlier generic API errors, except authentication, so Pi's overflow recovery still sees `prompt_too_long`. Unknown stop reasons fail with a `protocol` error. A `rate_limit` error is a `usage-limit` only when the same query reported a rejected window.

## Model routing

| ID | Sends |
| --- | --- |
| `claude-5.5-sonnet`, `claude-5.5-opus`, `claude-5.5-haiku` | The moving alias `sonnet`, `opus`, or `haiku` |
| `claude-5.2-fable` | `claude-fable-5-2`, because the `fable` alias still resolves to 5.1 |
| `claude-4.5-haiku` | `claude-haiku-4-5` |

Other IDs pass through unchanged. Every model carries the `Agent SDK` label in `/model` and model search, and `claude-4.5-haiku` uses `rank: 1` so fuzzy lookups prefer newer models. `/claude status` flags a model mismatch, and the offline SDK gate checks these mappings. See [SDK upgrade](sdk-upgrade.md).

## Retry ownership

Only Pi retries after output reaches Pi, because only Pi can discard what it showed.

- **Before output**: the runner lets Claude Code retry 429, 5xx, and connection failures. It sets `CLAUDE_CODE_MAX_RETRIES` from Pi's `retry.provider.maxRetries`, or `0` when unset, and removes inherited retry and watchdog overrides.
- **Commit point**: a request is open from `message_start` until a `message_delta` reports a stop reason. A `system/api_retry` notice or a new `message_start` while a request is open means a resend. The runner then fails with `stream-interrupted`.
- **Untyped API error after output**: also `stream-interrupted`.
- **Refusal retry**: `CLAUDE_CODE_DISABLE_REFUSAL_RETRY=1` lets Pi surface the refusal.

An interruption releases no tool calls, so Pi's automatic retry is safe. `test/retry-ownership.test.ts` runs every provider error through Pi's classifier and fails if any result changes.

## Internal continuation safety boundary

A second `message_start` after the first request completed fails with `internal-continuation`. No captured tool calls are released, even if the result succeeded. A failed terminal result keeps its own category.

The provider never replays this category, because it can't prove that replay is safe. The user reviews completed work and sends `continue`. Pi then replays its own transcript in a new query.

The SDK scratchpad ID changes with every query, so the bridge prompt tells the model not to treat earlier recorded paths as foreign while warning that `/tmp/claude-*` scratchpads are ephemeral and unsuitable for durable files.
