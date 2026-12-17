---
name: verify-pi-retry
description: Verify pi-retry after provider or lifecycle changes using the checkout-pinned Pi command, isolated real tmux TUI, print and JSON modes, synthetic usage limits and transient failures. Offline only; no real credentials or provider calls; includes a real minute-long resume timer.
---

# Verify `pi-retry`

Read [the feature map](features/README.md). Then, from the checkout root, run:

```sh
.agents/skills/verify-pi-retry/scripts/verify.py all
```

It needs checkout dependencies, Node, Python 3, and tmux. It runs the pinned `bin.pi`, never a global Pi.

## Isolation

- Each run gets unique `/tmp/pi-retry-state-*` scratch and a private tmux socket. Each journey gets its own HOME, agent directory, and empty working directory.
- Pi gets a clean environment, `--offline`, and nothing discovered. Only the package and [`scripts/fixture-provider.ts`](scripts/fixture-provider.ts) load.
- The fixture model has a dummy key and no network URL. It records requests, emits `usage-limit`, and returns canned replies.
- Never replace the fixture with a subscription model or real credentials. `--offline` isn't a firewall.

## Acceptance

Print and JSON journeys run first, then tmux sessions with real timers. Nothing is mocked or accelerated.

Require all of the following:

- Exit status 0, and `result.json` status `passed` with every cleanup boolean `true`.
- The expected request counts.
- For a resume: the waiting widget, the resumed transcript, and a second request at or after reset and within 15 seconds of it; a transient retry within 15 seconds of its delay. That request keeps the original task and excludes the failed attempt and marker.

A limit event or a wait alone isn't a pass.

## Evidence and cleanup

The helper prints and keeps `/tmp/pi-retry-evidence-*`: `launch.json`, `actions.json`, pane captures, `<case>-requests.jsonl`, print and JSON output, and `result.json`.

Cleanup stops only the dedicated tmux server and owned PIDs. A cleanup failure sets status `failed` and fills `cleanupErrors`. After a `SIGKILL`, stop only the socket named in `launch.json`, then remove its scratch. Never stop tmux by process name.

## Coverage limits

Record these limits in every acceptance report. The run proves the extension's integration with Pi. It doesn't prove real Claude limit parsing or provider retries. It skips sleep and wake, clock jumps, the 5-hour boundary, later backoff, repeated limits, busy-at-reset, fork, tree, resume, and RPC. Negative cases can't prove a dormant timer is absent.
