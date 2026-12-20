# `pi-retry`

## Commands

`/retry` toggles retry, on by default. `/retry on` enables it; `/retry off` cancels the wait and disables retry for this session, even after reopening or reloading. New, forked and cloned sessions start on. A new prompt, `/tree`, `/retry off`, or shutdown cancels the in-memory wait.

## Configuration

Set `piRetry.transient` in `~/.pi/agent/settings.json` or `.pi/settings.json`. To disable transient retries but keep usage-limit waits:

```json
{"piRetry": {"transient": {"enabled": false}}}
```

If `piRetry` is absent, the extension reads the legacy `autoResume` key. Defaults: `enabled: true`, `delaysMinutes: [1, 2, 5, 10, 15]` (repeat the last), `maxAttempts: 8`, `windowMinutes: 120` from the first failure. Invalid settings warn once and use all defaults.

## Behaviour

Usage-limit waits need a provider reset time within five hours; currently only `pi-claude` publishes one. A usage-limit wait resets the transient retry count and window. Transient retries begin after Pi's own retries; aborts, authentication errors, invalid requests and context overflow aren't retried. During a wait, Pi hides the failed attempt from model context. The displayed time is a target. After settlement, the extension requests a new turn when a timer check finds the wait over and Pi idle. If a check finds the transient retry window has expired, the extension warns and stops. Cancelling during settlement doesn't unhide it; an already hidden failure isn't retried again.

Print mode reports `Usage limit resets at <ISO time>` on stderr; JSON records a `retry` entry with `resetsAt`. The extension doesn't wait or start another turn in either mode. A limit during post-turn compaction may be reported without retrying the original request.

## Limitations

Reset notices don't identify the request. Parallel calls to one provider can associate a reset with the wrong failure.

## Troubleshoot

For connection, DNS, timeout, token-refresh `fetch failed`, or HTTP 503, check connectivity and provider health; don't sign in again unless authentication fails. Don't bypass a cancellation or turn budget. A Claude internal continuation isn't replayed: review the work before sending `continue`.
