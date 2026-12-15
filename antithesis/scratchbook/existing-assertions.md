---
sut_path: /Users/michael/dev/pi-extensions
commit: a0f95ca6e401cf376877b7d3ad6d930682315618
updated: 2026-12-15
external_references: null
---

# Existing assertions

No Antithesis SDK instrumentation found in the tracked checkout. There are no SDK call sites, messages or line numbers to import.

## Evidence

Ran `git grep -inE 'antithesis[-_]?sdk|assert_(always|sometimes|reachable|unreachable)|assert(Always|Sometimes|Reachable|Unreachable)'` and checked Antithesis references in the TypeScript and Rust sources and dependency manifests. The npm dependency is **Bombadil**, whose terminal formulas execute in a local runner. Hegel reach labels (see `test-support/hegel-reach.ts`) are local coverage checks, not SDK assertions. The catalog proposes new SDK observations, not duplicates of installed assertions.

## Assumptions

Tracked first-party code only; no inference about binaries or downstream extensions.

## Open Questions

External scope was requested but not answered; null in the provenance denotes no supplied references yet.
