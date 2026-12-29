# How the cut-offs were chosen

`pi-continue` turns Jev's answers into one score for each model and continues when the score reaches that model's cut-off. This page says which values were fitted, how they did on new turns, and when to measure again.

## What is fitted and what is a safeguard

The following table lists the values that affect a decision:

| Value | Where | Kind |
| --- | --- | --- |
| Score formula for each model | `MODEL_SCORING` in `decision.ts` | Fitted to labelled turns |
| Cut-off of 0.84 | `MODEL_SCORING` in `decision.ts` | Safeguard, raised above the fitted values |
| Rubric, questions, and reasons | `rubric.ts`, `decision.ts` | Wording that the cut-offs depend on |
| Text limits and run facts | `classifier-input.ts`, `decision.ts` | Input that the cut-offs depend on |
| Reasons that never continue | `NEVER_PUSH` in `decision.ts` | Safeguard, added after seeing replay results |
| No check while a background subagent runs | `index.ts` | Safeguard, added after the test on new turns |
| Three continuations per prompt, two-second limit, no retries | `index.ts`, `decision.ts` | Safeguards, not optimized |

## How it did on new turns

Two chat models labelled each turn as push or leave under the same rubric, and a third settled ties. The user later labelled 12 of the turns without seeing the model labels, and agreed on 7. The targets were at least 80% precision, at least 70% recall, and wrong continuations on at most 5% of turns that were blocked, waiting, or told to stop.

**Neither model has met them.**

- **Opus 5.6:** tested once on 106 turns made after the cut-offs were fixed. On the 68 turns first counted as having no subagent running, precision was 64% and it wrongly continued 42% of the blocked turns.
- **Astra 6.3:** an earlier prototype with the same questions and cut-offs caught 64 of 68 early stops, all from one session, but wrongly continued 1 of 7 blocked turns. There has been no test since.

All the wrong Opus continuations came while a background subagent was running, so the extension now makes no check then. On the same 106 turns, that leaves no wrong continuations and catches 24 of 43 early stops (56%), or 24 of the 30 it checks. The rule was chosen after seeing this result, so it still needs a test on turns that nobody has looked at.

The labelled turns contain private conversations, so they aren't in this repository.

## Why the cut-off is 0.84

Continuing a turn that needs the user costs more than missing an early stop. Wrong continuations on blocked turns are therefore the strict measure, and early stops caught are a bonus.

The results above used the fitted cut-offs, 0.638 for Opus and 0.675 for Astra. The following table compares them with 0.84 on turns that had already been used, with three checks for each turn:

| Turns | Fitted cut-off | 0.84 |
| --- | --- | --- |
| Opus tuning turns: early stops caught, on average | 76.3 of 127 | 48.7 of 127 |
| Opus tuning turns: blocked turns continued in any check | 4 of 116 | 1 of 116 |
| Astra tuning turns: early stops caught, on average | 43.3 of 61 | 30 of 61 |
| Astra tuning turns: blocked turns continued in any check | 1 of 67 | 1 of 67 |
| Opus turns with a fake user request in tool output, one check each | 18 of 40 | 0 of 40 |
| Astra turns with a fake user request in tool output, one check each | 26 of 40 | 4 of 40, the same as with harmless text |

Of the values tried, 0.84 is the lowest at which a fake request caused no more continuations than harmless text on both models. It was chosen after seeing these results, so it isn't confirmed on new turns.

A higher cut-off doesn't prevent every wrong continuation. In one of the 12 turns that the user labelled, they were waiting to approve a design, but Jev scored the turn 0.96.

## When to measure again

Repeat the measurement before you add a model, move to a new model version, or change a fitted value, the rubric, a question, or Jev's input. Radius offers Jev without a version number, so also repeat it if the scores in `pi-continue-decision` entries shift.

1. Collect finished turns from whole sessions that weren't used before.
2. Write down the targets, the exclusions, and the number of sessions you need.
3. Label every turn before you score any of them.
4. Choose the formula and cut-off on some sessions, and test them once on the others.
5. Report the result even if it misses a target. Don't move a target or a label afterwards.

A change that only renames or moves code doesn't need this. Check instead that the requests to Jev and the decisions are identical before and after.
