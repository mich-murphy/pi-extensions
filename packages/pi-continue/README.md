# pi-continue

`pi-continue` sends the agent back to work when it ends its turn while something you ordered can still go ahead.

## How it works

When a turn ends, the extension asks [Jev](https://docs.typesafe.ai/models), TypeSafe's decision model, whether an ordered step is unfinished and able to start now. If so, it adds a short automated message and Pi carries on. It reaches Jev through [Radius](https://radius.earendil.com). You don't need to set a goal: Jev reads your requests in the conversation.

The message says that it isn't from you and gives no new permission. It tells the agent not to push, merge, deploy, delete, spend, or message anyone unless you've already approved that step. If everything left needs you, it tells the agent to list its open questions together and stop.

The extension checks a turn only when all of these are true:

- The model is `claude-opus-5-6` or `gpt-6.3-astra`. Each has its own cut-off, so other models and versions aren't checked.
- The session has a user interface. Subagents and `pi -p` aren't affected.
- You didn't cancel the turn, and no message is queued.

It continues at most three times for each of your prompts, or once if the agent is waiting for something. It stops sooner if a continuation leads to no tool call. If you press Escape during the check, the turn stays ended. The automated message can still appear in the session, but the model doesn't see it. If Jev fails or takes longer than two seconds, the turn ends as normal. Pi shows a warning, and the footer says `Automatic continue: last check failed` until a check works again.

## What it sends to Radius

At the end of each checked turn, the extension sends two requests to Radius, which passes them to a provider that runs Jev. They contain parts of your messages, the agent's final messages, any compaction summary, and recent tool calls with their output. Long text is shortened.

The extension first removes text that looks like a secret, an email address, or a sign-in code. This matches patterns, so it can miss some. To send nothing from a session, run `/continue off`.

## Get started

1. [Install the Pi extensions](../../README.md#get-started).
2. In Pi, run `/login radius`, or set `RADIUS_API_KEY`.

Automatic continue is on by default.

## Turn automatic continue on or off

The following table lists the commands:

| Command | Effect |
| --- | --- |
| `/continue` | Toggles automatic continue. |
| `/continue on` | Turns automatic continue on. |
| `/continue off` | Turns automatic continue off. |

Pi saves the setting with the session, so it survives `/reload` and reopening. New, forked, and cloned sessions start with automatic continue on.

## See why it did or didn't continue

The session file records every decision as a `pi-continue-decision` entry, with the score, the cut-off, and Jev's reason. The model doesn't see these entries.

## Limitations

- It misses some early stops, and sometimes continues a turn that should have waited for you.
- Jev can score the same turn slightly differently each time, so a close call can go either way.
- The continued turn has the same tools and access as any other turn. This isn't a sandbox.

## Get help

To ask a question or report a problem, [open an issue](https://github.com/mich-murphy/pi-extensions/issues).

## License

[MIT](../../LICENSE).
