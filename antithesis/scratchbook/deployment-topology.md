---
sut_path: /Users/michael/dev/pi-extensions
commit: 308812a05721ba8516d3e9a3148a857a549bfc4b
updated: 2026-12-16
external_references: null
---

# Local test topology

A proposal for a hosted follow-up, not a deployment. Use **one client image** for in-process extensions. Add a separate gateway only for the cross-process variant.

## Minimum

- Build Node, locked npm dependencies (including matching native Hegel and Bombadil binaries), Pi 1.10.0 and the checkout into the client. Follow `scripts/bombadil-pi.ts` for a new cwd, agent directory, session store and home per example. No credentials, provider network, cloud storage or model server.
- The client owns the oracle and runs the SUT as a library or as the Pi child in a PTY. Mount a private writable directory for a journal or ledger **across the restart being tested**, then discard it. Provide a controlled iterator, child lifecycle or clock at existing dependency boundaries; a Linux runner cannot validate macOS power assertions.
- For native peer repair, build the locked Rust helper and use a disposable owned installation. For local disconnects connect two adapters to one gateway by Unix socket (see `pi-peers/adapter/transport.ts`) and inject reply loss at the adapter boundary. A native TCP partition would instead need two gateways and a Tailscale identity fixture (`gateway/src/remote.rs`); that is outside this plan. Adapter-only models do not need this service. No replicas for nonreplicated local files.

## Hosted handoff

Use a long-lived client that verifies fixture readability and helper readiness before signaling setup complete. Separate templates under `/opt/antithesis/test/v1/` for turn, file and PTY drivers. Keep each scenario's actions and oracle in the same serial driver; parallelize only distinct roots. Record slug, input, event index and before/after observations. Use [SDK assertions](https://antithesis.com/docs/reference/sdk/define_test_properties/) at the workload observations; no SDK is wired here. For internal anchors see the evidence notes.

During safety checks keep faults enabled. To check progress restore transport and allow an idle tick before the deadline. Keep the observer alive in the fault-excluded client. For real crash cuts move the writer into a separate restartable SUT service with its own persistent directory and opt in to process termination; seeding a prefix tests replay only, not filesystem guarantees. No hosted tenant used.

## pi-feedback additions (2026-12-16)

The single client image still works for pi-feedback. Nothing needs a second container, because every writer shares one local filesystem in practice. Add to the client:

- `git`, a bare repository in the client as `origin`, and a working clone, as `test/triage-e2e.test.ts` sets up. Use the scripted provider in `test/fixtures/scripted-model.ts` (loaded through `PI_FEEDBACK_TRIAGE_EXTENSIONS`) so that triage needs no credentials.
- A fake `gh` on `PATH` whose `pr view` answer the workload controls (`OPEN`, `MERGED`, non-zero exit). A custom fault can flip it.
- Compactor, appender, sync and triage runs started as **child processes** of the workload, so the workload can SIGTERM or SIGKILL them at SDK-drawn times and keep its oracle alive. This avoids needing container termination for the crash properties.
- A Linux filesystem for the ledger directory (ext4 or overlayfs) so `feedback-read-during-compaction-complete` tests inode reuse. The macOS probes don't cover it.
- Custom faults: a tight loop of forced compactions, `chmod 0400` of the ledger for a few seconds, and a `git` shim that fails `worktree add`.

Clock jitter matters to `feedback-sync-resolves-once` and `feedback-suppression-holds-until-later-session`. If it is disabled for the tenant, seed future-stamped rows instead.

## Assumptions

Local gate runs use the host checkout, not this proposed image.

## Open Questions

Hosted image, SDK binding and tenant availability are unverified. Whether clock jitter is enabled for the tenant is unverified.
