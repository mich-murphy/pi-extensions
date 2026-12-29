# How the cut-offs were chosen

`pi-continue` turns Jev's answers into one score for each model and continues when the score reaches that model's cut-off. This page says which values were fitted, how they did on new turns, and when to measure again.

## What is fitted and what is a safeguard

The following table lists the values that affect a decision:

| Value | Where | Kind |
| --- | --- | --- |
| Score formula and cut-off for each model | `MODEL_SCORING` in `decision.ts` | Fitted to labelled turns |
| Rubric, questions, and reasons | `rubric.ts`, `decision.ts` | Wording that the cut-offs depend on |
| Text limits and run facts | `classifier-input.ts`, `decision.ts` | Input that the cut-offs depend on |
| Reasons that never continue | `NEVER_PUSH` in `decision.ts` | Safeguard, added after seeing replay results |
| No check while a background subagent runs | `index.ts` | Safeguard, added after the test on new turns |
| Three continuations per prompt, two-second limit, no retries | `index.ts`, `decision.ts` | Safeguards, not optimized |

## How it did on new turns

Two chat models labelled each turn as push or leave under the same rubric, and a third settled ties. No person checked the labels. The targets were at least 80% precision, at least 70% recall, and wrong continuations on at most 5% of turns that were blocked, waiting, or told to stop.

**Neither model has met them.**

- **Opus 5.6:** tested once on 106 turns made after the cut-offs were fixed. On the 68 turns first counted as having no subagent running, precision was 64% and it wrongly continued 42% of the blocked turns.
- **Astra 6.3:** an earlier prototype with the same questions and cut-offs caught 64 of 68 early stops, all from one session, but wrongly continued 1 of 7 blocked turns. There has been no test since.

All the wrong Opus continuations came while a background subagent was running, so the extension now makes no check then. On the same 106 turns, that leaves no wrong continuations and catches 24 of 43 early stops (56%), or 24 of the 30 it checks. The rule was chosen after seeing this result, so it still needs a test on turns that nobody has looked at.

The labelled turns contain private conversations, so they aren't in this repository.

## When to measure again

Repeat the measurement before you add a model, move to a new model version, or change a fitted value, the rubric, a question, or Jev's input. Radius offers Jev without a version number, so also repeat it if the scores in `pi-continue-decision` entries shift.

1. Collect finished turns from whole sessions that weren't used before.
2. Write down the targets, the exclusions, and the number of sessions you need.
3. Label every turn before you score any of them.
4. Choose the formula and cut-off on some sessions, and test them once on the others.
5. Report the result even if it misses a target. Don't move a target or a label afterwards.

A change that only renames or moves code doesn't need this. Check instead that the requests to Jev and the decisions are identical before and after.
