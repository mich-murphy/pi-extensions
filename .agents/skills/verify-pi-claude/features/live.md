# Chat and use Pi tools

Pi, not the SDK subprocess, runs the deferred tool. The upgrade gate checks every model. Run Launch, Doctor, and Catalog first. Live steps also need a sign-in, allowance left, and paid extra usage off.

1. **Metadata**: run `"$H" metadata --evidence "$E"`. It calls the SDK's `supportedModels()` with no prompt. Require one passed test. Skipped tests aren't live proof.
2. **Text**: run `"$H" live --evidence "$E" --approve-recovery-live`. It refreshes usage and exits 2 without prompting if blocked. Otherwise it sends `Reply with exactly CLAUDE_SDK_TEXT_OK.` with `claude/claude-5.5-opus` at medium effort in print mode. `live-text.stdout` must equal the marker.
3. **Read**: the same action seeds `probe.txt` with `CLAUDE_SDK_READ_OK` and allows only `read`. The JSON output must show a successful `tool_execution_end` for `read` and a clean final message with the marker. The fixture SHA-256 must not change (`live-read-side-effect.json`).
4. **Gate**: the same action runs the unfiltered `npm run test:claude-upgrade` in the package copy. Every live contract and the pin test must pass, and each runner probe must end with `num_turns == 1`. Keep `upgrade-gate.*` and the new `sdk-release-contract.json`. The checkout's attestation must not change.
5. **Recovery**: the same action then runs [recovery](recovery.md).

For the full proof, run a fresh `launch`, then `all`, and require exit 0 with every feature passed.

- A process exit 0 isn't model success. The helper checks the stop reason and tool execution.
- Exhausted allowance is a blocker. Never mock generation, weaken assertions, retry until billed, or report success.
- Failed or filtered gates can't attest. Never edit an attestation or copy the temporary one back.
- If allowance runs out mid-run, keep the output, report it, and rerun fresh after reset.

## Recovery acceptance

1. A call missing `arguments` produces a durable call to the reserved validation tool and a real Pi `isError` result. The invalid input runs nothing, and the model never sees the reserved tool.
2. A later Pi turn runs the corrected call once through normal validation. Persist and reopen the session to prove durability.
3. The offline Messages fixture makes the real SDK and Claude Code hit a malformed-JSON failure. `PostToolBatch` runs before a second model request. Record only fixed counts and labels.
4. The host `continue: false` stop ends with `hook_stopped`, a stop reason other than length, and the local batch marker. `is_error: true`, a missing result, or a skipped batch hook is a blocker.
5. Each Pi turn has exactly one main-loop `message_start` in `query.modelRequests`. Keep raw `numTurns` too. Don't weaken the `numTurns == 1` baseline without evidence and reviewer approval.

Label the missing-arguments run fault-injected. An unobserved malformed path is unverified, not passed.
