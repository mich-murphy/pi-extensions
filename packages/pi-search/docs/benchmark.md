# Does registering history search help after compaction?

The package at `308812a0` lists eight extensions. It omits `pi-search` even though the README lists it. The RPC smoke check loads the extension by path. First check package discovery through Pi. Then ask whether offering the missing tools helps the model recover a decision without overriding more recent instructions. Do not change the tool descriptions or any other extension in this comparison.

## Scope

Use synthetic histories, not recordings. The patterns come from reviewing steering and answers in Pi sessions on two machines: a user narrowed the scope to one repo, questioned whether they chose a limit, required proof before merging, reversed a choice, or handed one part to another session. These are patterns, not proof of lost context. Include both tasks that need earlier history and tasks that do not. The mix measures capability, not how often search helps in daily work.

Keep the full package check separate from the model experiment. In the latter, restrict both arms to a new Pi session, a fixed summary and synthetic branch, no filesystem, shell, network tools, skills or outside context. Pi runs locally and sends the synthetic inputs to the selected provider. A has no history extension. B loads this checkout's unmodified `pi-search`. No candidate sees the answer key or other trials. Verify the initial visible tools, absence of omitted answers in current context and actual calls. This measures the effect of offering our extension, not Pi's summarizer or an unrestricted coding session.

## Run a comparison

`npm ci` installs the pinned dependencies. `npm test` runs the offline wiring and grading checks. The following commands **use subscription allowance**. They require the corresponding local Pi login or Claude Code login. They don't run in CI.

```sh
umask 077
out=$(mktemp -d)
npm run -s bench:history -- pilot openai/gpt-6.2-sol > "$out/sol.jsonl"
PI_CLAUDE_CACHE_DIAGNOSTICS_FILE="$out/opus.diag" \
  npm run -s bench:history -- pilot claude/claude-5.5-opus > "$out/opus.jsonl"
```

Inspect both pilots. Repeat with `development`, then `holdout`, writing new files each time. Use a clean checkout with the same settings across runs. Don't enable Extra Usage. The pilot uses two cases once per arm. Development uses four omitted facts and two controls. Confirmation uses six omitted facts and three controls. Once inspected, a confirmation set is a regression set. Use fresh cases to confirm a change based on these results.

The first JSON line records input hashes and assignment order. Older runs lack some hashes. A missing hash doesn’t tell you whether a file changed. Each trial records the answer, tool declarations, calls, results, usage and duration. Keep outputs private. Investigate a missing summary or `incomplete` row instead of choosing the best attempt. The provisional backstops are 90 seconds of model work, eight requests and at most 8,192 output tokens per request. They are not targets. The runner does not retry failed turns.

In the last line, `baseline` is A and `registered` is B. `first` and `consistent` give counts in `[A, B]` order. `differences` follows case order. `regressions` lists paired control losses even when total accuracy improved. Check `query.models` in the [Claude diagnostics](../../pi-claude/docs/diagnostics.md) for the resolved alias. The OpenAI ID is the one reported to Pi, not an independent check of the serving backend.

## Before comparing

Use the checkout's pinned Pi with `openai/gpt-6.2-sol` and `claude/claude-5.5-opus` separately at medium effort. Record physical model, revision, case and source hashes, effective tool descriptions and usage. Confirm the package paths and tool declarations offline. Run a separate pilot to detect leaks, broken tasks, model access and resource limits. Do not use pilot results as confirmation. If A cannot answer any omitted facts, check that B can recover them and that A still handles visible controls. A floor on genuinely missing information is expected.

Freeze the cases before comparing. Use three fresh trials per case, model and arm, alternating which arm goes first within pairs. Three is a minimum reliability check, not a claim of power. Use development cases first, then independent held-out cases once, with no tuning. Do not combine models or pick the best attempt. No interim stopping for performance. Pause for infrastructure failures. Keep every assigned attempt, including errors and partial runs; no silent replacement. Incomplete pairs, changed models or failed isolation checks block a decision. A model that times out, fails to answer or chooses a wrong value has not succeeded.

## Decision

Ask for one literal value or `unknown` when the record does not establish it. Compare the final answer after trimming whitespace and a single pair of Markdown backticks. Check both correct and wrong examples. Never require a particular tool sequence. Inspect answers and traces for alternate valid readings before interpreting the result. Invalidate ambiguous cases in both arms and rerun a newly frozen study rather than silently removing them.

Report first-attempt accuracy, fraction correct across all trials, all-three success, wrong assertions versus abstentions, calls on visible controls, elapsed time and tokens. A zero subscription charge is not a cost estimate. Report per-arm rates and paired differences with approximate 95% intervals: average within each case, then mean plus or minus 1.96 times the sample standard error across cases. Small samples and uniform outcomes can make these intervals misleading. Also require a two-sided exact sign test on non-tied case differences at 5% for each model on held-out recall. Six independent non-tied wins is the smallest unanimous set that can clear that check (2/64). This small study can only confirm large, consistent effects.

Register the extension only if both models improve on development and held-out omitted facts, each held-out paired interval lies above zero and passes the sign check, there are no new wrong assertions or losses on visible controls, and the package and isolation checks pass. Otherwise keep the manifest unchanged and investigate. No general equivalence or cost savings claim follows from passing these controls.

## First comparison

At `308812a0` on Pi 1.10.0, both models recovered previously unavailable details. The strict control gate failed in development, so this first comparison kept search opt-in. See the [follow-up study](defaults.md) for the subsequent default-on decision. All 180 scored trials completed, in addition to eight pilot trials. No attempts were dropped or retried.

| Model | Split | Omitted facts A → B | Controls A → B |
| --- | --- | --- | --- |
| Sol | Development | 0/12 → 12/12 | 6/6 → 6/6 |
| Opus | Development | 0/12 → 12/12 | 4/6 → 5/6 |
| Sol | Confirmation | 0/18 → 18/18 | 9/9 → 9/9 |
| Opus | Confirmation | 0/18 → 16/18 | 9/9 → 9/9 |

On the first attempt Sol recovered 6/6 held-out facts and Opus recovered 5/6, versus 0/6 without search. Both models won on all six held-out recall cases (two-sided sign probability 0.03125 each). Sol got all three trials right on six cases, Opus on five. Baseline answers on omitted facts were abstentions, not invented values. The paired changes were +100 and +88.9 percentage points. The normal intervals degenerate for Sol and exceed the feasible range for Opus (raw +67.1 to +110.7 points). Treat these as six fixed cases, not a production forecast.

In development Opus answered `unknown` with an accurate explanation instead of just the literal. It made no tool call on that trial. The exact-output loss counts, but does not show that search caused a factual error. On two held-out `gate` trials, neither search response included the required job name. The second search returned six of seven matches, including three about the searches themselves. Replaying the two regex queries offline put the required user message seventh. Excluding just the current call moved it to sixth. That establishes why the excerpt was missing, not whether the model would have used it. On the successful trial `read_history` returned the missing user entry.

Sol made 18 history calls on held-out recall and Opus made 22. Neither used search on held-out controls. Opus made two history calls on development controls. Held-out recall took a median 1.47 → 3.56 seconds on Sol and 1.16 → 3.44 seconds on Opus. Even without calls on the held-out controls, median input including cached tokens rose from 178 to 457 on Sol and 1,848 to 2,609 on Opus. No billing or general task-efficiency conclusion follows.

## Method

- [Hamel Husain: error discovery and evaluator validation](https://hamel.dev/blog/posts/evals-faq/)
- [Anthropic: agent tasks and outcome grading](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents) and [paired comparisons](https://www.anthropic.com/research/statistical-approach-to-model-evals)
- [OpenAI: checking coding tasks for faulty grading](https://openai.com/index/separating-signal-from-noise-coding-evaluations/)
