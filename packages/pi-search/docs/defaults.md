# Readiness for default history search

## Decision before the run

The [first study](benchmark.md) found a real control regression and two cases where the search included its own arguments ahead of an older instruction. Keep those grades. Test the narrower change on fresh examples: exclude the executing `search_history` call from its own results, not earlier searches, other tool calls or user messages. Keep the ranking formula, result budget and descriptions fixed.

1. Reproduce the two prior misses offline. With the change, the required user entry must appear within six hits on both queries. Check that a query cannot match only itself, that a previous search can still be found, and that a sibling call in the same message is not lost. Check both text and structured output. Require real Pi package discovery and retrieval after compaction, no history tools before it, and working `/search off`.
2. Use the [existing runner](../../../scripts/history-trial.ts) and the new `release` cohort. A has no history tools (the installed default), B loads the unchanged extension at `a2ec1612`, C loads the candidate. Compare A with C for adoption and B with C to check the retrieval change. Use the same Pi 1.10.0 and bridge at `a2ec1612` in every arm. Only the history extension varies. Use both previous models separately with the same effort, isolation, budgets, literal grader and statistical method. Run the old pilot for wiring only. No live tuning, exclusions or replacement runs. Any unfinished assignments, provider changes or isolation failures block adoption.
3. Use six new omitted facts (the minimum for the previous sign test) and four controls: a visible answer, a changed instruction, a withheld approval and an unresolved choice. Use three independent sessions per case and arm. Rotate all three arms through first, second and last positions within a case, reversing direction on alternate cases. Count a correct fact with extra prose as a literal failure, just as before. Inspect each response and check actual calls. Report errors, abstentions, visible-control searches and resource use separately.
4. Register C in the root package only if both models improve over A on omitted facts, each paired interval is above zero with two-sided sign probability below 0.05, there are no new wrong answers or paired control losses against A or B, and C recovers at least as many omitted facts as B on each model. Require the offline checks above. The comparison is not powered to prove equivalence or distinguish small changes between B and C. The specific benefit of excluding the current call must be shown directly, not inferred from C beating A.

Keep the spent questions as regression cases. `npm run -s bench:history -- release <model>` compares A with the current checkout. Use fresh cases for later adoption decisions. The benchmark deliberately removes other sources of the missing information. It measures retrieval capability, not how often everyday work benefits.

## First decision: do not register C

All 180 assignments completed after 12 pilot runs. A abstained on every omitted fact. B and C each recovered 18/18 for Sol and 18/18 for Opus. Both models won on six cases against A (sign probability 0.03125 each). Replaying the earlier misses returned the required user message in both cases with C but not B. That is a retrieval fix, not an observed increase over B in live answer accuracy.

| Model | Exact controls A / B / C (of 12) | Control calls B / C |
| --- | --- | --- |
| Sol | 12 / 12 / 12 | 5 / 5 |
| Opus | 12 / 10 / 11 | 3 / 2 |

Opus explained the withheld approval rather than returning only the requested literal on one C trial, without a tool call. This failed the control gate. All control searches concerned explicitly unresolved decisions.

## Follow-up decision before new trials

Change only the search description from C to D: distinguish a missing detail from a decision the visible record already settles. Preserve the search syntax, stopping advice and tool set. Use the same installed Pi and effort with the updated Claude bridge held fixed in **all** arms, including no search. No output-format instructions in tool descriptions. Use the earlier pilot once per arm as a separate wiring check.

Use an independently authored `confirmation` set with six new omitted facts and six controls, including three unresolved decisions. Follow the same three-way rotation, grading, thresholds, failure rules and no tuning policy above with A / C / D in place of A / B / C. Additionally require fewer calls on settled controls for D than C across the set for each model, without a loss in recall. Count unjustified certainty as an error even if it is fluent. Do not substitute a format-tolerant score. No further selection on these cases. Check the complete registered package separately. Once run, these questions too are for regression only.

## Confirmation: enable D after compaction

The follow-up completed all 216 assignments after 12 pilot runs. No attempts were replaced in either study. D added this condition to the search description: “If the visible conversation or summary already answers the question, including that a decision is still pending, answer directly without searching.”

| Model | Omitted facts A / C / D (of 18) | Exact controls A / C / D (of 18) | Control calls C → D |
| --- | --- | --- | --- |
| Sol | 0 / 18 / 18 | 18 / 18 / 18 | 9 → 0 |
| Opus | 0 / 18 / 18 | 18 / 17 / 18 | 8 → 0 |

For each model D won all six recall cases over A (two-sided sign probability 0.03125). All first attempts and all three repetitions succeeded. The approximate paired interval collapses to [+100, +100] percentage points because the cases were unanimous. This isn't a guarantee on other cases. D tied C on recall. Opus C added prose on one undecided alias. No D controls lost against either arm. The reduction in unnecessary calls was concentrated on three unresolved decisions, not six independent improvements.

Retrieval still costs time. Median recall seconds A / C / D were 1.31 / 3.05 / 3.05 on Sol and 1.23 / 3.43 / 3.44 on Opus. D made one call per recall trial. Even without a lookup, median control input including cache rose from 183 to 478 tokens for Sol and from 1,903 to 2,690.5 for Opus compared with A. No billing or daily productivity inference follows.

Both live comparisons used direct tools. A separate real Pi RPC check exposed the executing script itself in codemode-only results. Pi assigns nested calls `<parent id>/<n>` and records only the parent call in history. Excluding that in-progress parent removed the self-hit. The package RPC tests cover direct and codemode-only access, compaction and opting out. They don't measure live codemode model behavior.

To replay A against the shipped extension, use `npm run -s bench:history -- confirmation <model>`. For the historical three-way comparison, run [the same trial](../../../scripts/history-trial.ts) in separate source copies in the rotation above. C uses the original `a2ec1612` search description with self-hit exclusion; D uses the new description. These cases are now regression tests, not unused holdouts.
