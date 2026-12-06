# Offline replacement for blocked live stages

`live`, `recovery` and `cache` send real prompts. `all` exits 2 (blocked) while
the account reports an exhausted allowance or paid extra usage enabled. In that
case, and only then, the pair below stands in for those three stages. It never
stands in for a stage that failed (exit 1), and it is never reported as live
success.

## What must pass

1. The same `all` run shows doctor, catalog, status, usage, metadata and
   usage-limit passed, and no stage failed.
2. On macOS, from the checkout under test:

   ```sh
   PI_CLAUDE_PATH=/absolute/path/to/claude npm run test:claude-offline-gate
   ```

   Omit `PI_CLAUDE_PATH` to use `claude` on PATH. Exit 0 is required.

Put both results in the pull request, with the blocked stages named.

## What the command runs

Every `packages/pi-claude/test/*-properties.test.ts` file and
`sdk-offline-siblings.test.ts`, at seed 12345 unless `HEGEL_SEED` is set. It
prints the installed SDK version, the Claude Code version and path, and the
reach labels each real-CLI property hit. It fails, instead of skipping, when
`sandbox-exec` or Claude Code is missing.

Three properties (`sdk-offline-live`, `sdk-offline-recovery`,
`sdk-offline-cache`) drive the installed SDK and the real Claude Code binary.
Each case runs in a child under `sandbox-exec` with non-loopback network denied,
an empty HOME, a dummy API key and a loopback Messages fixture that serves
synthetic SSE. Hegel draws three plans per property; every plan contains every
required branch. No prompt leaves the machine and no subscription is used.

The in-process properties (`runner-contract`, `agent-request`) run 100 cases
each over generated protocol scripts and growing conversations.

## What it checks in place of each stage

- **`live`:** for all five selectors, the outbound model, the exact streamed
  text, one SDK result with `num_turns == 1` and the Claude Code version from
  `system/init`. Deferred `contract_probe`, `read` and escaped `bash` calls
  arrive intact with a raw `tool_deferred` result; bash is never executed. The
  runner hands calls to Pi only on a matching clean terminal, and reports the
  first response model with that model's own limits.
- **`recovery`:** a public-hook rejection and a syntactically invalid tool JSON
  block each leave a durable reserved call and error result on disk before the
  next query. The corrected tool then executes exactly once. Hook counts, raw
  terminal fields and usage totals match, and each query makes one Messages
  request.
- **`cache`:** Claude Code sends the provider's cache breakpoints at the
  expected positions and nowhere else. Content up to the previous turn's last
  breakpoint is unchanged in the next request, a fresh session sends the same
  tools and preamble, and each turn makes one Messages request. Claude Code's
  bare `HEAD /api/hello` warm-up is allowed at most once per query; any other
  request fails the case.

## What it does not prove

Everything below stays unverified until a full `all` run passes:

- Anything a real model decides: that it returns the requested marker, chooses
  `read` or `contract_probe`, produces the escaped bash argument, or corrects a
  rejected call.
- Anything the Anthropic service reports: the served model and the context and
  output limits for each selector, cache read shares and cache write sizes.
  The cache property shows the request is cacheable as sent, not that it was
  read from cache.
- Subscription authentication and routing. The fixture uses a dummy key.
- Pi's print and JSON modes with the built-in `read` tool. The properties drive
  the production bridge and runner through `runAgentLoop`, not the Pi CLI.
- Requests Claude Code would send to hosts other than the fixture; the sandbox
  blocks them, so they are not observed.

It does not write or replace `sdk-release-contract.json`. An SDK pin change
still needs a complete live `npm run test:claude-upgrade`.

Three plans per real-CLI property is a cost cap, not a search. The nightly
property run cannot widen it: those three files ignore a larger
`HEGEL_TEST_CASES` and skip outside macOS.
