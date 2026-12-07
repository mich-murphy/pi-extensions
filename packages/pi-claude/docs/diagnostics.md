# `pi-claude` diagnostics

Cache diagnostics are opt-in. They hold counts, breakpoint positions, usage, and truncated SHA-256 fingerprints. They never hold prompt text or image bytes.

## Turn on diagnostics

- `PI_CLAUDE_CACHE_DIAGNOSTICS=1` writes `[claude-cache]` JSON lines to redirected stderr. A terminal stderr stays silent.
- `PI_CLAUDE_CACHE_DIAGNOSTICS_FILE=<path>` appends records to the file, created with mode `0600`, even when stderr is a terminal.

```sh
PI_CLAUDE_CACHE_DIAGNOSTICS=1 pi 2>claude-diagnostics.log
```

## Records

Each record has a `type` and a `turn`.

| Type | Content |
| --- | --- |
| `request` | Model, thinking level, TTL, prompt size, `breakpoints`, fingerprints, the prefix shared with the previous request, and `prefixChange`. |
| `usage` | Token counts, `cacheReadPercent`, `possibleCollapse`, `likelyMissCause` when reuse is below half, and the `query` summary. |
| `query` | The `query` summary of a failed turn without usage. |

`prefixChange` is `first`, `appended`, `system-changed`, `tools-changed`, `history-rewritten`, `model-changed`, or `reasoning-changed`.

| `likelyMissCause` | Meaning |
| --- | --- |
| `caching-disabled` | The request has cache retention set to `none`. |
| `below-minimum` | The prompt is below the model's cacheable minimum. |
| `ttl-expired` | The previous write outlived its lifetime. |
| `prefix-changed` | The prompt diverged from the previous one. |
| `lookback` | No breakpoint sits within 20 blocks of the previous write. |

The `query` summary has the outcome, SDK turn count, `modelRequests`, per-model tokens, the API error, and rejected and fallback call counts. It never holds tool arguments or results.

## Failure records

With stderr redirected, each failed turn writes a `[claude-error]` JSON record:

| Field | Meaning |
| --- | --- |
| `schemaVersion` | `1` |
| `kind` | `authentication`, `cancelled`, `defect`, `host-sleep`, `internal-continuation`, `network`, `protocol`, `provider`, `rate-limit`, `server-error`, `stream-interrupted`, `timeout`, `tool-contract`, or `usage-limit`. |
| `errorTag` | The provider's error type. |
| `operation` | `start` or `iterate`, for transport failures. |
| `terminalReason` | The SDK's terminal reason |
| `toolContract` | `naming` or `schema` |
| `streamInterruption` | `api-retry`, `new-attempt`, or `api-error`. |
