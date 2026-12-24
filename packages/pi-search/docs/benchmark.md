# History search benchmark

The benchmark checks two things: whether the model recovers facts that a compaction summary leaves out, and whether it still answers correctly when the conversation already settles the question. The histories are synthetic, so the benchmark doesn't show how often search helps in daily work.

## Run the benchmark

**Warning:** These runs use your subscription allowance, and Claude Extra Usage could bill you. Before you start, turn off Extra Usage in your Claude account. `PI_CLAUDE_ALLOW_EXTRA_USAGE=0` isn't enough, because it stops a run only after Claude reports Extra Usage. Each trial can make several requests.

Before you begin, do the following:

- Use a clean checkout, and [install the dependencies](../../../CONTRIBUTING.md#set-up).
- For Sol, sign in to your OpenAI subscription in Pi. For Opus, sign in to Claude Code.

The benchmark doesn't run in CI. Keep the output private.

1. Run the pilot, which has four trials for each model:

   ```sh
   umask 077
   out=$(mktemp -d)
   npm run -s bench:history -- pilot openai/gpt-6.2-sol > "$out/sol.jsonl"
   PI_CLAUDE_CACHE_DIAGNOSTICS_FILE="$out/opus.diag" \
     npm run -s bench:history -- pilot claude/claude-opus-5-6 > "$out/opus.jsonl"
   ```

2. Check that each file ends with a report. For Opus, also check `query.models` in the [Claude diagnostics](../../pi-claude/docs/diagnostics.md) for the model that answered. If either check fails, stop and investigate.
3. Run all the commands again with `confirmation` instead of `pilot`. Include the `mktemp` command, so that you keep the files from the pilot. This stage has 72 trials for each model.

## Read the report

The last line of each file is the report. `recall` covers facts that the summary leaves out, and `controls` covers questions that the conversation already settles. Except for `regressions`, each field in the following table is inside both `recall` and `controls`:

| Field | Meaning |
| --- | --- |
| `baseline`, `registered` | The share of correct answers without the history tools, and with the tools from this checkout. Each has an `estimate` and an `interval`. |
| `difference` | The change in that share with search, as an `estimate` and an `interval`. An interval is `null` if there are fewer than two cases. |
| `sign.probability` | The probability from a sign test across cases. |
| `first` | The number of cases that were correct on the first trial, without search and then with it. |
| `consistent` | The number of cases that were correct on every trial, without search and then with it. |
| `regressions` | The control answers that search made worse. This field is next to `recall` and `controls`, and doesn't cover omitted facts. |

## Change the default or a tool description

The existing cases have all been inspected, so use them only to check for regressions. To support a change, do the following:

1. Write new cases, with at least six omitted facts, and controls that include unresolved decisions. Freeze the cases and the change before you run them.
2. For each model separately, run each case three times without search and three times with the change. Keep every attempt, including errors. An incomplete run can't support a change.
3. If you change a tool description, also compare it with the current description, with search on for both. The benchmark itself only compares search with no search.
4. Adopt the change only if all of the following are true for both models:
   - `recall.difference.interval` is entirely above zero.
   - `recall.sign.probability` is below 0.05.
   - `regressions` is empty.
   - The `recall` trials with search have no new wrong answers.

## Results behind the default

The following table compares results without and with search. The runs used Pi 1.10.0 at medium effort, with 18 omitted-fact trials and 18 control trials for each model and condition. The model IDs are the ones from those runs.

| Model | Omitted facts, without → with search | Controls, without → with search | Median seconds for an omitted fact, without → with search |
| --- | --- | --- | --- |
| `openai/gpt-6.2-sol` | 0 → 18 | 18 → 18 | 1.31 → 3.05 |
| `claude/claude-5.5-opus` | 0 → 18 | 18 → 18 | 1.23 → 3.44 |

Two earlier versions failed the control check. The search description now tells the model to answer directly if the conversation already settles the question. That cut control lookups from 9 to 0 on Sol, and from 8 to 0 on Opus.

The tools add input even without a lookup. Median control input rose from 183 to 478 tokens on Sol, and from 1,903 to 2,690.5 tokens on Opus.

These runs used the tools directly, not through `codemode`. For the full record, see the [first history search study](https://github.com/mich-murphy/pi-extensions/blob/e3db043eda284b7eaca81e1b137b4a4c59a24f78/packages/pi-search/docs/benchmark.md) and the [study that turned search on by default](https://github.com/mich-murphy/pi-extensions/blob/e3db043eda284b7eaca81e1b137b4a4c59a24f78/packages/pi-search/docs/defaults.md).
