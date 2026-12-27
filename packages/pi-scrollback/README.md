<h1>
<picture>
  <source media="(max-width: 1150px)" srcset="../../docs/images/pi-scrollback-header-narrow.svg">
  <img src="../../docs/images/pi-scrollback-header.svg" alt="pi-scrollback">
</picture>
</h1>

`pi-scrollback` shows which prompt you're reading the output of when you scroll back in Pi's fullscreen mode.

## How it works

When you scroll back, the extension adds a row at the top of the screen. The row shows the prompt for the text at the top of the screen, which might not be the prompt for a reply lower down. It disappears when that prompt comes back into view, and when you return to the end of the transcript.

## Get started

Before you begin, make sure that Pi uses fullscreen mode, which is the default. If you changed it, run `/settings`, and set **TUI mode** to `fullscreen`.

1. [Install the Pi extensions](../../README.md#get-started).
2. In a long reply, scroll back until the prompt is above the screen. The row is on by default.

## Turn the row on or off

The following table lists the commands.

| Command | Effect |
| --- | --- |
| `/scrollback` | Toggles the row. |
| `/scrollback on` | Turns the row on. |
| `/scrollback off` | Turns the row off. |

Pi saves the setting with the session, so it survives `/reload` and reopening. New, forked, and cloned sessions start with the row on.

## Limitations

The row doesn't appear in the following cases:

- The terminal is too short.
- The extension doesn't recognize Pi's screen layout, for example after an upgrade.

## Learn more

- [BlockLune's `pi-sticky-header`](https://github.com/BlockLune/pi-sticky-header), the layout research behind this extension

## Get help

To ask a question or report a problem, [open an issue](https://github.com/mich-murphy/pi-extensions/issues).

## License

[MIT](../../LICENSE). The font in the images uses the [SIL Open Font License](../../docs/images/LICENSE-Monaspace.txt).
