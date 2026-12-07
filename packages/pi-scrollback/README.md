# `pi-scrollback`

When you scroll back through a Pi session, shows the prompt you're reading under in a muted row at the top of the screen.

## Requirements

Pi must run in fullscreen mode, the default. If you changed it, set `tuiMode` to `fullscreen` in `/settings` or start Pi with `--tui-mode fullscreen`. Other modes show no row.

## Usage

The row appears when the prompt that owns the visible content scrolls off screen. It hides when you return to the live end.

| Command | Effect |
| --- | --- |
| `/scrollback` | Toggles the row for this session. |
| `/scrollback on` | Shows the row. This is the default. |
| `/scrollback off` | Removes the row. |

The setting isn't saved.

## Limitations

The extension relies on undocumented parts of Pi's screen layout, so a Pi upgrade can break it. If it doesn't recognise the layout, it leaves Pi unchanged and shows no row.

## Credit

[BlockLune/pi-sticky-header](https://github.com/BlockLune/pi-sticky-header) informed the research into Pi's layout.
