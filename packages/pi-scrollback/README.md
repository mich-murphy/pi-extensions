# `pi-scrollback`

Shows the prompt for the output you're viewing when you scroll back in Pi's fullscreen terminal UI.

## Before you begin

To use fullscreen mode, run `pi --tui-mode fullscreen` or set `tuiMode` to `fullscreen` in `/settings`.

## Get started

[Install the Pi extensions](../../README.md#get-started) and scroll back in fullscreen mode. The row is on by default.

## Commands

Use these commands to control the row without saving the setting:

| Command | Effect |
| --- | --- |
| `/scrollback` | Toggles the row. |
| `/scrollback on` | Enables the row. |
| `/scrollback off` | Disables the row. |

## How it works

The row shows the prompt for the visible output once that prompt scrolls offscreen. The row hides when you return to the live end.

## Limitations

If a Pi upgrade changes the layout and the extension no longer recognizes it, the row doesn't appear.

## Learn more

For the layout research behind the extension, see [BlockLune's `pi-sticky-header`](https://github.com/BlockLune/pi-sticky-header).

## Get help

To ask a question or report a problem, see [Get help](../../README.md#get-help).
