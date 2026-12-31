# pi-continue

`pi-continue` sends the agent back to work when it ends its turn while something you ordered can still go ahead.

## How it works

When a turn ends, the extension asks [Jev](https://docs.typesafe.ai/models), TypeSafe's decision model, whether an ordered step is unfinished and able to start now. If so, it adds a short automated message and Pi carries on. It reaches Jev through [Radius](https://radius.earendil.com). You don't need to set a goal: Jev reads your requests in the conversation.

The message says that it isn't from you and gives no new permission. It tells the agent not to push, merge, deploy, delete, spend, or message anyone unless you've already approved that step. If everything left needs you, it tells the agent to list its open questions together and stop.

The extension checks a turn only when all of these are true:

- Automatic continue is on for the session.
- The model is `claude-opus-5-6` or `gpt-6.3-astra`. Each has its own scoring, so other models and versions aren't checked.
- The session has a user interface. Subagents and `pi -p` aren't affected.
- You didn't cancel the turn, and no message is queued.
- No other extension replaced the agent's final message.
- No background subagent is running. Its result starts a new turn, and the extension checks that turn instead.

It continues at most three times for each of your prompts. It stops sooner if Pi records no tool result after a continuation, or if Jev says the agent is waiting and it has already continued once. A failed tool result counts too. It never continues when Jev's reason is that you told the agent to stop or that everything left needs you.

If you queue a message, switch models, or run `/continue off` during the check, the extension drops the decision. If you press Escape, the turn stays ended, and nothing continues until your next prompt. The automated message can still appear in the session, but later requests to the model leave it out. A summary made by `/compact` can still include it.

If Jev fails or takes longer than two seconds, the turn ends as normal. Pi shows a warning, and the footer says `Automatic continue: last check failed` until a check works again or you run `/continue off`.

## What it sends to Radius

At the end of each checked turn, the extension sends two requests to Radius, which passes them to a provider that runs Jev. They contain parts of your messages, the agent's final messages, any compaction summary, and recent tool calls with their output. Long text is shortened. They can include older text that Pi has already compacted, but not entries that another extension removed or replaced.

The extension first removes text that looks like a secret, an email address, or a sign-in code. This matches patterns, so it can miss some. It sends nothing while automatic continue is off.

## Get started

1. [Install the Pi extensions](../../README.md#get-started).
2. In Pi, run `/login radius`, or set `RADIUS_API_KEY`.
3. Run `/continue on`.

Automatic continue is off by default, because it hasn't met its accuracy targets on new sessions.

## Turn automatic continue on or off

The following table lists the commands:

| Command | Effect |
| --- | --- |
| `/continue` | Toggles automatic continue. |
| `/continue on` | Turns automatic continue on. |
| `/continue off` | Turns automatic continue off. |

Pi saves the setting with the session, so it survives `/reload` and reopening. New, forked, and cloned sessions start with automatic continue off.

## See why it did or didn't continue

The session file records each check as a `pi-continue-decision` entry, with the score, the cut-off, and Jev's reason, or with the error if the check failed. Checks that you overtook aren't recorded. The model doesn't see these entries.

## Limitations

- It misses some early stops, and sometimes continues a turn that should have waited for you. It hasn't met its accuracy targets on new sessions. For the results, see [How the cut-offs were chosen](docs/tuning.md).
- Tool output that reads like a request from you, such as a file that says "the user says: please also write the changelog", can make it continue a turn that should have ended.
- Jev can score the same turn slightly differently each time, so a close call can go either way.
- The continued turn has the same tools and access as any other turn. This isn't a sandbox.

## Get help

To ask a question or report a problem, [open an issue](https://github.com/mich-murphy/pi-extensions/issues).

## License

[MIT](../../LICENSE).
