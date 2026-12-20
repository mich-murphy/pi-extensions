# `pi-claude` diagnostics

## Turn on diagnostics

To compare cache reuse between turns, capture `[claude-cache]` records. Use a new log in a private directory:

```sh
(umask 077; PI_CLAUDE_CACHE_DIAGNOSTICS=1 pi 2>claude-diagnostics.log)
```

To keep terminal stderr, set `PI_CLAUDE_CACHE_DIAGNOSTICS_FILE` to a private path instead. This enables cache logging and takes precedence over stderr. Pi appends JSON lines and creates new files with mode `0600`.

Cache records include counts and fingerprints, not prompt text or image bytes. Query summaries omit tool arguments and results. Review records before sharing them.

## Records

- Match `usage` and `request` records by `turn`. When less than half the prompt came from cache, check `likelyMissCause`. It's an estimate: `ttl-expired` compares the time between requests with the previous cache lifetime. For `prefix-changed`, check `prefixChange` for changes to the model, reasoning, tools or prompt.
- To see which model answered, look in `query.models` on a `usage` record or a `query` record from a failure without usage. Use `canonicalModel` when present; a selector alone doesn't confirm the resolved model.
- To investigate a rejected tool, find `pi-claude-rejected-tool` in the assistant diagnostics and match `details.toolCallId` to the call. The diagnostic omits inputs.

For field definitions, see [cache records](../cache-tracker.ts) and [query summaries](../sdk/query-diagnostics.ts).

## Failure records

Use a new log in a private directory: `(umask 077; pi 2>claude-diagnostics.log)`. Failed turns write `[claude-error]` records to redirected stderr even when cache diagnostics are off. Start with `kind`; a `stream-interrupted` record also has `streamInterruption`. For the available fields, see [failure records](../sdk/failure-diagnostics.ts).
