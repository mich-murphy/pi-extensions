# Settings, timing, and troubleshooting

This page explains how to change the settings of `pi-retry`, and exactly when it retries.

## Change the settings

The settings control retries of temporary errors, not waits for usage limits.

To change them, set `piRetry.transient` in `~/.pi/agent/settings.json`, or in `.pi/settings.json` in a project that Pi trusts. Then run `/reload`. The following table lists the settings:

| Setting | Default | Effect |
| --- | --- | --- |
| `enabled` | `true` | Retries temporary errors. |
| `delaysMinutes` | `[1, 2, 5, 10, 15]` | Sets the wait before each retry, in minutes. The last value repeats. Each value must be more than zero. |
| `maxAttempts` | `8` | Limits the number of retries. The value must be a whole number, and at least 1. |
| `windowMinutes` | `120` | Limits the time for retries, starting from the first failure. The value must be more than zero. |

For example, the following settings turn off these retries but keep the waits for usage limits:

```json
{"piRetry": {"transient": {"enabled": false}}}
```

If you leave out a setting or set it to `null`, the extension uses its default. It ignores names that it doesn't recognize.

The extension checks the settings when it first handles a temporary error, not when you reload. If a value is invalid, it warns you once and uses all the defaults, which turns these retries back on.

If `piRetry` is absent or `null`, the extension reads the older `autoResume` key.

## Wait for a usage limit to reset

Of the extensions in this repository, only `pi-claude` reports reset times. The following table shows what the extension does for each one in an interactive session:

| Reset time | What happens |
| --- | --- |
| Within the next 24 hours | The extension shows the time, rounded up to the next minute. It aims to retry within 60 seconds after that time. |
| Now, or up to two minutes ago | The extension aims to retry in one to two minutes. |
| More than 24 hours away | The extension doesn't retry. Send a message after the reset. |
| More than two minutes ago | The extension doesn't retry. |

A subagent stays running while `pi-retry` waits; stopping the subagent or quitting Pi cancels the wait.

A wait for a usage limit resets the attempt count and time window for temporary errors.

A reset time names a provider, not a request. If you make parallel calls to one provider, the extension might match a reset time to the wrong failure.

## Retry a temporary error

These retries begin after Pi's own retries. The extension retries errors that Pi recognizes as temporary, such as timeouts, brief throttling, and HTTP 503. It also retries Claude Code failures that have no explanation. It doesn't retry aborted turns or context overflow.

If the next wait would end outside the time window, or no attempts are left, the extension warns you and stops.

## When a retry starts

The time that Pi shows is a target. The retry starts when the wait is over, the failed turn has settled, and Pi is idle.

If the time window for temporary errors ends before Pi is idle, the extension warns you and cancels the retry.

When the extension schedules a retry, it hides the failed reply from the model. If you cancel the wait, the reply stays hidden, and the extension doesn't retry it again.

## What cancels a wait

The following actions cancel a wait, but keep automatic retry on:

- You send a new prompt, or another agent run starts.
- You go to another point in the session with `/tree`. Opening `/tree` isn't enough.
- You select a model from a provider other than `claude` or the older `claude-sdk`. If you do this during a turn, the extension doesn't retry that turn.
- You reload, exit, or switch sessions. Pi doesn't save waits.

To cancel a wait and turn off automatic retry, run `/retry off`.

If Pi can't save the setting, it tells you. The setting then lasts until you reload or reopen the session.

## Output in print and JSON modes

Neither mode waits or starts another turn. If a turn fails and the provider reports a reset time, the extension reports it, even if automatic retry is off:

- **Print mode:** standard error shows `Usage limit resets at RESET_TIME`. `RESET_TIME` is an ISO timestamp, with a local offset if available.
- **JSON mode:** the output includes an `entry_appended` event. Its `entry.type` is `custom`, and its `entry.customType` is `retry`. `entry.data.resetsAt` is in milliseconds since the Unix epoch.

If the limit is reached during the compaction after a turn, the extension might report the limit without retrying the original request.

## Troubleshoot

- **Connection, DNS, timeout, or HTTP 503 errors, or `fetch failed` during a token refresh:** check your connection and the provider's status. Sign in again only if authentication fails.
- **"Claude kept going without Pi":** the extension doesn't retry this error. If you canceled the turn or it reached a turn budget, don't send `continue`. Otherwise, review the completed work, and then send `continue`.
