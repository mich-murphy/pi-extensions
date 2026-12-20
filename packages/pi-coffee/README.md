# `pi-coffee`

## Commands

`/coffee` toggles sleep prevention for this session. `/coffee on` enables it; `/coffee off` asks `caffeinate` to stop.

## Behaviour

On by default on macOS while Pi works, including compaction. Blocks idle sleep, and system sleep on AC power. The display can still sleep. Pi's exit releases the hold.

## Troubleshoot

While Pi works, run `pmset -g assertions` and look for `caffeinate`. If it exits unexpectedly, Pi tries one restart for that hold.
