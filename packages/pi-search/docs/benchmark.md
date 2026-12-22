# Benchmark history search

The benchmark checks whether the history tools recover facts that a compaction summary left out, without harming answers that are still visible. Its histories are synthetic, so it doesn't show how often search helps in daily work.

## Run it

These commands use subscription allowance and need a local Pi or Claude Code login. They don't run in CI. Use a clean checkout and keep the outputs private. Extra Usage could bill you for these runs. Turn it off in your Claude account: `PI_CLAUDE_ALLOW_EXTRA_USAGE=0` only stops a run after a request has already used it.

Start with `pilot`, which runs four trials per model to check the wiring:

```sh
umask 077
out=$(mktemp -d)
npm run -s bench:history -- pilot openai/gpt-6.2-sol > "$out/sol.jsonl"
PI_CLAUDE_CACHE_DIAGNOSTICS_FILE="$out/opus.diag" \
  npm run -s bench:history -- pilot claude/claude-opus-5-6 > "$out/opus.jsonl"
```

If both pilots finish, run `confirmation` with new output files. It runs 72 trials per model.

In the last line of each file, `baseline` has no history tools and `registered` has this checkout's. `first` and `consistent` list counts in that order. `regressions` lists control answers that search made worse. Check `query.models` in the [Claude diagnostics](../../pi-claude/docs/diagnostics.md) for the model that answered.

## Change the default or a tool description

Every existing case has been inspected, so use them only as regression checks. To support a change:

1. Write fresh cases with at least six omitted facts, plus controls that include unresolved decisions. Freeze the cases and the change before you run them.
2. Run three trials per case and arm, on each model separately. Keep every attempt, including errors. An incomplete run can't support a change.
3. Adopt the change only if, on both models, the omitted-fact interval is above zero, its sign probability is below 0.05, and there are no new wrong answers or control regressions.

## Results behind the default

On Pi 1.10.0 at medium effort, with 18 omitted-fact trials and 18 control trials per arm:

| Model | Omitted facts, without → with search | Controls, without → with search | Median recall seconds |
| --- | --- | --- | --- |
| `openai/gpt-6.2-sol` | 0 → 18 | 18 → 18 | 1.31 → 3.05 |
| `claude/claude-5.5-opus` | 0 → 18 | 18 → 18 | 1.23 → 3.44 |

Two earlier versions failed the control check. The shipped search description tells the model to answer directly when the conversation already settles the question. That cut control lookups from 9 to 0 on Sol and from 8 to 0 on Opus. Even without a lookup, the tools raised median control input from 183 to 478 tokens on Sol and from 1,903 to 2,690.5 on Opus.

These live runs used direct tools, not `codemode`. For the full record, see the [first study](https://github.com/mich-murphy/pi-extensions/blob/e3db043eda284b7eaca81e1b137b4a4c59a24f78/packages/pi-search/docs/benchmark.md) and the [follow-up](https://github.com/mich-murphy/pi-extensions/blob/e3db043eda284b7eaca81e1b137b4a4c59a24f78/packages/pi-search/docs/defaults.md).
