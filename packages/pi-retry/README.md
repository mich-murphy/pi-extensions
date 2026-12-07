# `pi-retry`

Continues a Pi session after a provider usage limit resets or a transient provider failure clears.

## Commands

| Command | Effect |
| --- | --- |
| `/retry` | Toggles retry for this session. |
| `/retry on` | Turns retry on. This is the default. |
| `/retry off` | Turns retry off and cancels any pending wait. |

The session file stores the setting, so it survives reopening, `/reload`, compaction, and `/tree`. A new session, fork, or clone starts with retry on. A pending wait isn't saved.

## Configuration

Set `piRetry.transient` in `~/.pi/agent/settings.json` or a project's `.pi/settings.json`. If `piRetry` is absent, Pi reads the older `autoResume` key. If any field is invalid, Pi warns once and uses all defaults.

| Field | Default | Effect |
| --- | --- | --- |
| `enabled` | `true` | `false` stops transient retries. Usage-limit waits continue. |
| `delaysMinutes` | `[1, 2, 5, 10, 15]` | Wait before each attempt. The last value repeats. Each value is greater than 0 and at most 300 minutes (5 hours). |
| `maxAttempts` | `8` | Retries before the extension gives up. |
| `windowMinutes` | `120` | No retry starts later than this after the first failure. Greater than 0 and at most 300 minutes (5 hours). |

## Behaviour

After a failed run, the extension hides the failed attempt from model context and shows a widget. When the wait ends and Pi is idle, it starts a new turn with a marker message.

- **Usage limit**: waits when the provider publishes a reset time on the `usage-limit` event channel, at most 5 hours away. Only `pi-claude` publishes one.
- **Transient failure**: applies after Pi's own retries fail. Aborts, authentication errors, invalid requests, and context overflow aren't retried. If a check finds a transient wait strictly past the `windowMinutes` deadline, the extension warns and gives up instead of retrying.

A new prompt, `/tree`, `/retry off`, or shutdown cancels the wait. If you stop the run during settlement, the extension cancels the pending retry, but the failed attempt stays hidden from model context. In print mode, the extension writes `Usage limit resets at <ISO time>` to stderr and exits. In JSON mode, it records a `retry` entry with `resetsAt` and exits.

## Limitations

- The wait lives in memory and ends with the Pi process.
- The reset-time event names no request. If parallel calls to one provider hit a limit, a reset time can apply to the wrong failure.

## Troubleshoot

- **Connection, DNS, or timeout failures**: check connectivity, VPN, and the provider, then check unfinished work.
- **Token refresh `fetch failed`**: a transport failure, not bad credentials. Don't sign in again unless the provider rejects authentication.
- **HTTP 503**: not a usage limit. Retry after the service recovers.
- **Cancellation or a child turn budget**: an intentional stop. Don't bypass a budget with retries.
- **Claude internal continuation**: never replayed. Review the work, then send `continue`.
