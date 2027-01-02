# Capture error diagnostics

Write each log to a new file in a private directory, and review it before you share it.

## Capture failure records

To record failed turns, start Pi with the following command:

```sh
(umask 077; pi 2>claude-errors.log)
```

The records start with `[claude-error]`. Check `kind` first. A `stream-interrupted` record also has `streamInterruption`. For the other fields, see [failure records](../sdk/failure-diagnostics.ts).

## Investigate rejected tool calls

Find `pi-claude-rejected-tool` in the assistant diagnostics and match `details.toolCallId` to the call. The record leaves out the inputs.
