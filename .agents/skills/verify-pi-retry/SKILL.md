---
name: verify-pi-retry
description: Verify pi-retry lifecycle changes offline with the checkout’s Pi CLI, isolated tmux, print and JSON modes. Use only the synthetic provider.
---

# Verify pi-retry

From the checkout root, with dependencies installed and Node, Python 3 and tmux on PATH, run:

```sh
.agents/skills/verify-pi-retry/scripts/verify.py all
```

Use only the [fixture provider](scripts/fixture-provider.ts). Never substitute real credentials or a subscription model. Pi’s `--offline` flag isn’t a firewall.

The [verifier](scripts/verify.py) runs print and JSON checks, then isolated tmux sessions. It configures short waits and watches for unexpected turns for over a minute. It doesn’t test the default backoff.

## Check the evidence

Require exit code 0. In the printed evidence directory:

- Check `result.json` for `passed`, the expected request counts, all three cleanup flags set to `true` and no cleanup errors.
- For `resume` and `transient`, check the waiting and final pane captures. In each `*-requests.jsonl`, check that the second request includes the original task but neither the failed attempt nor the retry marker. For `resume`, it must arrive no earlier than `resetsAt` rounded up to the next minute, and within 75 seconds after that minute (up to 60 seconds of random delay plus 15 seconds of tolerance). For `transient`, it must arrive 3 to 18 seconds after the first request.

After a forced stop, use the pane captures or `launch.json`, if available, to identify this run’s `/tmp/pi-retry-state-…` directory. Stop only its `tmux.sock` server before removing that directory. If you can’t identify it, don’t guess.

Report the limits: no live provider or Claude parsing, sleep and wake, clock jumps, 24-hour boundary, later backoff, repeated limits, busy-at-reset, delayed settlement, abort during settlement, fork, tree, session resume or RPC. Absence of a turn doesn’t prove there’s no dormant timer.
