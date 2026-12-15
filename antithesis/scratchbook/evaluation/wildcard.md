---
sut_path: /Users/michael/dev/pi-extensions
commit: a0f95ca6e401cf376877b7d3ad6d930682315618
updated: 2026-12-15
external_references: null
---

# Observation gaps

**Gap.** A sticky header may match the first visible turn even when the rows below skip or repeat text. Use fixture line numbers, not header recognition, as a second oracle. Similarly, serializing a string may hide a broken surrogate; inspect text before transport.

## Assumptions

The scroll fixture uses distinct ordered reply markers and a hidden scrollbar.

## Open Questions

No conclusion about arbitrary third-party renderers.
