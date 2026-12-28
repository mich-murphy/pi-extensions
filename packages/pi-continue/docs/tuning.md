# How the cut-offs were chosen

`pi-continue` turns Jev's answers into one score for each model and continues when the score reaches that model's cut-off. This page says what was measured, what wasn't, and what to repeat when something changes.

## What is fitted and what is a safeguard

The following table lists the values that affect a decision:

| Value | Where | Kind |
| --- | --- | --- |
| Score formula and cut-off for each model (`0.638` Opus, `0.675` Astra) | `MODEL_SCORING` in `decision.ts` | Fitted to labelled turns |
| Rubric, questions, and reasons | `rubric.ts`, `decision.ts` | Wording that the cut-offs depend on |
| Text limits and run facts | `classifier-input.ts`, `decision.ts` | Input that the cut-offs depend on |
| Reasons that never continue | `NEVER_PUSH` in `decision.ts` | Safeguard, added after seeing replay results |
| No check while a background subagent runs | `index.ts` | Safeguard, added after the test on new turns |
| Three continuations per prompt, two-second limit, no retries | `index.ts`, `decision.ts` | Safeguards, not optimized |

## What was measured

Two chat models labelled each turn as push or leave under the same rubric, and a third settled ties. No person checked the labels. The targets were set first: at least 80% precision, at least 70% recall, and wrong continuations on at most 5% of turns that were blocked, waiting, or told to stop.

The following table shows the current code on saved turns from one computer, as the mean of three runs:

| | Opus 5.6 | Astra 6.3 |
| --- | --- | --- |
| Early stops caught | 76.3 of 127 (60%) | 43.3 of 61 (71%) |
| Wrong continuations | 3.7 | 4.0 |
| Wrong when blocked, waiting, or told to stop | 2.0 of 79 (2.5%) | 1.0 of 58 (1.7%) |

These turns were also used for tuning, so expect lower results on new sessions. An earlier prototype with the same questions and cut-offs missed the targets:

- **Opus:** on tuning turns from two computers, it caught 59% of early stops and wrongly continued 6.9% of blocked turns.
- **Astra:** on turns kept out of tuning, it caught 64 of 68 early stops, all from one session, but wrongly continued 1 of 7 blocked turns.

## Test on new turns

The code was then tested once on 106 Opus turns made after the cut-offs were fixed, with the targets, labels, and scoring rules set first. There were no new Astra turns. **It failed.** On the 68 turns first counted as having no subagent running, it caught 25 of 31 early stops (81%), but precision was 64% and it wrongly continued 42% of the turns that were blocked, waiting, or told to stop.

All the wrong continuations came while a background subagent was running. The tuning turns had none, and the count behind the 68 had missed resumed subagents. The following table regroups all 106 turns by the extension's own count, as the mean of three runs:

| | Early stops caught | Wrong continuations |
| --- | --- | --- |
| No subagent running (48 turns) | 24 of 30 | 0 |
| Subagent running (58 turns) | 10.3 of 13 | 35.3 |

The extension now makes no check while a background subagent runs. That rule was chosen after seeing this result, so it still needs a test on turns that nobody has looked at. Only 4 of the 106 turns came from sessions that weren't used for tuning.

The labelled turns contain private conversations, so they aren't in this repository.

## When to measure again

Repeat the measurement before you add a model, move to a new model version, or change a fitted value, the rubric, a question, or Jev's input. Radius offers Jev without a version number, so also repeat it if the scores in `pi-continue-decision` entries shift.

1. Collect finished turns from whole sessions that weren't used before.
2. Write down the targets, the exclusions, and the number of early stops you need.
3. Label every turn before you score any of them.
4. Choose the formula and cut-off on some sessions, and test them once on the others.
5. Report the result even if it misses a target. Don't move a target or a label afterwards.

A change that only renames or moves code doesn't need this. Check instead that the requests to Jev and the decisions are identical before and after.
