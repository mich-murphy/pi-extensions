# `pi-claude` runner API

To run the SDK runner directly, call `createClaudeAgentSdkRunner(options?)` from `sdk/runner.ts`.

| Option | Effect |
| --- | --- |
| `claudeExecutable` | Claude Code executable. Defaults to the installed one. |
| `validationRecovery` | `"pi-tool-loop"` turns on validation recovery. |
| `sdkEnvironment` | Subprocess environment. |
| `cacheDiagnostics` | Cache diagnostics tracker. |
| `modelObserver` | Receives the model and its limits from a terminal result. |
| `allowExtraUsage` | Returns `true` to continue a turn billed to Extra Usage. |
| `usageLimitObserver` | Receives `{ resetsAt }` in epoch milliseconds. |

Pass only model-visible declarations in `AgentRequest.tools`. With none, the runner omits both the Pi MCP server and its wildcard allowance. Register the validation recovery tool in Pi, never in `AgentRequest.tools`. The direct runner takes the caller's declarations as supplied.

## Validation recovery

Set `validationRecovery: "pi-tool-loop"` only if you register `validationRecoveryTool`, and install `blockValidationRecovery` as an unconditional `tool_call` guard before any executor. Without the guard, a synthetic call could run. Otherwise, invalid tool input fails the turn with `tool-contract`.

## Callbacks

Pi awaits `onPayload` once before `query()`, with a copy of `{ promptBlocks: [{ text, images }], cacheBreakpoints }`. Return a replacement of the same shape, or `undefined`. Breakpoints are ascending and unique, with at most four. Allow 1 to 4,096 blocks and 100 images per block. A malformed result fails the turn.

The runner awaits `onProviderStreamEvent` for every SDK object until the first terminal result. Treat the objects as read-only and private.

A callback rejection fails the turn. Cancellation doesn't stop work your callback started, so honour the turn's cancellation signal. `onResponse` is never called.
