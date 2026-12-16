---
sut_path: /Users/michael/dev/pi-extensions
commit: 308812a05721ba8516d3e9a3148a857a549bfc4b
updated: 2026-12-16
external_references: null
---

# Existing assertions

No Antithesis SDK instrumentation found in the tracked checkout. There are no SDK call sites, messages or line numbers to import.

## Evidence

Ran `git grep -inE 'antithesis[-_]?sdk|assert_(always|sometimes|reachable|unreachable)|assert(Always|Sometimes|Reachable|Unreachable)'` and checked Antithesis references in the TypeScript and Rust sources and dependency manifests. The npm dependency is **Bombadil**, whose terminal formulas execute in a local runner. Hegel reach labels (see `test-support/hegel-reach.ts`) are local coverage checks, not SDK assertions. The catalog proposes new SDK observations, not duplicates of installed assertions.

**Rescan on 2026-12-16 at `308812a0`.** Ran `git grep -nE '@antithesishq/antithesis|antithesis-sdk|antithesis_sdk|assert_(always|sometimes|reachable|unreachable)|assert(Always|Sometimes|Reachable|Unreachable)\b'`, excluding `antithesis/`, `faults/` and `package-lock.json`. It found no matches. `@antithesishq/bombadil` is imported only by Bombadil specs under `packages/pi-peers`, `pi-scrollback`, `pi-skills` and `pi-vim`. `packages/pi-feedback` has no reference to Antithesis. Every SUT-side assertion proposed in the pi-feedback evidence files is therefore missing, not partially present.

## Assumptions

Tracked first-party code only; no inference about binaries or downstream extensions.

## Open Questions

None. The scope answer for the 2026-12-16 pass, verbatim, was "start, no other documents", so `null` here means that no external references were consulted.
