# pi-finish

`pi-finish` continues a turn that ends right after the model says it's starting something.

## How it works

Sometimes a model writes "I'm running the tests now" and ends its turn without calling a tool, so the work never starts. When that happens, the extension adds a short automated message and Pi carries on. The message says that it isn't from you, gives no new permission, and tells the model not to push, merge, deploy, or delete anything that you haven't approved.

The extension continues a turn only when all of these are true:

- The last paragraph says "I'm" or "I am" doing something, and has none of the usual wording for handing back to you or waiting for someone.
- The reply has no question mark outside code and links.
- No queued message is ready to run.
- The session has a user interface. Subagents and `pi -p` aren't affected.

It continues at most three times for each of your prompts, and stops sooner if a continuation leads to no tool call.

## Get started

1. [Install the Pi extensions](../../README.md#get-started).
2. Start Pi. Automatic continue is on by default.

## Turn automatic continue on or off

The following table lists the commands:

| Command | Effect |
| --- | --- |
| `/finish` | Toggles automatic continue. |
| `/finish on` | Turns automatic continue on. |
| `/finish off` | Turns automatic continue off. |

Pi saves the setting with the session, so it survives `/reload` and reopening. New, forked, and cloned sessions start with automatic continue on.

## Limitations

- It matches wording. It doesn't judge whether the whole task is done, and it misses early stops that don't end with "I'm doing" something.
- It can mistake a wait for work if the wording is unusual. The automated message tells the model to stop again in that case.
- It can't see subagents, background commands, or CI runs, so it can continue a turn that was waiting for one. That usually costs one extra reply.
- It can continue a turn after you cancel an automatic compaction. Press Esc again to stop it.
- The continued turn has the same tools and access as any other turn. This isn't a sandbox.

## Get help

To ask a question or report a problem, [open an issue](https://github.com/mich-murphy/pi-extensions/issues).

## License

[MIT](../../LICENSE).
