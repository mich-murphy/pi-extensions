<h1>
<picture>
  <source media="(max-width: 1150px)" srcset="../../docs/images/pi-coffee-header-narrow.svg">
  <img src="../../docs/images/pi-coffee-header.svg" alt="pi-coffee">
</picture>
</h1>

`pi-coffee` keeps your Mac awake while Pi works.

## How it works

When Pi starts a turn or a compaction, the extension runs the macOS `caffeinate` tool. When Pi goes idle or exits, the extension stops it, and your Mac can sleep again.

While Pi works, your Mac doesn't go to sleep from inactivity. The display can still sleep. Don't rely on the extension to keep your Mac awake with the lid closed.

## Get started

Before you begin, make sure that you're on macOS. The extension uses `/usr/bin/caffeinate`, and does nothing on other platforms.

1. [Install the Pi extensions](../../README.md#get-started).
2. Start Pi. Sleep prevention is on by default.

## Turn sleep prevention on or off

The following table lists the commands.

| Command | Effect |
| --- | --- |
| `/coffee` | Toggles sleep prevention. |
| `/coffee on` | Turns sleep prevention on, even in the middle of a turn. |
| `/coffee off` | Turns sleep prevention off, and stops `caffeinate`. |

Pi saves the setting with the session, so it survives `/reload` and reopening. New, forked, and cloned sessions start with sleep prevention on.

## Troubleshoot

To check that sleep prevention is active, run `pmset -g assertions` while Pi works, and look for `caffeinate`. Other apps can also run it, so check that the details under it name the process ID of Pi.

If `caffeinate` stops unexpectedly while Pi works, the extension warns you and restarts it once. If it stops again or can't start, your Mac can sleep until the next turn or compaction. To try again sooner, run `/coffee on`. If macOS refuses to stop a hold, the extension warns you and won’t start another until that process exits.

## Get help

To ask a question or report a problem, [open an issue](https://github.com/mich-murphy/pi-extensions/issues).

## License

[MIT](../../LICENSE). The font in the images uses the [SIL Open Font License](../../docs/images/LICENSE-Monaspace.txt).
