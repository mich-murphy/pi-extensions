# Publish usage-limit reset notices

After `launch`, run:

```sh
"$H" usage-limit --evidence "$E"
"$H" cleanup --evidence "$E"
```

`all` requires it. Passing alone isn't merge approval. Never exhaust real quota, sign in, read credentials, or send provider requests to produce a limit.

## Boundary

Read `scripts/usage-limit-probe.ts` and `scripts/usage-limit-sdk-boundary.ts`. The helper copies the package unchanged and runs it with an empty owned HOME, isolated Pi state, and no credentials. A real Pi `AgentSession` loads the production extension. A jiti alias replaces only the SDK's `query` export with synthetic SDK messages. Everything else is production code. Each prompt must make exactly one query.

## Required observations

- A rejected `rate_limit_event` with a reset in seconds produces exactly `{ provider: "claude", resetsAt: seconds * 1000 }`, before the assistant error message.
- Terminal `blocking_limit` and assistant `rate_limit` errors both work. Successful turns, other failures, and authentication errors emit nothing.
- A missing, allowed, warning, malformed, or invalid reset emits nothing.
- No reset leaks into the next query. The latest valid reset wins, and later invalid updates clear it.
- A throwing or rejecting listener can't block a later listener or change the failed turn. Exactly two controlled bus errors are counted.

## Evidence and limits

`usage-limit-results.json` records status. `usage-limit-probe.stdout` records each case, the notice, ordering, and query count. Evidence survives cleanup in private `/tmp`.

This is offline synthetic proof. It doesn't prove real rate-limit messages, limits, timing, or UI.
