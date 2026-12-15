---
sut_path: /Users/michael/dev/pi-extensions
commit: a0f95ca6e401cf376877b7d3ad6d930682315618
updated: 2026-12-15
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

## Assumptions

Local gate runs use the host checkout, not this proposed image.

## Open Questions

Hosted image, SDK binding and tenant availability are unverified.
