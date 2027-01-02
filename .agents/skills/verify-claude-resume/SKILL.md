---
name: verify-claude-resume
description: Verify automatic Claude usage-limit continuation offline with the checkout’s Pi CLI, isolated tmux, print and JSON modes. Use only the synthetic provider.
---

# Verify Claude continuation

From the checkout root, with dependencies installed and Node, Python 3 and tmux on PATH, run:

```sh
.agents/skills/verify-claude-resume/scripts/verify.py all
```

Use only the [fixture provider](scripts/fixture-provider.ts). Never substitute real credentials or a subscription model. Pi’s `--offline` flag isn’t a firewall.

The [verifier](scripts/verify.py) runs print and JSON checks, then isolated tmux sessions. It exercises the production scheduler directly and watches for unexpected turns beyond the reset window. It disables Pi’s native transient retries.

## Check the evidence

Require exit code 0. In the printed evidence directory:

- Check `result.json` for `passed`, the expected request counts, all three cleanup flags set to `true` and no cleanup errors.
- For `resume`, check the waiting and final pane captures. In `resume-requests.jsonl`, check that the second request includes the original task but neither the failed attempt nor the retry marker. It must arrive no earlier than `resetsAt` rounded up to the next minute, and within 75 seconds after that minute (up to 60 seconds of random delay plus 15 seconds of tolerance). For `transient`, check that there was only one request.

After a forced stop, use the pane captures or `launch.json`, if available, to identify this run’s `/tmp/claude-resume-state-…` directory. Stop only its `tmux.sock` server before removing that directory. If you can’t identify it, don’t guess.

Report the limits: no live provider or Claude parsing, sleep and wake, clock jumps, 24-hour boundary, repeated limits, busy-at-reset, delayed settlement, abort during settlement, fork, tree, session resume or RPC. Absence of a turn doesn’t prove there’s no dormant timer.
