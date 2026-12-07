# Recover invalid tool input in Pi

Pi, not the SDK's internal loop, must persist a rejected call and its failed result, then make a separate request for the correction. Acceptance needs both a live missing-arguments run and an offline fixture with the real SDK and Claude Code parser. It doesn't claim natural malformed generation.

## Drive

Read `scripts/recovery-probe.ts` and `scripts/parser-transport.ts` before you approve prompts. The parent or user owns approval. From a fresh launch, run:

```sh
"$H" recovery --evidence "$E" --approve-recovery-live
```

`live` and `all` run it too. Without approval, they block before any subprocess. To run one case, use one of these:

```sh
"$H" recovery --evidence "$E" --approve-recovery-live --recovery-case missing-arguments
"$H" offline-recovery --evidence "$E"
```

A single case can pass, but aggregate recovery then reports blocked. `offline-recovery` makes no subscription call.

## Live fault injection

Haiku 4.5 with reasoning off, at most three queries, a 180-second deadline, and only the pure `contract_probe` tool. Only the first `PreToolUse` input is replaced with a value missing a required field. Label it fault-injected.

## Offline parser fixture

A separate process runs with an empty owned HOME, isolated Pi state, a dummy key, and only basic host variables. The fixture listens on `127.0.0.1`, accepts exactly three Messages requests, and never logs request bodies:

1. A `tool_use` response with invalid `input_json_delta`, not a truncated stream. The real SDK and Claude Code must fail to parse it, skip `PreToolUse`, send the error batch to the production hook, and honour `continue: false`.
2. A valid corrected call, deferred through `PreToolUse`.
3. A final text marker after Pi's corrected call runs once.

Output budgets stay at 2,048. Don't retry forced truncation.

## Required observations

- Invalid calls run zero times. The corrected call runs exactly once, after the session reopens with the reserved error result.
- Before query 2, a disk write and reopen show the reserved call and `isError` result. The final reopen adds the corrected result and the clean `RECOVERY_OK` answer.
- Each query has exactly one main-loop `message_start` and one usage model. Keep raw `numTurns`.
- Offline query 1 has zero pre-hooks, one batch, one uncaptured entry, and one JSON parsing error. The fixture sees three requests and nothing else.
- A batch stop needs the local marker, `hook_stopped`, and a stop reason other than length. `is_error` still fails.

## Evidence and limits

`recovery-missing-arguments.stdout` and `recovery-offline-parser.stdout` hold only labels, counts, enums, and token totals. They hold no IDs, arguments, prompts, raw errors, or credentials. Cleanup removes the session files and keeps the summaries.

This doesn't prove arbitrary malformed JSON, approval UI, installation, images, compaction, or cancellation. Only a fresh full `all` exit 0 satisfies the merge gate.

`npm test -- packages/pi-claude/test/sdk-offline-siblings.test.ts` adds offline regression cases on macOS. It doesn't replace the live gate.
