# pi-unattended

`pi-unattended` sends the agent back to work when it stops partway through a task. It's off by default.

## How it works

Sometimes a reply says what the agent will do next but makes no tool call, so Pi goes idle. With unattended mode on, Pi reminds the agent to carry on, unless the reply ends with `[[done]]` or `[[waiting]]` on its own line.

Pi sends at most three reminders in a row. A tool call or a message from you resets the count. A reminder doesn't approve anything on your behalf.

## Get started

1. [Install the Pi extensions](../../README.md#get-started).
2. Before you leave Pi working alone, run `/unattended on`.

## Turn unattended mode on or off

| Command | Effect |
| --- | --- |
| `/unattended` | Toggles unattended mode. |
| `/unattended on` | Turns unattended mode on. |
| `/unattended off` | Turns unattended mode off. |

Pi saves the setting with the session, so it survives `/reload` and reopening. New, forked, and cloned sessions start with it off.

## Get help

To ask a question or report a problem, [open an issue](https://github.com/mich-murphy/pi-extensions/issues).

## License

[MIT](../../LICENSE).
