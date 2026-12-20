# `pi-scrollback`

## Requirements

Run `pi --tui-mode fullscreen`, or set `tuiMode` to `fullscreen` in `/settings`.

## Usage

While you scroll back, the row shows the prompt that owns the visible output, once that prompt has scrolled off screen. It hides at the live end. `/scrollback` toggles the row; `/scrollback on` (default) and `/scrollback off` set it for the session only.

## Limitations

If a Pi upgrade changes the screen layout and the extension no longer recognises it, no row appears.

## Credit

Layout research: [BlockLune/pi-sticky-header](https://github.com/BlockLune/pi-sticky-header).
