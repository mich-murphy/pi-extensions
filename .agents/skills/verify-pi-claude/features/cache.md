# Reuse the prompt cache

Run `"$H" cache --evidence "$E"` after Launch and Doctor. It checks allowance like `live`, copies the package to the owned snapshot, and runs `node_modules/.bin/jiti scripts/cache-probe.ts --package <snapshot>` with Sonnet at low reasoning. It sends about seven real prompts through the production runner and SDK `query`, with no proxy. Don't loop it.

| Check | Pass condition |
| --- | --- |
| `steady-read-share` | Session A turns 2 and 3 read at least 80% from cache. |
| `steady-suffix-write` | Session A turns 2 and 3 write under 1,500 cache tokens. |
| `no-side-requests` | Prompt tokens equal `modelUsage` input plus cache read and write, with one model key and `num_turns == 1`. |
| `cross-session-preamble` | Session B turn 1 reads at least 70%. |
| `fanout-read-share` | Session C, with 25 tool results a turn, reads at least 60% on turn 3. |
| `turns-completed` | Every turn ends `done` with usage. |

`cache-probe.stdout` holds per-turn usage and every check with its value and threshold. Probe exit 0 is `passed`, 1 `failed`, and 2 `blocked`, recorded in `cache-results.json`. A random nonce starts each run's system prompt.

To debug a failure, rerun the probe with `PI_CLAUDE_CACHE_DIAGNOSTICS=1` or `PI_CLAUDE_CACHE_DIAGNOSTICS_FILE=<path>`.

- The cache is best effort. Rerun once before you call a regression, and report both runs.
- Exhausted allowance mid-run is a blocker, never a pass.
- This doesn't prove other models, images, compaction, TTL expiry, every HTTP request, exact token counts, or diagnostics output.
