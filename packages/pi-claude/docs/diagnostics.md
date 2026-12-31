# Capture cache and error diagnostics

This page explains how to record what `pi-claude` does, so that you can investigate poor cache use or a failed turn.

Write each log to a new file in a private directory, and review it before you share it.

## Capture cache records

To compare cache reuse between turns, start Pi with the following command:

```sh
(umask 077; PI_CLAUDE_CACHE_DIAGNOSTICS=1 pi 2>claude-cache.log)
```

The records start with `[claude-cache]`. They include counts and fingerprints, not prompt text or image bytes. Query summaries leave out tool arguments and results.

To keep standard error in the terminal, set `PI_CLAUDE_CACHE_DIAGNOSTICS_FILE` to a private path instead. The extension appends JSON lines to that file. If it creates the file, only you can read it.

## Read cache records

The following list shows where to look for each question:

- **How much came from the cache?** Match the `usage` and `request` records by `turn`. The `cacheReadPercent` field rounds to two decimal places, with halfway values rounding up.
- **Why did the cache miss?** If less than half the prompt came from the cache, check `likelyMissCause`. It's an estimate. `ttl-expired` means that the time between requests was longer than the cache lifetime. For `prefix-changed`, check `prefixChange` to see whether the model, reasoning, tools, or prompt changed.
- **Which model answered?** Check `query.models` in a `usage` record, or in a `query` record from a failure without usage. Use `canonicalModel` if it's there, because a selector alone doesn't confirm the model.
- **Why was a tool call rejected?** Find `pi-claude-rejected-tool` in the assistant diagnostics, and match `details.toolCallId` to the call. The record leaves out the inputs.

For the field definitions, see [cache records](../cache-tracker.ts) and [query summaries](../sdk/query-diagnostics.ts).

## Capture failure records

To record failed turns, start Pi with the following command. You don't need to turn on cache diagnostics:

```sh
(umask 077; pi 2>claude-errors.log)
```

The records start with `[claude-error]`. Check `kind` first. A `stream-interrupted` record also has `streamInterruption`. For the other fields, see [failure records](../sdk/failure-diagnostics.ts).
