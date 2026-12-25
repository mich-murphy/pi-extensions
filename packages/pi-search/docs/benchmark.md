# History search benchmark

The benchmark checked two things: whether the model recovered facts that a compaction summary leaves out, and whether it still answered correctly when the conversation already settles the question. The histories are synthetic, so the benchmark didn't show how often search helps in daily work.

The benchmark was retired; its [code remains in Git history](https://github.com/mich-murphy/pi-extensions/blob/fcc3e07d2defcbe07ee7c1debf2c0036ed9fd128/scripts/benchmark-history.ts).

## Results behind the default

The following table compares results without and with search. The runs used Pi 1.10.0 at medium effort, with 18 omitted-fact trials and 18 control trials for each model and condition. The model IDs are the ones from those runs.

| Model | Omitted facts, without → with search | Controls, without → with search | Median seconds for an omitted fact, without → with search |
| --- | --- | --- | --- |
| `openai/gpt-6.2-sol` | 0 → 18 | 18 → 18 | 1.31 → 3.05 |
| `claude/claude-5.5-opus` | 0 → 18 | 18 → 18 | 1.23 → 3.44 |

Two earlier versions failed the control check. The search description now tells the model to answer directly if the conversation already settles the question. That cut control lookups from 9 to 0 on Sol, and from 8 to 0 on Opus.

The tools add input even without a lookup. Median control input rose from 183 to 478 tokens on Sol, and from 1,903 to 2,690.5 tokens on Opus.

These runs used the tools directly, not through `codemode`. For the full record, see the [first history search study](https://github.com/mich-murphy/pi-extensions/blob/e3db043eda284b7eaca81e1b137b4a4c59a24f78/packages/pi-search/docs/benchmark.md) and the [study that turned search on by default](https://github.com/mich-murphy/pi-extensions/blob/e3db043eda284b7eaca81e1b137b4a4c59a24f78/packages/pi-search/docs/defaults.md).
