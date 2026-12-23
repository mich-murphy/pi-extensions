# `pi-coffee`

Keeps your Mac awake while Pi works, including during compaction.

## Before you begin

Sleep prevention requires macOS and `/usr/bin/caffeinate`.

## Get started

[Install the Pi extensions](../../README.md#get-started) and start Pi. Sleep prevention is on by default.

## Commands

Use these commands to control sleep prevention for the session:

| Command | Effect |
| --- | --- |
| `/coffee` | Toggles sleep prevention. |
| `/coffee on` | Enables sleep prevention. |
| `/coffee off` | Disables sleep prevention and asks `caffeinate` to stop. |

## How it works

While Pi works, `caffeinate` prevents idle sleep and, on AC power, system sleep. The display can still sleep. When Pi exits, it releases the hold.

## Troubleshoot

To check that the hold is active, run `pmset -g assertions` while Pi works and look for `caffeinate`. If `caffeinate` exits unexpectedly while Pi is still working, the extension tries one restart for that hold.

## Get help

To ask a question or report a problem, see [Get help](../../README.md#get-help).
