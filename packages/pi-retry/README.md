# `pi-retry`

Retries Pi turns after usage limits reset or after a delay for transient provider errors, so you don't have to send another prompt.

## Get started

[Install the Pi extensions](../../README.md#get-started). Automatic retry is on by default. To cancel a pending retry and turn off automatic retry for the session, run `/retry off`.

## Commands

Use these commands to control automatic retry:

| Command | Effect |
| --- | --- |
| `/retry` | Toggles automatic retry. |
| `/retry on` | Enables automatic retry. |
| `/retry off` | Cancels any wait and disables automatic retry. |

The saved setting survives reopening and `/reload`. New, forked, and cloned sessions start with retry on.

## Configuration

Set `piRetry.transient` in `~/.pi/agent/settings.json` or `.pi/settings.json`. If `piRetry` is absent or `null`, the extension reads the legacy `autoResume` key. If the settings are invalid, the extension warns once and uses all defaults.

Use these settings to control transient retries:

| Setting | Default | Effect |
| --- | --- | --- |
| `enabled` | `true` | Enables transient retries. |
| `delaysMinutes` | `[1, 2, 5, 10, 15]` | Sets the delay for each attempt, in minutes. The last delay repeats. |
| `maxAttempts` | `8` | Limits the number of transient retry attempts. |
| `windowMinutes` | `120` | Limits how long retries can continue after the first failure. |

To disable transient retries but keep usage-limit waits, use the following settings:

```json
{"piRetry": {"transient": {"enabled": false}}}
```

## How it works

With the default settings, Pi handles a failed turn in an interactive session in one of two ways:

<picture>
  <source media="(max-width: 1150px)" srcset="../../docs/images/retry-choice-narrow.svg">
  <img src="../../docs/images/retry-choice.svg" alt="If the failure has a reset time within 24 hours, or up to two minutes ago, Pi waits for the reset and then retries. If the reset is later, Pi does not retry. If the failure has no reset time, Pi retries only a temporary error, and only while there are attempts and time left.">
</picture>

**Figure 1.** Pi waits for a usage limit only if it resets within 24 hours. Other temporary errors use the delays in your settings.

### Wait for a usage limit to reset

Of the bundled extensions, only `pi-claude` publishes reset times. If the reset is within the next 24 hours, the extension displays it rounded up to the next minute and targets a retry up to 60 seconds after that time. If the reset is up to two minutes old, the extension schedules a short wait instead. If the reset is more than 24 hours away, send a message yourself after it passes.

A usage-limit wait resets the transient retry count and window. The retry starts only after the turn settles and Pi is idle.

In print mode, the extension reports `Usage limit resets at RESET_TIME` on standard error. `RESET_TIME` is an ISO timestamp with a local offset when available. In JSON mode, it records a `retry` entry with `resetsAt` in epoch milliseconds. Neither mode waits or starts another turn. A limit during post-turn compaction might be reported without retrying the original request.

### Retry a transient failure

Transient retries begin after Pi's own retries. The extension doesn't retry aborts, authentication errors, invalid requests, or context overflow.

The following diagram shows the default wait before each retry:

<picture>
  <source media="(max-width: 1150px)" srcset="../../docs/images/retry-delays-narrow.svg">
  <img src="../../docs/images/retry-delays.svg" alt="The waits before the eight retries are 1, 2, 5, 10, 15, 15, 15, and 15 minutes.">
</picture>

**Figure 2.** The waits add up to 78 minutes, which is inside the 120-minute window.

During a wait, Pi hides the failed attempt from model context. The displayed time for a transient retry is a target. After the turn settles, a timer starts a new turn when the wait has passed and Pi is idle. If a check finds that the transient retry window has expired, the extension warns you and stops.

### Cancel a wait

A new prompt, `/tree`, `/retry off`, shutdown, or selecting a non-Claude provider cancels the in-memory wait. If you select a non-Claude provider during a turn, the extension also skips retrying that turn. Canceling during settlement doesn't restore a hidden attempt to model context. The extension doesn't retry an already hidden failure again.

## Limitations

Reset notices don't identify individual requests. If you make parallel calls to the same provider, a notice might be associated with the wrong failure.

## Troubleshoot

For connection errors, DNS errors, timeouts, token-refresh `fetch failed` errors, or HTTP 503 errors, check connectivity and provider health. Sign in again only if authentication fails.

Don't bypass a cancellation or turn budget. If Claude continues internally without Pi, the extension doesn't replay the turn. Review the work before sending `continue`.

## Get help

To ask a question or report a problem, see [Get help](../../README.md#get-help).
