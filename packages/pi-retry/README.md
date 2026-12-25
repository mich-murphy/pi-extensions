<h1>
<picture>
  <source media="(max-width: 1150px)" srcset="../../docs/images/pi-retry-header-narrow.svg">
  <img src="../../docs/images/pi-retry-header.svg" alt="pi-retry">
</picture>
</h1>

`pi-retry` retries a failed turn for you, either after a usage limit resets or after a delay for a temporary provider error.

## How it works

With the default settings, Pi handles a failed turn in an interactive session in one of two ways:

<picture>
  <source media="(max-width: 1150px)" srcset="../../docs/images/retry-choice-narrow.svg">
  <img src="../../docs/images/retry-choice.svg" alt="If the failure has a reset time within 24 hours, or up to two minutes ago, Pi waits for the reset and then retries. If the reset is later, Pi does not retry. If the failure has no reset time, Pi retries only a temporary error, and only while there are attempts and time left.">
</picture>

**Figure 1.** Pi waits for a usage limit only if it resets within 24 hours. Other temporary errors use the delays in your settings.

The following diagram shows the default wait before each retry of a temporary error:

<picture>
  <source media="(max-width: 1150px)" srcset="../../docs/images/retry-delays-narrow.svg">
  <img src="../../docs/images/retry-delays.svg" alt="The waits before the eight retries are 1, 2, 5, 10, 15, 15, 15, and 15 minutes.">
</picture>

**Figure 2.** The waits add up to 78 minutes, which is inside the 120-minute window.

A retry starts a new turn. It doesn't undo tool calls or file changes from the failed one.

## Get started

1. [Install the Pi extensions](../../README.md#get-started).
2. Start Pi. In a new session, automatic retry is on by default.

## Cancel a wait

To cancel a wait but keep automatic retry on, send a new prompt. To cancel a wait and turn off automatic retry, run `/retry off`.

## Turn automatic retry on or off

The following table lists the commands:

| Command | Effect |
| --- | --- |
| `/retry` | Toggles automatic retry. If this turns it off, it also cancels any wait. |
| `/retry on` | Turns automatic retry on. |
| `/retry off` | Turns automatic retry off, and cancels any wait. |

Pi saves the setting with the session, so it survives `/reload` and reopening. New, forked, and cloned sessions start with automatic retry on.

## Change the delays

To change the delays, or to turn off retries for temporary errors only, [change the settings](docs/behavior.md#change-the-settings).

## Limitations

In print and JSON modes, the extension can report when a usage limit resets, but it never retries.

## Learn more

- [Settings, timing, and troubleshooting](docs/behavior.md)

## Get help

To ask a question or report a problem, [open an issue](https://github.com/mich-murphy/pi-extensions/issues).

## License

[MIT](../../LICENSE). The font in the images uses the [SIL Open Font License](../../docs/images/LICENSE-Monaspace.txt).
