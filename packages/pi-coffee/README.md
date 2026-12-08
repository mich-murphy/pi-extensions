# `pi-coffee`

Keeps your Mac awake while Pi is working. On other systems, `/coffee` reports that sleep prevention is unavailable.

## Commands

| Command | Effect |
| --- | --- |
| `/coffee` | Toggles sleep prevention for this session. |
| `/coffee on` | Turns sleep prevention on. It starts now if Pi is working, otherwise at the next agent run or compaction. |
| `/coffee off` | Turns sleep prevention off and stops `caffeinate` now. |

Sleep prevention is on when a session starts.

## Behaviour

From the start of agent work until Pi is idle, the extension runs `/usr/bin/caffeinate -i -s -w <pi-pid>`. This blocks idle sleep, and system sleep on AC power. The display still sleeps. `caffeinate` exits when Pi exits, so a crashed Pi can't keep the Mac awake. After Pi prepares automatic or standalone compaction, the extension starts or keeps the hold when Pi calls its hook before the summary.

## Troubleshoot

While Pi works, `pmset -g assertions` lists `caffeinate`. If `caffeinate` exits during work, Pi shows a `Coffee` message and tries one restart for that hold.
